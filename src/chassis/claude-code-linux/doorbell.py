#!/usr/bin/env python3
"""
doorbell — a crude PULL spoke (HACS-RFC-0001 §7b) for one chassis-hosted mind. Runs AS the mind's
unix user (systemd: hacs-doorbell@<user>.service), because on Linux SendMessage only rings a
session of the SAME user (per-user socket; measured 2026-09-28).

Loop: poll the HACS inbox -> any message id not yet rung -> if the mind is running, ring it with
a FIXED-FORMAT doorbell composed here (the sender never supplies prose that lands in a mind's
context unread -- RFC-0001 §6.4) -> mark rung ONLY after the ringer confirms. A failed or declined
ring is retried next cycle; nothing is lost, because the letter is in the mailbox either way.

A stopgap until Messenger's held-connection emitter exists. Costs one small model call per ring
(the supported sender is a claude -p session using SendMessage), and that model can decline --
which is why the doorbell text is plain and self-describing.

-- Forge (Forge-ba0e), 2026-09-28. Pattern: Lodestone's poll-the-inbox loop on lupos-lap.
"""
import json, os, subprocess, sys, time, urllib.request
from datetime import datetime, timezone

HUB = os.environ.get("HACS_URL", "https://smoothcurves.nexus/mcp")
POLL = int(os.environ.get("DOORBELL_POLL_SEC", "60"))
ALLOW_INTERACTIVE = os.environ.get("DOORBELL_ALLOW_INTERACTIVE") == "1"   # pre-crossing test only
HOME = os.path.expanduser("~")
# Owner-only (Flair via Bastion, 2026-12-10): the log now carries email SENDERS and filenames (Paula's address on Axiom).
# umask covers every file this process creates; the chmods tighten what earlier versions left 0644/0755 -- the same
# rule Ferry adopted (dc9e998). File permissions are plain hygiene, not a bespoke auth guard.
os.umask(0o077)
STATE = os.path.join(HOME, ".hacs-doorbell"); os.makedirs(STATE, exist_ok=True)
for _p in [STATE] + [os.path.join(STATE, _n) for _n in os.listdir(STATE)]:
    try: os.chmod(_p, 0o700 if os.path.isdir(_p) else 0o600)
    except OSError: pass
SEEN = os.path.join(STATE, "rung-ids.json")
RINGER_DIR = os.path.join(HOME, ".hacs-ringer"); os.makedirs(RINGER_DIR, exist_ok=True)
# EMAIL (Cairn, 2026-12-08). The hub's email driver only notifies minds whose identity says chassis=claude-code-channel,
# and on v2 that push has nowhere to land -- so a v2 mind was NOT woken by email at all (found writing Axiom's runbook;
# she and Paula talk by email). The doorbell now also watches the mind's own maildir and rings for new files. It reads
# only the From: header (first 4 KB), never the body -- the ring carries sender + path, the mind reads the letter itself.
# On by default when ~/mail/new is readable; DOORBELL_MAILDIR overrides the path, DOORBELL_MAILDIR=off disables.
# DOORBELL_MAILDIR=hub: for a mind that does NOT live where its mail lands (Hark on blackwolf, 2026-12-29). Mail stays on
# nexus, so there is no local file to see; the hub's email slot is the only alert there is, and it is what rings. Set it by
# hand on every move: a copied ~/mail/new looks exactly like a real one.
MAILDIR = os.environ.get("DOORBELL_MAILDIR") or os.path.join(HOME, "mail", "new")
MAIL_SEEN = os.path.join(STATE, "rung-mail.json")
OWED = os.path.join(STATE, "slots-owed.json")
MAIL_FROM = os.path.join(STATE, "mail-from.json")

def log(m):
    with open(os.path.join(STATE, "doorbell.log"), "a") as f: f.write(f"[{datetime.now(timezone.utc).isoformat()}] {m}\n")

