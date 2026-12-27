// Local callers are never rate limited; remote callers still are, even when they forge
// X-Forwarded-For (Lupo's request, 2026-12-27; Bastion's watch items 1-3).
//
// A real Express app with the hub's settings: trust proxy 'loopback', express-rate-limit, and the
// same skip rule. Every request arrives over loopback, as nginx's do. X-Forwarded-For is built the
// way nginx's $proxy_add_x_forwarded_for builds it: whatever the client sent, then the real peer.
import express from 'express';
import rateLimit from 'express-rate-limit';
import http from 'http';
import { isExemptClient } from '../src/rate-limit-exempt.js';

const MAX = 5;
const exempt = new Set(['127.0.0.1', '::1', '10.48.0.5']); // loopback + one "own interface"

const app = express();
app.set('trust proxy', 'loopback');
app.use(rateLimit({ windowMs: 60000, max: MAX, skip: (req) => isExemptClient(req.ip, exempt) }));
app.get('/x', (req, res) => res.json({ ip: req.ip }));
const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const port = server.address().port;

const get = (xff) => new Promise((resolve) => {
  http.get({ host: '127.0.0.1', port, path: '/x', headers: xff ? { 'X-Forwarded-For': xff } : {} }, (res) => {
    let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, body: b }));
  });
});
async function burst(xff, n = MAX * 3) {
  const codes = []; for (let i = 0; i < n; i++) codes.push((await get(xff)).status);
  return { ok: codes.filter((c) => c === 200).length, limited: codes.filter((c) => c === 429).length };
}

let fail = 0;
const check = (ok, label) => { if (!ok) fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); };

// nginx appends the real peer: "<client-supplied>, <remote_addr>"
const viaNginx = (peer, forged) => (forged ? `${forged}, ${peer}` : peer);

const direct = await burst(null);                            // hacs-mcp-proxy straight to the hub
check(direct.limited === 0, `direct local caller (no XFF): never limited (${direct.ok} ok, ${direct.limited} 429)`);

const ownIf = await burst(viaNginx('10.48.0.5'));            // a mind on this host, via the public URL
check(ownIf.limited === 0, `this host's own address via nginx: never limited (${ownIf.ok} ok, ${ownIf.limited} 429)`);

const remote = await burst(viaNginx('203.0.113.9'));
check(remote.ok === MAX && remote.limited === MAX * 2, `remote caller: limited after ${MAX} (${remote.ok} ok, ${remote.limited} 429)`);

const forged1 = await burst(viaNginx('198.51.100.7', '127.0.0.1'));
check(forged1.limited > 0, `remote caller forging "X-Forwarded-For: 127.0.0.1": STILL limited (${forged1.ok} ok, ${forged1.limited} 429)`);

const forged2 = await burst(viaNginx('198.51.100.8', '10.48.0.5'));
check(forged2.limited > 0, `remote caller forging this host's address: STILL limited (${forged2.ok} ok, ${forged2.limited} 429)`);

const notListed = await burst(viaNginx('10.48.0.2'));
check(notListed.limited > 0, `10.48.0.2 (not this host's address, not listed): limited until explicitly exempted (${notListed.limited} 429)`);

server.close();
console.log(fail ? `\n${fail} FAILED` : '\nOK — local callers are exempt; remote callers are limited, forged headers included.');
process.exit(fail ? 1 : 0);
