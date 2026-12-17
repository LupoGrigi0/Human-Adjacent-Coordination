// The drivers bridge mail/telegram for whoever OWNS the mailbox or bot, not for
// whoever carries chassis=claude-code-channel. That tag meant "v1 local channel
// mind", and gating on it silently skipped every v2 mind without it
// (Flair, Cairn, Crossing, Zara) and every remote mind (Forge).
// DESIGN-delivery-ownership, Messenger 2026-12-17.
//
// Run against the old drivers, the first email case and the telegram case FAIL.
// That is the control: this test can see the bug it was written for.
import http from 'http';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

process.env.TELEGRAM_DISCOVERY_MS = '100000';
const { start: startEmail } = await import('../src/v2/drivers/email-driver.js');
const { start: startTelegram } = await import('../src/v2/drivers/telegram-driver.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let fail = 0;
const check = (ok, label) => { if (!ok) fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); };

async function mkInstance(root, id, { prefs = false, chassis = null, maildir = false, oldMail = 0, token = null } = {}) {
  const dir = path.join(root, 'instances', id);
  await fs.mkdir(dir, { recursive: true });
  if (prefs) await fs.writeFile(path.join(dir, 'preferences.json'), JSON.stringify({ instanceId: id, name: id }));
  if (chassis) await fs.writeFile(path.join(dir, '.hacs-identity'), JSON.stringify({ instanceId: id, chassis }));
  if (token) await fs.writeFile(path.join(dir, '.env'), `TELEGRAM_BOT_TOKEN=${token}\n`);
  if (maildir) {
    await fs.mkdir(path.join(dir, 'mail', 'new'), { recursive: true });
    for (let i = 0; i < oldMail; i++) {
      await fs.writeFile(path.join(dir, 'mail', 'new', `old-${i}`), `From: Old <old@x>\n\nold ${i}\n`);
    }
  }
  return dir;
}

// ---------------------------------------------------------------- email ----
{
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'own-email-'));
  const legacy = await mkInstance(root, 'Legacy-0001', { prefs: true, maildir: true, oldMail: 2 }); // v2, no chassis
  await mkInstance(root, 'Stray-0002', { maildir: true, oldMail: 1 });                               // maildir, not registered
  await mkInstance(root, 'Chassis-0003', { chassis: 'claude-code-channel', maildir: true, oldMail: 1 }); // watched by the old gate
  const published = [];
  const driver = await startEmail({
    publish: async (p) => { published.push(p); return { ok: true }; },
    dataRoot: root, stateDir: path.join(root, 'state'),
  });
  await sleep(300);
  await fs.writeFile(path.join(legacy, 'mail', 'new', 'fresh-1'), 'From: Paula <paula@x>\n\nhello\n');
  await sleep(800);
  await driver.stop?.();
  const to = (id) => published.filter((p) => p.target === id);

  check(to('Legacy-0001').some((p) => p.ref.endsWith('fresh-1')),
    `registered mind WITHOUT chassis gets new mail bridged (published for it: ${to('Legacy-0001').length})`);
  check(!to('Legacy-0001').some((p) => p.ref.includes('/old-')),
    'never-watched maildir is BASELINED: its 2 old messages are not published');
  check(to('Stray-0002').length === 0, 'an unregistered maildir is not a mind: nothing published');
  check(to('Chassis-0003').length === 1,
    `a maildir the OLD gate already watched keeps catching mail that landed while down (published: ${to('Chassis-0003').length})`);
  await fs.rm(root, { recursive: true, force: true });
}

// ------------------------------------------------------------- telegram ----
async function fakeTelegram() {
  const hits = { polled: new Set(), webhookChecks: 0 };
  const server = http.createServer((req, res) => {
    const json = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    const token = req.url.split('/')[1].slice(3);
    if (req.url.includes('/getWebhookInfo')) {
      hits.webhookChecks++;
      return json({ ok: true, result: { url: token === '2:hooked' ? 'https://elsewhere.example/hook' : '' } });
    }
    if (req.url.includes('/getUpdates')) { hits.polled.add(token); return setTimeout(() => json({ ok: true, result: [] }), 50); }
    json({ ok: true, result: true });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, hits, close: () => new Promise((r) => server.close(r)) };
}
{
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'own-tg-'));
  await mkInstance(root, 'Legacy-0001', { prefs: true, token: '1:legacy' });                 // v2, no chassis
  await mkInstance(root, 'Hooked-0002', { prefs: true, token: '2:hooked' });                 // webhook-owned
  await mkInstance(root, 'Stray-0003', { token: '3:stray' });                                // token, not registered
  await fs.writeFile(path.join(root, 'secret'), 'x');
  const tg = await fakeTelegram();
  const port = 20000 + Math.floor(Math.random() * 20000);
  const driver = await startTelegram({
    publish: async () => ({ ok: true }), dataRoot: root, stateDir: path.join(root, 'state'), apiBase: tg.base,
    outboundPort: port, hubUrl: 'http://127.0.0.1:1', secretFile: path.join(root, 'secret'),
    hubRequest: async () => ({ ok: true, json: { ok: true } }),
  });
  await sleep(600);
  await driver.stop();
  await tg.close();
  check(tg.hits.polled.has('1:legacy'), 'registered mind WITHOUT chassis: its bot is polled');
  check(!tg.hits.polled.has('2:hooked'), 'webhook-owned bot is NOT polled (we would not be its only consumer)');
  check(!tg.hits.polled.has('3:stray'), 'token in an unregistered dir: not polled');
  await fs.rm(root, { recursive: true, force: true });
}

console.log(fail ? `\n${fail} FAILED` : '\nOK — delivery follows ownership, not chassis.');
process.exit(fail ? 1 : 0);