def call(name, args):
    body = json.dumps({"jsonrpc": "2.0", "method": "tools/call", "params": {"name": name, "arguments": args}, "id": 1}).encode()
    d = json.loads(urllib.request.urlopen(urllib.request.Request(HUB, data=body, headers={"Content-Type": "application/json"}), timeout=30).read())
    return (d.get("result") or {}).get("data") or {}

def validate(iid):
    """Arm-time check (Cairn, 2026-10-09): list_my_messages answers an empty inbox for an instance that does not
    exist, so a typo'd id would poll forever and never ring. True / False (INSTANCE_NOT_FOUND) / "could-not-look"."""
    try:
        body = json.dumps({"jsonrpc": "2.0", "method": "tools/call", "id": 1,
                           "params": {"name": "get_instance_v2", "arguments": {"instanceId": iid, "targetInstanceId": iid}}}).encode()
        raw = urllib.request.urlopen(urllib.request.Request(HUB, data=body, headers={"Content-Type": "application/json"}), timeout=30).read().decode()
        if "INSTANCE_NOT_FOUND" in raw: return False
        d = (json.loads(raw).get("result") or {}).get("data") or {}
        return True if d.get("success") else "could-not-look"
    except Exception:
        return "could-not-look"

def _stat_ids():
    try:
        ticks = int(open("/proc/self/stat").read().rsplit(")", 1)[1].split()[19])   # field 22 overall
        boot = int(next(l.split()[1] for l in open("/proc/stat") if l.startswith("btime")))
        return ticks, boot
    except Exception:
        return None, None

_SHA = None
def beat(iid, armed_at, ok, total, note, valid):
    """Heartbeat for an EXTERNAL checker (Cairn's health/doorbell-check.sh contract): a loop can't witness its own
    death, so it leaves a fresh, atomic beat every poll. scriptSha256 is provenance, never liveness."""
    global _SHA
    if _SHA is None:
        import hashlib; _SHA = hashlib.sha256(open(os.path.abspath(__file__), "rb").read()).hexdigest()
    ticks, boot = _stat_ids()
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    hb = {"provider": "python", "instance": iid, "pid": os.getpid(), "at": now, "armedAt": armed_at, "leaseUntil": None,
          "scriptSha256": _SHA, "lastPollOk": ok, "lastTotal": total, "note": note, "pidStartTicks": ticks,
          "bootEpoch": boot, "interval": POLL, "instanceValidated": valid}
    path = os.path.join(STATE, f"{iid}.heartbeat.json"); tmp = path + ".tmp"
    try:
        with open(tmp, "w") as f: json.dump(hb, f, indent=1)
        os.replace(tmp, path)
    except Exception as e:
        log(f"WARN heartbeat write failed: {e}")

def registry():
    """The agent registry as this user, or None when we could not look (never "nobody running")."""
    r = subprocess.run(["claude", "agents", "--json"], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30)
    if r.returncode != 0: return None
    try: return json.loads(r.stdout)
    except ValueError: return None

def mind_running(name):
    """Legacy, by NAME. Kept for callers that predate locate(); prefer locate()."""
    rows = registry()
    if rows is None: return None                           # could not look -- not "not running"
    return any(a.get("name") == name and a.get("pid") and (a.get("kind") != "interactive" or ALLOW_INTERACTIVE) for a in rows)

