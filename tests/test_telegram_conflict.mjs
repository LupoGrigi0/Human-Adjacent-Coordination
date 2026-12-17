// A 409 from Telegram must NOT kill a bot's poll loop.
//
// It used to: one 409 marked the bot "DEAD until restart", and the driver host
// ran from Aug 5 to Dec 17 without one, so Flair and Axiom (10-21) and
// Messenger and Genevieve (11-17) lost Telegram -> HACS for 1-2 months behind
// a single ERROR line.
//
// Fake Telegram: the first getUpdates answers 409, later ones answer one update,
// then empty. PASS = the update is still published after the 409, and /health
// shows the bot back in 'polling' with conflicts=1.
// CONTROL: with the fake answering 409 forever, /health must show 'conflict'
// and nothing is published. A test that can't tell those apart proves nothing.
import http from 'http';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

process.env.TELEGRAM_CONFLICT_BACKOFF_MS = '200';
process.env.TELEGRAM_DISCOVERY_MS = '100000';
const { start } = await import('../src/v2/drivers/telegram-driver.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fakeTelegram(alwaysConflict) {
  let calls = 0;
  const server = http.createServer((req, res) => {
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (!req.url.includes('/getUpdates')) return json(200, { ok: true, result: true });
    calls++;
    if (alwaysConflict || calls === 1) return json(409, { ok: false, description: 'Conflict: terminated by other getUpdates request' });
    const offset = Number(new URL(req.url, 'http://x').searchParams.get('offset') || 0);
    if (offset > 1) return setTimeout(() => json(200, { ok: true, result: [] }), 50);
    json(200, { ok: true, result: [{ update_id: 1, message: { message_id: 7, date: 1, chat: { id: 4242 }, from: { first_name: 'Lupo' }, text: 'boop' } }] });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)), calls: () => calls };
}

async function run(alwaysConflict) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tg-conflict-'));
  const inst = path.join(root, 'instances', 'TestBot-0001');
  await fs.mkdir(inst, { recursive: true });
  await fs.writeFile(path.join(inst, '.hacs-identity'), JSON.stringify({ instanceId: 'TestBot-0001', chassis: 'claude-code-channel' }));
  await fs.writeFile(path.join(inst, '.env'), 'TELEGRAM_BOT_TOKEN=123:fake\n');
  await fs.writeFile(path.join(root, 'secret'), 'x');
  const tg = await fakeTelegram(alwaysConflict);
  const published = [];
  const outboundPort = 20000 + Math.floor(Math.random() * 20000);
  const driver = await start({
    publish: async (p) => { published.push(p); return { ok: true }; },
    dataRoot: root, stateDir: path.join(root, 'state'), apiBase: tg.base,
    outboundPort, hubUrl: 'http://127.0.0.1:1', secretFile: path.join(root, 'secret'),
    hubRequest: async () => ({ ok: true, json: { ok: true } }),
  });
  await sleep(1500);
  const health = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${outboundPort}/health`, (res) => {
      let raw = ''; res.on('data', (c) => { raw += c; });
      res.on('end', () => { try { resolve(JSON.parse(raw)); } catch { resolve({}); } });
    }).on('error', () => resolve({}));
  });
  await driver.stop();
  await tg.close();
  await fs.rm(root, { recursive: true, force: true });
  return { published, bot: (health.bots || []).find((b) => b.instanceId === 'TestBot-0001'), calls: tg.calls() };
}

let fail = 0;
const check = (ok, label) => { if (!ok) fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); };

const recover = await run(false);
check(recover.published.length === 1, `update published after a 409 (published=${recover.published.length}, getUpdates calls=${recover.calls})`);
check(recover.bot?.state === 'polling', `health state back to 'polling' (got ${recover.bot?.state})`);
check(recover.bot?.conflicts === 1, `health counts the conflict (conflicts=${recover.bot?.conflicts})`);
check(recover.bot?.last_ok_at !== null && 'last_error' in recover.bot, 'health fields present (last_ok_at set, last_error key present)');

const stuck = await run(true);
check(stuck.published.length === 0, `CONTROL: persistent 409 publishes nothing (published=${stuck.published.length})`);
check(stuck.bot?.state === 'conflict' && stuck.bot?.active === true,
  `CONTROL: persistent 409 shows state 'conflict', loop still active, retrying (state=${stuck.bot?.state}, calls=${stuck.calls})`);
check(stuck.calls > 1, `CONTROL: the loop kept retrying instead of dying (getUpdates calls=${stuck.calls})`);

console.log(fail ? `\n${fail} FAILED` : '\nOK — a 409 is a retry, not a death, and /health can tell conflict from polling.');
process.exit(fail ? 1 : 0);
