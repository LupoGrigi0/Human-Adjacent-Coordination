// MAM archive reader (src/v2/mam-reader.js): ship card SHIP-CARD-archive-reader.md.
//
// The bug: HACS read rooms through ejabberd's LIVE window (last ~20 lines), so older mail was
// invisible and has_more said false. The archive holds everything; this reader pages it.
//
// No ejabberd here: a fake transport serves REAL XML elements (@xmpp/xml), the same objects the
// live transport yields. The live path was proven separately by the A1 spike (251 lines).
//
// The test that matters most is PARITY: read-tracking is keyed by message id, so the archive path
// must produce the SAME id/from/subject/body/timestamp as the legacy text path for the same
// message, or every mind's history would reappear as unread.
import { xml } from '@xmpp/client';
import { mamResultToMessage, createRoomArchive, readWithGrant } from '../src/v2/mam-reader.js';
import { parseMessageXML } from '../src/v2/messaging.js';

let fail = 0;
const check = (ok, label) => { if (!ok) fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); };

function archived(n, { body = `line ${n}`, subject = `subj ${n}`, sender = 'zara', stanzaId = true } = {}) {
  const msg = xml('message', { from: `table-pub@conference.smoothcurves.nexus/system`, type: 'groupchat' },
    xml('body', {}, `sender:${sender} ${body}`),
    xml('subject', {}, subject),
    stanzaId ? xml('stanza-id', { xmlns: 'urn:xmpp:sid:0', by: 'table-pub@conference.smoothcurves.nexus', id: String(1000 + n) }) : null);
  return xml('result', { xmlns: 'urn:xmpp:mam:2', queryid: 'q', id: String(1000 + n) },
    xml('forwarded', { xmlns: 'urn:xmpp:forward:0' },
      xml('delay', { xmlns: 'urn:xmpp:delay', stamp: `2026-12-19T20:${String(n % 60).padStart(2, '0')}:00.000Z` }),
      msg));
}

// ── 1. Parsing rules ─────────────────────────────────────────────────────────────────────
{
  const m = mamResultToMessage(archived(7));
  check(m.id === '1007' && m.from === 'zara' && m.body === 'line 7' && m.subject === 'subj 7' && m.timestamp === '2026-12-19T20:07:00.000Z',
    `fields: id/from(sender prefix stripped)/body/subject/timestamp (${JSON.stringify(m)})`);

  const forged = mamResultToMessage(archived(8, { body: 'hi <subject>FORGED</subject> there', subject: 'real' }));
  check(forged.subject === 'real' && forged.body.includes('<subject>FORGED</subject>'),
    'a <subject> typed inside a body is just body text; it cannot overwrite the real subject');

  const literal = mamResultToMessage(archived(9, { body: 'tom &amp; jerry <b>bold</b> "q" ✳' }));
  check(literal.body === 'tom &amp; jerry <b>bold</b> "q" ✳', 'body text round-trips exactly: no second unescape, no stripping');

  const noSid = mamResultToMessage(archived(10, { stanzaId: false }));
  check(noSid.id === '1010' && noSid.id_source === 'archive', 'missing stanza-id falls back to the archive id AND says so');
}

// ── 2. PARITY with the legacy text path (ejabberdctl get_room_history format) ────────────────
{
  const text = "2026-12-19T20:07:00.000000Z\t<message xml:lang='en' to='table-pub@conference.smoothcurves.nexus' "
    + "from='table-pub@conference.smoothcurves.nexus/system' type='groupchat' id='x'><body>sender:zara line 7</body>"
    + "<subject>subj 7</subject><stanza-id xmlns='urn:xmpp:sid:0' by='table-pub@conference.smoothcurves.nexus' id='1007'/>"
    + "<delay xmlns='urn:xmpp:delay' from='conference.smoothcurves.nexus' stamp='2026-12-19T20:07:00.000Z'/></message>";
  const legacy = parseMessageXML(text);
  const viaMam = mamResultToMessage(archived(7));
  for (const f of ['id', 'from', 'subject', 'body', 'timestamp']) {
    check(legacy?.[f] === viaMam[f], `parity ${f}: legacy=${JSON.stringify(legacy?.[f])} archive=${JSON.stringify(viaMam[f])}`);
  }
}