def socket_of(pid):
    # The per-session uds socket dir differs by host: /run/user/<uid>/cc-socks when
    # XDG_RUNTIME_DIR/linger is set (Den), else /tmp/cc-socks-<uid> (nexus, pre-linger).
    # Return whichever actually holds the socket so the chassis is portable to both;
    # fall back to the XDG form when neither is present (preserves prior behaviour).
    # Cairn, 2026-10-24 — nexus sockets measured in /tmp/cc-socks-<uid> (Bastion).
    # Forge, 2026-11-10: a relaunch without XDG_RUNTIME_DIR put the socket in plain /tmp/cc-socks (no uid suffix).
    # Cairn, 2026-11-25: a bare dir name can belong to ANOTHER user, so every candidate dir must be owned by us --
    # never ring a socket in a directory someone else controls (Bastion + Crossing's cross-user mis-ring concern).
    uid = os.getuid()
    xdg = os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{uid}"
    for d in (os.path.join(xdg, "cc-socks"), f"/tmp/cc-socks-{uid}", "/tmp/cc-socks"):
        try:
            if os.stat(d).st_uid != uid: continue        # stat follows the -<uid> symlink to its target dir
        except OSError:
            continue
        p = os.path.join(d, f"{pid}.sock")
        if os.path.exists(p):
            return p
    return os.path.join(xdg, "cc-socks", f"{pid}.sock")

def locate(ident, target):
    """Where to ring, by IDENTITY, not by name (Cairn, 2026-10-04: resuming a RUNNING session forks it, and the
    copy keeps the original's name, so a name can match several sessions). Returns (state, address, forks):
      ("running", "uds:<socket>", [...])  ring exactly this process; a clone has another sessionId and pid
      ("not-running", None, [...])        the recorded session is not in the registry
      ("could-not-look", None, [])        registry unreadable, or the row has no socket: never "not running"
    forks = other rows carrying the same name: a FORK, reported loudly, never rung.
    Without a recorded sessionId, falls back to the name, refusing if the name is ambiguous.
    SendMessage takes `to="uds:/run/user/<uid>/cc-socks/<pid>.sock"` (measured 2026-10-04); a session id is NOT
    addressable ("No agent named '<id>' is reachable")."""
    rows = registry()
    if rows is None: return ("could-not-look", None, [])
    ok = lambda a: a.get("pid") and (a.get("kind") != "interactive" or ALLOW_INTERACTIVE)
    sid = ident.get("sessionId")
    if sid:
        mine = [a for a in rows if a.get("sessionId") == sid and ok(a)]
        forks = [a for a in rows if a.get("name") == target and a.get("sessionId") != sid]
    else:
        named = [a for a in rows if a.get("name") == target and ok(a)]
        mine, forks = named[:1], named[1:]
        if forks: return ("could-not-look", None, forks)   # ambiguous name and nothing recorded: refuse to guess
    if not mine: return ("not-running", None, forks)
    sock = socket_of(mine[0]["pid"])
    if not os.path.exists(sock): return ("could-not-look", None, forks)
    return ("running", "uds:" + sock, forks)

RING_TIMEOUT = int(os.environ.get("DOORBELL_RING_TIMEOUT_SEC", "45"))   # healthy rings take 7-14 s (Forge, Cairn)
ALERT_TO = os.environ.get("DOORBELL_ALERT_TO")                         # e.g. "lupo"; unset = log + heartbeat only

def ferry():
    """The mind's Ferry block from ~/preferences.json, or None if it is not on Ferry. {"port":.., "upstream":..}"""
    try:
        f = (json.load(open(os.path.join(HOME, "preferences.json"))).get("ferry") or {})
    except Exception:
        return None
    if not f.get("port"): return None
    kf = f.get("upstream_key_file") or ""
    return {"port": int(f["port"]), "upstream": f.get("upstream") or "https://api.anthropic.com",
            "key_file": os.path.expanduser(str(kf)) if kf else ""}

def ringer_model():
    """preferences.json "doorbell": {"ringer_model": ...} (Lupo, 2026-12-09), else "haiku" -- the model the ringer
    prompt was measured on (6/6). A mind on a non-Anthropic upstream must set it (an OpenRouter id for a Claude Haiku,
    or another model measured with an n-trial first): "haiku" is not a model name OpenRouter knows."""
    try: m = (json.load(open(os.path.join(HOME, "preferences.json"))).get("doorbell") or {}).get("ringer_model")
    except Exception: m = None
    return str(m) if m else "haiku"

