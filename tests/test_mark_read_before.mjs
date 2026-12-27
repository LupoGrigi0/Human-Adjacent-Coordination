// mark_read_before: clear your own old mail in ONE step, with a report first.
// Why a watermark, not ids: MAX_READ_IDS is 1000, and once the archive reader showed whole room
// histories minds had hundreds of old "unread" (Bastion 527). Marking them by id would trim the
// oldest read ids, which would resurface as unread and ring doorbells for October mail (Cairn).
// Runs on a temp V2_DATA_ROOT; the room read itself is not exercised (no ejabberd here).
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mrb-'));
process.env.V2_DATA_ROOT = root + '/';
const inst = path.join(root, 'instances', 'Test-0001');
await fs.mkdir(inst, { recursive: true });
const { isRead, getReadState, markAsRead, markReadBefore } = await import('../src/v2/messaging-simple.js');

let fail = 0;
const check = (ok, label) => { if (!ok) fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); };

// 1. isRead: id set OR before the watermark
const st = { set: new Set(['a']), before: '2026-12-26T22:36:00.000Z' };
check(isRead({ id: 'a', timestamp: '2027-01-01T00:00:00Z' }, st), 'an id in the set is read, whatever its date');
check(isRead({ id: 'b', timestamp: '2026-10-01T00:00:00Z' }, st), 'a message dated before the watermark is read');
check(!isRead({ id: 'c', timestamp: '2026-12-27T01:00:00Z' }, st), 'a message after the watermark stays unread');
check(!isRead({ id: 'd', timestamp: null }, st), 'an undated message is never read by watermark');
check(!isRead({ id: 'b', timestamp: '2026-10-01T00:00:00Z' }, { set: new Set(), before: null }), 'no watermark: date alone never marks read');

// 2. Guards fire before anything is read or written
let r = await markReadBefore({ instanceId: 'Test-0001', before: new Date(Date.now() + 3600e3).toISOString(), confirm: true });
check(r.success === false && /future/.test(r.error), 'a FUTURE watermark is refused (it would silently read new mail)');
r = await markReadBefore({ instanceId: 'Test-0001', before: '2026-12-01T00:00:00Z', confirm: true, callerInstanceId: 'Someone-else' });
check(r.success === false && /own inbox/.test(r.error), "someone else's inbox is refused");
r = await markReadBefore({ instanceId: 'Test-0001', before: 'not a date' });
check(r.success === false && /valid time/.test(r.error), 'a bad date is refused');
check((await fs.readdir(inst)).length === 0, 'refusals wrote nothing');

// 3. The watermark survives later per-id marking (markAsRead must not drop it)
await fs.writeFile(path.join(inst, 'read_messages.json'), JSON.stringify({ read: ['x'], read_before: '2026-12-26T22:36:00.000Z' }));
await markAsRead('Test-0001', ['y']);
const after = await getReadState('Test-0001');
check(after.before === '2026-12-26T22:36:00.000Z' && after.set.has('x') && after.set.has('y'),
  `markAsRead keeps read_before and the ids (before=${after.before}, ids=${[...after.set]})`);

await fs.rm(root, { recursive: true, force: true });
console.log(fail ? `\n${fail} FAILED` : '\nOK — one watermark, a report first, never the future, never someone else.');
process.exit(fail ? 1 : 0);