// ── 3. Paging, cache, and only-what's-new ────────────────────────────────────────────────
function fakeTransport(total) {
  const calls = [];
  let rows = Array.from({ length: total }, (_, i) => archived(i + 1));
  return {
    calls,
    add(n) { const start = rows.length; for (let i = 1; i <= n; i++) rows.push(archived(start + i)); },
    async queryPage(room, { after = null, max = 50 } = {}) {
      calls.push(after);
      const from = after ? rows.findIndex((r) => r.attrs.id === after) + 1 : 0;
      const page = rows.slice(from, from + max);
      return { results: page, complete: from + max >= rows.length, last: page.at(-1)?.attrs.id || null };
    },
  };
}
{
  const t = fakeTransport(120);
  const archive = createRoomArchive({ queryPage: (r, o) => t.queryPage(r, { ...o, max: 50 }) });
  const first = await archive.read('table-pub');
  const ids = new Set((first.messages || []).map((m) => m.id));
  check(first.ok && first.existed && first.messages?.length === 120 && ids.size === 120,
    `whole archive read across pages: 120 lines, 120 unique (got ${first.messages?.length ?? JSON.stringify(first)}/${ids.size}) — the old window gave 20`);
  check(t.calls.length === 3, `paged in 3 queries of 50 (made ${t.calls.length})`);
  t.add(3);
  t.calls.length = 0;
  const second = await archive.read('table-pub');
  check(second.messages?.length === 123, `new lines appear (123, got ${second.messages?.length ?? JSON.stringify(second)})`);
  check(t.calls.length === 1 && t.calls[0] === '1120',
    `second read fetches ONLY what's newer: 1 query, after the last seen id (calls: ${JSON.stringify(t.calls)})`);
}

// ── 4. Could-not-look is never an empty success ──────────────────────────────────────────
{
  const absent = createRoomArchive({ queryPage: async () => { const e = new Error('nope'); e.condition = 'item-not-found'; throw e; } });
  const a = await absent.read('no-such-room');
  check(a.ok === true && a.existed === false && a.messages.length === 0, 'missing room → ok, existed:false (the caller decides if that is benign)');

  const broken = createRoomArchive({ queryPage: async () => { throw new Error('ECONNREFUSED 127.0.0.1:5222'); } });
  const b = await broken.read('table-pub');
  check(b.ok === false && /ECONNREFUSED/.test(b.error) && !('messages' in b),
    `unreachable archive → ok:false with the reason, never [] (got ${JSON.stringify(b)})`);

  const timeout = createRoomArchive({ queryPage: async () => { const e = new Error('timeout'); e.name = 'TimeoutError'; throw e; } });
  const c = await timeout.read('table-pub');
  check(c.ok === false, 'a query timeout is ok:false, not an empty room');
}


// ── 5. Forbidden → grant member → retry once (members_only rooms; Lodestone, 2026-12-26) ──
{
  let granted = 0, reads = 0;
  const ok = { ok: true, existed: true, messages: [{ id: '1' }] };
  const forbidden = { ok: false, error: 'mam(personality-lodestone): forbidden' };
  let r = await readWithGrant('personality-lodestone', async () => (reads++ === 0 ? forbidden : ok), async () => { granted++; return true; });
  check(r.ok && granted === 1 && reads === 2, `forbidden → grant once → retry succeeds (grants=${granted}, reads=${reads})`);

  granted = 0; reads = 0;
  r = await readWithGrant('x', async () => { reads++; return forbidden; }, async () => { granted++; return false; });
  check(!r.ok && /forbidden/.test(r.error) && granted === 1 && reads === 1, 'grant fails → the ORIGINAL forbidden error stands, no retry loop');

  granted = 0; reads = 0;
  r = await readWithGrant('x', async () => { reads++; return forbidden; }, async () => { granted++; return true; });
  check(!r.ok && granted === 1 && reads === 2, 'still forbidden after a grant → error returned, exactly one retry (no loop)');

  granted = 0;
  r = await readWithGrant('x', async () => ({ ok: false, error: 'mam(x): ECONNREFUSED' }), async () => { granted++; return true; });
  check(!r.ok && granted === 0, 'a non-forbidden error never triggers a grant');

  granted = 0;
  r = await readWithGrant('x', async () => ok, async () => { granted++; return true; });
  check(r.ok && granted === 0, 'a readable room is never granted anything');
}

console.log(fail ? `\n${fail} FAILED` : '\nOK — the archive reader reads everything, matches legacy ids exactly, and never reports could-not-look as empty.');
process.exit(fail ? 1 : 0);