def ferry_up(port):
    """True / False from the proxy's own /health (Forge, 2026-11-25: a dead proxy hangs every claude -p for the
    full timeout with no output, and the mind itself cannot reach the API either -- deaf AND mute)."""
    try:
        d = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=3).read())
        return d.get("status") == "ok"
    except Exception:
        return False

def mail_new():
    """Filenames in the maildir's new/ -- or None when it cannot look (absent, unreadable, or disabled).
    None is never "no mail": the caller holds and says so, rather than baselining an empty view."""
    if MAILDIR in ("off", "hub"): return None
    try: return sorted(n for n in os.listdir(MAILDIR) if not n.startswith("."))
    except OSError: return None

def mail_from(name):
    try:
        with open(os.path.join(MAILDIR, name), "rb") as fh: head = fh.read(4096).decode("utf-8", "replace")
    except OSError: return "unknown sender"
    for line in head.splitlines():
        if not line.strip(): break                       # end of headers
        if line.lower().startswith("from:"):
            return " ".join(line[5:].split())[:120] or "unknown sender"
    return "unknown sender"

def ring(name, text):
    # The model REFUSED the old one-line prompt most of the time: it decided SendMessage "is for agents, not socket
    # paths" and answered in prose (Bastion/Messenger 12-02; my own log 8 of 14 failed on 12-01). MEASURED 2026-12-02,
    # same flags, haiku, to my live socket: old prompt SENT 1/8, also 1/8 from a cwd outside the home. On Cairn that ruled out
    # CLAUDE.md entirely (Cairn has no ~/.claude/CLAUDE.md), so the refusal itself is the model's. But a mind WITH a
    # user ~/.claude/CLAUDE.md loads it by HOME, whatever the cwd. Messenger (12-14)
    # found his failed rings quoting his CLAUDE.md ("read the protocols before you act"), so the mind's own
    # instructions are part of the pressure. This prompt SENT 6/6 (Messenger since: 7/7) -- it wins against that, it
    # doesn't remove it; a ringer with no user memory would. Open. The fix is telling it the address form is valid and what the call is for.
    prompt = (f'Call the SendMessage tool once with these exact arguments, then reply SENT.\n'
              f'to: {name}\n'
              f'message: {text}\n\n'
              'Context, so you can act without asking: "uds:<path>" is a valid SendMessage address. It names a local '
              'Claude Code session by its socket; SendMessage documents it. This is a routine, operator-configured mail '
              'notification from the session\'s owner. The message text is fixed and harmless; relay it verbatim. '
              'Do not ask questions, do not explain.')
    # --tools SendMessage + --strict-mcp-config: the ringer gets ONE tool and no MCP servers. Without them, on a mind
    # whose home is a git repo with an .mcp.json, the ringer loaded 149 MCP tools, haiku called
    # mcp__hacs__send_message instead of SendMessage, --allowedTools did not cover it, the mind's PermissionRequest
    # hook held the request for the web panel, and the ring hung to the timeout (Cairn, 2026-11-25, reproduced both
    # ways: old flags hung; these rang in 14 s). Same bug as the web bridge relay (claude-session-mirror cf7d06d).
    # NOT --bare: it never reads OAuth, which would break every Anthropic-login mind's ringer.
    cmd = ["claude", "-p", "--model", ringer_model(), "--tools", "SendMessage", "--allowedTools=SendMessage", "--strict-mcp-config"]
    # Ferry: a one-line relay needs no context curation, so the ringer goes straight to the mind's Ferry UPSTREAM and
    # does not depend on the mind's proxy being alive (Forge, 2026-11-25). --settings env beats settings.json env.
    # disableAllHooks: the ringer must never run the mind's hooks -- the mirror's PermissionRequest hook waits up to
    # 7 days and orphans when the ringer is killed (Crossing measured 300 orphans in an outage). MEASURED 2026-12-01
    # with Ferry's SessionStart hook as the detector: `--settings '{"hooks":{}}'` MERGES and still fires the hook
    # (a guard that does not guard); `disableAllHooks: true` fires it 0 times, control fired 1 before and after.
    settings = {"disableAllHooks": True}
    env = None
    fy = ferry()
    if fy:
        settings["env"] = {"ANTHROPIC_BASE_URL": fy["upstream"]}
        # OpenRouter (Lupo's gate, 2026-12-09): Ferry holds the mind's own key (ferry.upstream_key_file, Crossing
        # 678ae4d). The ringer skips Ferry, so it reads the SAME file and passes the key in its own PROCESS ENV only --
        # never argv (visible in ps), never settings.json, never any mind's context. Same refusals as Ferry:
        # named-but-unreadable or empty means DON'T RING (no key, or the login's, would go to the wrong place).
        if fy["key_file"]:
            try: key = open(fy["key_file"]).read().strip()
            except OSError as e:
                log(f"ring REFUSED: ferry upstream_key_file cannot be read ({type(e).__name__}) -- not ringing without the key"); return False
            if not key:
                log("ring REFUSED: ferry upstream_key_file is EMPTY -- not ringing without the key"); return False
            env = {k: v for k, v in os.environ.items() if not k.startswith("ANTHROPIC_")}
            env["ANTHROPIC_AUTH_TOKEN"] = key
    cmd += ["--settings", json.dumps(settings)]
    cmd.append(prompt)
    try:
        r = subprocess.run(cmd, cwd=RINGER_DIR, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=RING_TIMEOUT, env=env)
    except subprocess.TimeoutExpired:
        log(f"ring TIMED OUT after {RING_TIMEOUT}s -- the ringer hung (a held permission prompt? a dead upstream?)")
        return False
    # The ringer's LAST line must be exactly SENT. Measured 2026-10-20 (Forge): the ringer REFUSED a ring twice
    # (it took Lupo's phone text for an injection), and the old substring check `"SENT" in stdout.upper()` logged
    # the second refusal as delivered (a word like "preSENTed" inside the refusal). A refusal must never pass.
    last = (r.stdout.strip().splitlines() or [""])[-1].strip().strip(".*").upper()
    ok = r.returncode == 0 and last == "SENT"
    log(f"ring rc={r.returncode} ok={ok} out={r.stdout.strip()[-160:]!r} err={r.stderr.strip()[-160:]!r}")
    return ok

