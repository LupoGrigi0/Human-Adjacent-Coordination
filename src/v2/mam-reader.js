/**
 * MAM archive reader: room history from ejabberd's archive (XEP-0313), paged by RSM cursor.
 *
 * WHY: readRoomHistory used `ejabberdctl get_room_history`, which returns the room's LIVE STATE,
 * capped by MUC history_size (unset = 20). Every inbox saw only a room's last 20 lines, and
 * has_more said false. Older mail was archived (mod_mam default: always) but unreachable.
 * Measured 2026-12-19: a spike as hacs-reader (no room affiliation) paged personality-messenger →
 * 251 lines, complete=true, 0 duplicates, and found a message HACS reported "not found".
 * Ship card: SHIP-CARD-archive-reader.md (Messenger).
 *
 * ROLLOUT: off unless HACS_MAM_READER=1. @xmpp/client is imported lazily, so a deploy that lands
 * before `npm install` in production can't crash the hub on a missing module.
 *
 * FAILURE: could-not-look is {ok:false}, never [] and never a silent fallback to the 20-line path.
 * A fallback would bring back exactly the bug this module exists to fix.
 *
 * ACCESS: hacs-reader can read ANY room's archive (no affiliation needed). Callers must decide who
 * may read what BEFORE calling this. Its password is root-only and read only here.
 */
import fs from 'fs/promises';
import tls from 'tls';

const CONFIG = {
  service: process.env.HACS_MAM_SERVICE || 'xmpp://127.0.0.1:5222',
  jid: process.env.HACS_MAM_JID || 'hacs-reader@smoothcurves.nexus',
  passwordFile: process.env.HACS_MAM_PASSWORD_FILE || '/root/.secrets/hacs-reader.pass',
  conference: 'conference.smoothcurves.nexus',
  pageSize: 100,
  queryTimeoutMs: 15000,
};

export function mamReaderEnabled() {
  return process.env.HACS_MAM_READER === '1';
}

// ─── Pure: one archived <result> → the message shape callers already use ──────────────────
// Same rules as parseMessageXML (messaging.js), applied to a parsed element instead of
// ejabberdctl's text output:
//   id        = <stanza-id id> (XEP-0359); the archive's result id as a fallback, flagged.
//   from      = 'sender:X ' body prefix (stripped), else the JID resource, else the local part.
//   subject   = the real <subject> element. A '<subject>' typed inside a body is just text here,
//               so the body-overwrites-subject forgery (Cairn, 2026-10-09) can't happen.
//   body      = <body> text, already decoded by the XML parser; no second unescape.
//   timestamp = <delay stamp>.
export function mamResultToMessage(result) {
  const fwd = result?.getChild?.('forwarded', 'urn:xmpp:forward:0');
  const msg = fwd?.getChild('message');
  if (!msg) return null;
  const stanzaId = msg.getChild('stanza-id', 'urn:xmpp:sid:0')?.attrs?.id;
  const id = stanzaId || result.attrs?.id || null;
  if (!id) return null;
  let body = msg.getChildText('body') || '';
  const subject = msg.getChildText('subject') || '';
  let from;
  const senderMatch = body.match(/^sender:([a-z0-9_-]+)\s+/i);
  if (senderMatch) {
    from = senderMatch[1];
    body = body.substring(senderMatch[0].length);
  } else {
    const full = msg.attrs?.from || 'unknown';
    from = full.includes('/') ? full.split('/').pop() : full.split('@')[0];
  }
  const timestamp = fwd.getChild('delay', 'urn:xmpp:delay')?.attrs?.stamp || null;
  return { id, from, subject, body, timestamp, ...(stanzaId ? {} : { id_source: 'archive' }) };
}

// ─── Transport: one long-lived XMPP connection as hacs-reader ─────────────────────────────
// The library passes only {socket, host} to the STARTTLS upgrade, so there's no option for
// ejabberd's self-signed cert. We do NOT relax TLS process-wide (that would weaken every TLS
// connection the hub makes). Instead tls.connect is wrapped ONCE, and relaxes verification only
// for a socket THIS module created AND that is connected to loopback. Everything else passes
// through untouched.
const ourSockets = new WeakSet();
let tlsWrapped = false;
function wrapTlsOnce() {
  if (tlsWrapped) return;
  tlsWrapped = true;
  const real = tls.connect;
  tls.connect = function (...args) {
    const opts = args.find((a) => a && typeof a === 'object' && !Array.isArray(a));
    const sock = opts?.socket;
    if (sock && ourSockets.has(sock) && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(sock.remoteAddress)) {
      opts.rejectUnauthorized = false;
      opts.checkServerIdentity = () => undefined;
    }
    return real.apply(this, args);
  };
}

