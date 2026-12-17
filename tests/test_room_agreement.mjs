// Send and read must derive the SAME personality room for an instance.
// They didn't: send used prefs.personality || prefs.name || id-stem, read used the
// id stem. TagsFx-01's mail went to personality-tagsfx-01 while its inbox read
// personality-tagsfx, which never existed (Hark + Messenger, 2026-12-17).
//
// Pure: exercises derivePersonality, the one rule both sides now call. The
// CONTROL re-runs the old read rule and must DISAGREE on the case that broke;
// if it agrees, this test can no longer see the bug and says so.
import { derivePersonality, extractPersonalityFromInstanceId, sanitizeIdentifier } from '../src/v2/messaging.js';

const room = (prefs, id) => `personality-${sanitizeIdentifier(derivePersonality(prefs, id))}`;
const cases = [
  // [label, prefs, instanceId, expected room]
  ['name with a dash, no personality (TagsFx-01)', { name: 'TagsFx-01' }, 'TagsFx-01', 'personality-tagsfx-01'],
  ['explicit personality wins',                    { name: 'smp1160', personality: 'Kai' }, 'smp1160-flow-581a', 'personality-kai'],
  ['ordinary mind, name == stem',                  { name: 'Messenger' }, 'Messenger-aa2a', 'personality-messenger'],
  ['unreadable prefs fall back to the stem',       null, 'Forge-ba0e', 'personality-forge'],
];

let fail = 0;
for (const [label, prefs, id, want] of cases) {
  const got = room(prefs, id);
  const ok = got === want;
  if (!ok) fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: ${got}${ok ? '' : `  (want ${want})`}`);
}

// Control: the OLD read rule must disagree with send on the case that broke.
const oldRead = `personality-${extractPersonalityFromInstanceId('TagsFx-01')}`;
const send = room({ name: 'TagsFx-01' }, 'TagsFx-01');
if (oldRead === send) {
  fail++;
  console.log('FAIL  CONTROL: old read rule agrees with send on TagsFx-01 — this test cannot see the bug');
} else {
  console.log(`PASS  CONTROL: old read rule (${oldRead}) disagrees with send (${send}), as it did in production`);
}

console.log(fail ? `\n${fail} FAILED` : '\nOK — send and read derive one room.');
process.exit(fail ? 1 : 0);