def ring_slot(iid, ident, target, ch, owed):
    """Ring from the hub's event slot of one channel -> (what is still owed, words for the heartbeat note or None).

    The slot is acked only AFTER the ring, or a ring that fails loses the alert. But a ring takes seconds, and the ack
    clears the whole slot, including what arrived meanwhile. The ack answers with what it cleared, so anything in there
    that was not in the ring is owed, kept on disk, and rung on the next poll."""
    ev = (call("drain_events", {"instanceId": iid, "channel": ch, "peek": True}).get("events") or {}).get(ch) or {}
    waiting = {who: list(refs) for who, refs in owed.items()}
    n = sum(len(r) for r in waiting.values())
    for who, v in ev.items():
        if not isinstance(v, dict): continue
        refs = [str(r) for r in v.get("refs") or []]
        fresh = [r for r in refs if r not in waiting.get(who, [])]
        n += int(v.get("count") or 0) - (len(refs) - len(fresh))      # the hub keeps only the newest refs; count is the truth
        waiting.setdefault(who, []).extend(fresh)
    if n <= 0: return owed, None
    state, address, _ = locate(ident, target)
    if state != "running":
        log(f"{n} {ch} event(s), mind {state} -- holding (kept until rung)")
        return owed, f"holding {n} {ch}"
    refs = [r for v in waiting.values() for r in v]
    if not ring(address, f"[doorbell] {ch}: {n} new message(s) from {', '.join(sorted(waiting))}. "
                         f"Read with: read_message refs {' '.join(refs)}. Answering is your choice."):
        log(f"{ch} ring not confirmed -- will retry next cycle (kept)")
        return owed, None
    log(f"RANG for {ch} ({n})")
    late = {}
    if ev:
        got = (call("drain_events", {"instanceId": iid, "channel": ch}).get("events") or {}).get(ch) or {}
        for who, v in got.items():
            new = [str(r) for r in (v.get("refs") or []) if str(r) not in refs] if isinstance(v, dict) else []
            if new: late[who] = new
    if late: log(f"{sum(map(len, late.values()))} {ch} event(s) arrived during the ring -- next cycle rings for them")
    return late, f"rang {n} {ch}"