export function createXmppTransport(config = CONFIG) {
  let xmpp = null;
  let ready = null;
  let xmlFn = null;

  async function connect() {
    const { client, xml } = await import('@xmpp/client'); // lazy: see ROLLOUT
    xmlFn = xml;
    wrapTlsOnce();
    const password = (await fs.readFile(config.passwordFile, 'utf8')).trim();
    const [username, domain] = config.jid.split('@');
    const c = client({ service: config.service, domain, username, password, resource: `hub-${process.pid}` });
    c.on('connect', () => { if (c.socket) ourSockets.add(c.socket); });
    c.on('error', () => {});                      // surfaced through the failing query instead
    c.on('offline', () => { if (xmpp === c) { xmpp = null; ready = null; } });
    c.reconnect?.stop?.();                        // we reconnect on demand, not in a loop
    await c.start();
    xmpp = c;
  }

  async function ensure() {
    if (xmpp) return;
    if (!ready) ready = connect().catch((e) => { ready = null; throw e; });
    await ready;
  }

  return {
    // One page of a room's archive, oldest first. after/before are archive ids.
    async queryPage(room, { after = null, before = null, max = config.pageSize } = {}) {
      await ensure();
      const xml = xmlFn;
      const queryid = `q${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
      const results = [];
      const onStanza = (st) => {
        const r = st.getChild('result', 'urn:xmpp:mam:2');
        if (r && r.attrs.queryid === queryid) results.push(r);
      };
      xmpp.on('stanza', onStanza);
      try {
        const rsm = [xml('max', {}, String(max))];
        if (after) rsm.push(xml('after', {}, after));
        if (before !== null) rsm.push(xml('before', {}, before || ''));
        const res = await xmpp.iqCaller.request(
          xml('iq', { type: 'set', to: `${room}@${config.conference}` },
            xml('query', { xmlns: 'urn:xmpp:mam:2', queryid },
              xml('set', { xmlns: 'http://jabber.org/protocol/rsm' }, ...rsm))),
          config.queryTimeoutMs);
        const fin = res.getChild('fin', 'urn:xmpp:mam:2');
        const set = fin?.getChild('set', 'http://jabber.org/protocol/rsm');
        return { results, complete: fin?.attrs?.complete === 'true', last: set?.getChildText('last') || null };
      } finally {
        xmpp?.removeListener('stanza', onStanza);
      }
    },
    async close() { if (xmpp) { const c = xmpp; xmpp = null; ready = null; await c.stop().catch(() => {}); } },
  };
}

// ─── Room cache: read the whole archive once, then only what's newer ──────────────────────
// Inbox polls run every ~15 s for each mind. Re-paging a 250-line room every time would be
// waste, so each room keeps its messages in memory plus the last archive id; a read fetches
// only pages after that id. The whole MAM archive is ~22 MB (Bastion, 2026-12-17), so holding
// it is cheap.
export function createRoomArchive(transport, { maxPages = 1000 } = {}) {
  const cache = new Map(); // room → { messages: [], ids: Set, last: archiveId|null }

  return {
    /** @returns {{ok:true, existed:boolean, messages:Array} | {ok:false, error:string}} */
    async read(room) {
      const entry = cache.get(room) || { messages: [], ids: new Set(), last: null };
      try {
        for (let page = 0; page < maxPages; page++) {
          const p = await transport.queryPage(room, { after: entry.last });
          for (const r of p.results) {
            const m = mamResultToMessage(r);
            if (m && !entry.ids.has(m.id)) { entry.ids.add(m.id); entry.messages.push(m); }
          }
          if (p.last) entry.last = p.last;
          if (p.complete || !p.last || p.results.length === 0) {
            cache.set(room, entry);
            return { ok: true, existed: true, messages: entry.messages.slice() };
          }
        }
        return { ok: false, error: `mam(${room}): more than ${maxPages} pages without completing` };
      } catch (err) {
        const cond = err?.condition || '';
        // A room that doesn't exist answers item-not-found: that's an absent room, not a failure.
        // The caller decides whether absent is benign (absentRoomIsBenign).
        if (cond === 'item-not-found') return { ok: true, existed: false, messages: [] };
        return { ok: false, error: `mam(${room}): ${cond || err?.message || String(err)}`.slice(0, 200) };
      }
    },
    forget(room) { cache.delete(room); },
  };
}

/**
 * Read a room; if the archive answers 'forbidden', run grant(room) and retry ONCE.
 * Pure orchestration (read/grant/onForbidden injected) so it's testable without ejabberd.
 */
export async function readWithGrant(room, read, grant, onForbidden = () => {}) {
  const first = await read(room);
  if (first.ok || !/forbidden/i.test(first.error || '')) return first;
  await onForbidden();
  if (!(await grant(room))) return first;
  return read(room);
}

let shared = null;
/** The hub's single archive reader (lazy). */
export function roomArchive() {
  if (!shared) shared = createRoomArchive(createXmppTransport());
  return shared;
}
