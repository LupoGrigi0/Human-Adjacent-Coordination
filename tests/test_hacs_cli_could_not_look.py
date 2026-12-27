#!/usr/bin/env python3
"""hacs CLI: a failed lookup must never print "(inbox empty)".

Zara (2026-12-27) pointed HACS_URL at a stand-in hub: success:false, a JSON-RPC error, and a real
empty list all printed "(inbox empty)" with exit 0. This replays her cases plus HTTP 429/502 and a
real success. Exit code 3 = COULD NOT LOOK. Run: python3 tests/test_hacs_cli_could_not_look.py
"""
import http.server, json, os, subprocess, sys, tempfile, threading

CLI = os.path.join(os.path.dirname(__file__), "..", "src", "chassis", "claude-code-linux", "hacs.py")
REPLY = {}

class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        code, body = REPLY["code"], REPLY["body"]
        self.send_response(code); self.send_header("Content-Type", "application/json"); self.end_headers()
        self.wfile.write(json.dumps(body).encode())
    def log_message(self, *a): pass

srv = http.server.HTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
home = tempfile.mkdtemp()
json.dump({"instanceId": "Test-0001"}, open(os.path.join(home, ".hacs-identity"), "w"))
env = dict(os.environ, HOME=home, HACS_URL=f"http://127.0.0.1:{srv.server_port}/mcp")

def run(args, code, body):
    REPLY.update(code=code, body=body)
    p = subprocess.run([sys.executable, CLI, *args], env=env, capture_output=True, text=True, timeout=30)
    return p.returncode, p.stdout + p.stderr

def data(d): return {"jsonrpc": "2.0", "id": 1, "result": {"data": d}}

fails = 0
def check(ok, label):
    global fails
    fails += 0 if ok else 1
    print(("PASS  " if ok else "FAIL  ") + label)

cases = [
    ("hub success:false (history_unavailable)", 200, data({"success": False, "error": "mam(personality-x): forbidden", "reason": "history_unavailable"})),
    ("JSON-RPC error object", 200, {"jsonrpc": "2.0", "id": 1, "error": {"code": -32603, "message": "boom"}}),
    ("HTTP 429", 429, {"error": "Too many requests"}),
    ("HTTP 502", 502, {}),
    ("reply without a messages list", 200, data({"success": True})),
]
for label, code, body in cases:
    rc, out = run(["inbox"], code, body)
    check(rc == 3 and "(inbox empty)" not in out and "COULD NOT LOOK" in out and "Traceback" not in out,
          f"inbox, {label}: exit 3, says COULD NOT LOOK, never '(inbox empty)' (rc={rc})")

rc, out = run(["inbox"], 200, data({"success": True, "messages": []}))
check(rc == 0 and "(inbox empty)" in out, f"a REAL empty inbox still says '(inbox empty)', exit 0 (rc={rc})")

rc, out = run(["inbox"], 200, data({"success": True, "messages": [{"id": "1", "date": "2026-12-27T19:00:00Z", "from": "zara", "subject": "hi"}]}))
check(rc == 0 and "zara" in out, f"a real message lists normally (rc={rc})")

rc, out = run(["read", "123"], 200, data({"success": False, "error": "Message not found"}))
check(rc == 3 and "From: None" not in out, f"read on error: exit 3, never 'From: None' (rc={rc})")

rc, out = run(["read", "123"], 200, data({"success": True, "from": "zara", "subject": "s", "body": "b", "date": "d"}))
check(rc == 0 and "From: zara" in out, f"read on success prints the message (rc={rc})")

srv.shutdown()
print(f"\n{fails} FAILED" if fails else "\nOK — the CLI never reports could-not-look as an empty inbox.")
sys.exit(1 if fails else 0)