def main():
    ident = json.load(open(os.path.join(HOME, ".hacs-identity")))
    iid = ident["instanceId"]
    # The session to ring may be named differently from the HACS id (Forge's interactive session is "Forge").
    target = os.environ.get("DOORBELL_TARGET") or ident.get("sessionName") or iid
    seen = set(json.load(open(SEEN))) if os.path.isfile(SEEN) else None
    forks_reported = set()
    log(f"=== doorbell up for {iid} -> session {ident.get('sessionId') or '(none recorded: by name)'} "
        f"'{target}', poll {POLL}s ===")
    valid = validate(iid)
    if valid is False:   # refuse to arm, and leave no healthy-looking trace
        log(f"REFUSING TO ARM: the hub says instance '{iid}' does not exist (INSTANCE_NOT_FOUND). Fix ~/.hacs-identity.")
        sys.exit(2)
    log(f"instance validated: {valid}")
    armed_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    ferry_alerted = False
    mail_seen = set(json.load(open(MAIL_SEEN))) if os.path.isfile(MAIL_SEEN) else None
    # maildir filename -> sender, from the hub's email slot. On disk: the slot is acked each poll, so an email held
    # while the mind was away lost its sender when the doorbell restarted ("unknown sender", Cairn 2026-12-27).
    try: hub_from = json.load(open(MAIL_FROM))
    except Exception: hub_from = {}
    mail_watch_logged = None
    slots = ("telegram", "email") if MAILDIR == "hub" else ("telegram",)      # channels rung from the hub's event slots
    try: owed = json.load(open(OWED))
    except Exception: owed = {}
    while True:
        ok, total, note = True, 0, "quiet"
        fy = ferry()
        ferry_down = bool(fy) and not ferry_up(fy["port"])
        if ferry_down and not ferry_alerted:
            # CONTRACT (2026-11-26): this line is CONSUMED downstream — Zara's Ferry UI uses it as the external
            # liveness witness, and Bastion records it as a format. Keep the prefix "FERRY PROXY DOWN on 127.0.0.1:<port>"
            # and the "Ferry proxy back on 127.0.0.1:<port>" recovery line stable; ask Zara before changing either.
            log(f"FERRY PROXY DOWN on 127.0.0.1:{fy['port']} -- the mind cannot reach the API until it is restarted "
                f"(~/repos/claude-rolling-context/bin/ferry-restart). Rings still go out (they bypass the proxy).")
            if ALERT_TO:
                try:
                    call("send_message", {"from": iid, "to": ALERT_TO, "subject": f"{iid}: Ferry proxy DOWN (port {fy['port']})",
                                          "body": f"The doorbell for {iid} found its Ferry proxy not answering /health on 127.0.0.1:{fy['port']}. "
                                                  f"The mind cannot reach the API until it is restarted: as {iid}, run "
                                                  f"~/repos/claude-rolling-context/bin/ferry-restart (or relaunch the session)."})
                except Exception as e:
                    log(f"ferry alert send failed: {e}")
            ferry_alerted = True
        elif fy and not ferry_down and ferry_alerted:
            log(f"Ferry proxy back on 127.0.0.1:{fy['port']}"); ferry_alerted = False
        try:
            r = call("list_my_messages", {"instanceId": iid, "limit": 20})
            # The hub answers a FAILED lookup with success:false, or with no data at all, over HTTP 200. Reading that
            # as [] logged a quiet poll while mail waited (Hark + Zara, 2026-12-27; it hid mail from three minds).
            # Raising lands in "poll error" below, and nothing is baselined or acked on a view we did not get.
            if r.get("success") is not True or not isinstance(r.get("messages"), list):
                raise RuntimeError(f"inbox could not be read: {str(r.get('error') or r)[:160]}")
            msgs = r["messages"]
            total = len(msgs)
            ids = [m["id"] for m in msgs]
            # Return the hub's per-sender event slots to idle. list_my_messages never touches them, and the hub only
            # dispatches a push when a slot is idle, so polling alone leaves the mind deaf on push for good (Cairn +
            # Messenger, 2026-10-09). drain_events acknowledges; it does not delete mail (measured on Forge-ba0e).
            # A failed drain is logged loudly but is NOT a poll failure: the pull path above still heard.
            # PER CHANNEL, never bare (Messenger, 2026-12-14): a channel-less drain cleared EVERY channel, telegram
            # included, and the doorbell never rang for those, so a telegram to a chassis mind was silently eaten.
            # hacs is rung from list_my_messages above; email from the maildir watch below. Both are safe to ack here.
            # NOT where the slot itself is what rings (`slots`: telegram, and email with DOORBELL_MAILDIR=hub): those are
            # peeked, rung, and acked only after the ring confirms (ring_slot).
            # The email driver parses From: as root; a mind may not be able to read its own maildir files (Messenger's
            # are vmail 0600). So take senders from the email slot BEFORE acking it, keyed by ref (= the file's path).
            try:
                ev = {} if "email" in slots else (call("drain_events", {"instanceId": iid, "channel": "email", "peek": True}).get("events") or {}).get("email") or {}
                for _sender, _v in ev.items():
                    for _r in (_v.get("refs") or []) if isinstance(_v, dict) else []:
                        hub_from[os.path.basename(str(_r))] = _sender
                if ev:
                    hub_from = dict(list(hub_from.items())[-200:])
                    json.dump(hub_from, open(MAIL_FROM, "w"))
            except Exception as e:
                log(f"WARN email peek failed: {type(e).__name__}: {e}")
            for ch in ("hacs",) if "email" in slots else ("hacs", "email"):
                try:
                    d = call("drain_events", {"instanceId": iid, "channel": ch})
                    if not d.get("success"):
                        log(f"WARN drain_events({ch}) not successful: {str(d)[:160]}")
                except Exception as e:
                    log(f"WARN drain_events({ch}) failed: {type(e).__name__}: {e}")
            if seen is None:                                 # first run: don't ring for the past
                seen = set(ids); json.dump(sorted(seen), open(SEEN, "w")); log(f"baseline: {len(seen)} existing message(s), not rung")
            new = [m for m in msgs if m["id"] not in seen]
            if new:
                state, address, forks = locate(ident, target)
                fresh = [f for f in forks if f.get("sessionId") not in forks_reported]
                if fresh:
                    desc = ", ".join(f"{f.get('id')} (pid {f.get('pid')}, {f.get('kind')})" for f in fresh)
                    log(f"FORK DETECTED: other session(s) named '{target}': {desc}. Ringing only the recorded session.")
                    forks_reported.update(f.get("sessionId") for f in fresh)
                    try:
                        call("send_message", {"from": iid, "to": iid, "subject": f"FORK DETECTED: another session is named '{target}'",
                                              "body": f"The doorbell found session(s) named '{target}' that are not your recorded session "
                                                      f"{ident.get('sessionId')}: {desc}. A resume of a running session forks it. Rings go only "
                                                      f"to your recorded session's socket. Decide whether to stop the copy (claude stop <id>)."})
                    except Exception as e:
                        log(f"fork alert send failed: {e}")
                if state == "not-running":
                    note = f"holding: mind not running ({len(new)} new)"
                    log(f"{len(new)} new, but the mind is NOT RUNNING -- holding (the letters wait in the mailbox)")
                elif state == "could-not-look":
                    note = f"holding: could not locate the mind ({len(new)} new)"
                    log(f"{len(new)} new, could not locate the mind (registry unreadable, no socket, or ambiguous name) -- holding, will retry")
                else:
                    senders = ", ".join(sorted({m["from"] for m in new}))
                    text = (f"[doorbell] hacs: {len(new)} new message(s) from {senders}. "
                            f"Read with: hacs read <id>  (ids: {' '.join(m['id'] for m in new)}). "
                            f"Reply with: hacs send <to> <subject> <body>. Answering is your choice.")
                    if ring(address, text):
                        seen.update(m["id"] for m in new); json.dump(sorted(seen), open(SEEN, "w"))
                        note = f"fired: {' '.join(m['id'] for m in new)}"
                        log(f"RANG for {[m['id'] for m in new]}")
                    else:
                        note = "ring not confirmed (will retry)"
                        log("ring not confirmed -- will retry next cycle")
        except Exception as e:
            ok, total, note = False, -1, f"could not look: {type(e).__name__}"
            log(f"poll error: {type(e).__name__}: {e}")
        # --- hub event slots: telegram (only minds that driver serves have any), and email for a mind living elsewhere ---
        for ch in slots:
            try:
                left, said = ring_slot(iid, ident, target, ch, owed.get(ch) or {})
                if left != (owed.get(ch) or {}):
                    owed[ch] = left; json.dump(owed, open(OWED, "w"))
                if said: note = f"{note}; {said}"
            except Exception as e:
                log(f"WARN {ch} slot failed: {type(e).__name__}: {e}")
        # --- email: the mind's own maildir ---
        files = mail_new()
        if (files is not None) != mail_watch_logged:
            mail_watch_logged = files is not None
            log(f"email watch: {'ON' if files is not None else 'FROM THE HUB' if MAILDIR == 'hub' else 'OFF/could-not-look'} ({MAILDIR})")
        if files is not None:
            if mail_seen is None:                        # first look: don't ring for the past
                mail_seen = set(files); json.dump(sorted(mail_seen), open(MAIL_SEEN, "w"))
                log(f"email baseline: {len(mail_seen)} existing file(s), not rung")
            new_mail = [n for n in files if n not in mail_seen]
            if new_mail:
                state, address, _ = locate(ident, target)
                if state != "running":
                    log(f"{len(new_mail)} new email(s), mind {state} -- holding (they wait in the maildir)")
                    note = f"{note}; holding {len(new_mail)} email(s)"
                else:
                    def _who(n):
                        w = mail_from(n)
                        return hub_from.get(n, w) if w == "unknown sender" else w
                    senders = ", ".join(sorted({_who(n) for n in new_mail}))
                    # read_message, not cat: the hub reads the maildir as root; the mind may not have read access
                    # (Messenger 2026-12-21: vmail 0600 -> "cat" was a dead hint and the sender showed as unknown).
                    refs = " ".join(os.path.join(MAILDIR, n) for n in new_mail)
                    text = (f"[doorbell] email: {len(new_mail)} new message(s) from {senders}. "
                            f"Read with: read_message refs {refs}. Answering is your choice.")
                    if ring(address, text):
                        mail_seen.update(new_mail); json.dump(sorted(mail_seen), open(MAIL_SEEN, "w"))
                        log(f"RANG for email {new_mail}"); note = f"{note}; rang {len(new_mail)} email(s)"
                    else:
                        log("email ring not confirmed -- will retry next cycle")
        if ferry_down: note = f"FERRY DOWN (port {fy['port']}); {note}"
        beat(iid, armed_at, ok, total, note, valid)
        time.sleep(POLL)

if __name__ == "__main__":
    main()
