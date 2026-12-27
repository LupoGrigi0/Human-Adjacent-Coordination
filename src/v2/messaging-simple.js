/**
 * MCP Coordination System - Simple Messaging API
 * Convenience layer over XMPP messaging for everyday instance use
 *
 * Power users: use xmpp_send_message, xmpp_get_messages, xmpp_get_message
 * Everyone else: use these simpler APIs
 *
 * Design principles:
 * - Minimal parameters in, minimal tokens out
 * - Every field in the response must earn its place
 * - Read tracking so instances never see the same message twice
 * - Fuzzy matching so typos don't lose messages
 *
 * @author Messenger (Messenger-aa2a)
 * @date 2026-02-28
 */

import path from 'path';
import { logger } from '../logger.js';
import { readPreferences, readJSON, writeJSON, listDir, listSubdirectories } from './data.js';
import { getInstancesDir, getInstanceDir } from './config.js';
import {
  XMPP_CONFIG,
  sanitizeIdentifier,
  ejabberdctl,
  isXMPPAvailable,
  ensureRoom,
  parseMessageXML,
  truncateSubject,
  personalityForInstance,
  getInstanceRooms,
  checkRateLimit,
  sendMessage as sendMessageXMPP,
  getMessage as getMessageXMPP,
  readRoomHistory
} from './messaging.js';
import { readJsonlStore } from './read-message.js';

// ─── Constants ──────────────────────────────────────────────────────────

const MAX_READ_IDS = 1000;
const UNREAD_ID_CAP = 5;   // do_i_have_new_messages returns at most this many ids

// ─── Read Tracking Helpers ──────────────────────────────────────────────

/**
 * Get the set of message IDs this instance has read
 * @param {string} instanceId
 * @returns {Promise<Set<string>>}
 */
export async function getReadMessages(instanceId) {
  try {
    const readPath = path.join(getInstanceDir(instanceId), 'read_messages.json');
    const data = await readJSON(readPath);
    return new Set(data?.read || []);
  } catch {
    return new Set();
  }
}

/**
 * Full read state: the id set PLUS a watermark. A message is read if its id is in the set OR it
 * is dated before `before` (set by mark_read_before). The watermark exists because, once the
 * archive reader made inboxes show whole room histories (2026-12-27), minds had hundreds of old
 * "unread" messages (Bastion 527), and marking them id by id would overflow MAX_READ_IDS. The
 * oldest read ids would be trimmed and resurface as unread, ringing doorbells for October mail
 * (Cairn's catch). One timestamp can't overflow, and it covers every page.
 * @returns {Promise<{set:Set<string>, before:string|null}>}
 */
export async function getReadState(instanceId) {
  try {
    const data = await readJSON(path.join(getInstanceDir(instanceId), 'read_messages.json'));
    return { set: new Set(data?.read || []), before: typeof data?.read_before === 'string' ? data.read_before : null };
  } catch {
    return { set: new Set(), before: null };
  }
}

/** Is this message read under `state`? (id in the set, or dated before the watermark) */
export function isRead(m, state) {
  if (state.set.has(m.id)) return true;
  return !!(state.before && m.timestamp && m.timestamp < state.before);
}

/**
 * Mark message IDs as read for this instance
 * @param {string} instanceId
 * @param {string[]} messageIds
 */
export async function markAsRead(instanceId, messageIds) {
  if (!messageIds || messageIds.length === 0) return;

  const readPath = path.join(getInstanceDir(instanceId), 'read_messages.json');
  let data;
  try {
    data = await readJSON(readPath);
  } catch {
    data = null;
  }

  const existing = data?.read || [];
  const readSet = new Set(existing);
  for (const id of messageIds) {
    readSet.add(id);
  }

  // Convert back to array, cap at MAX_READ_IDS (trim oldest = front of array)
  let readArray = [...readSet];
  if (readArray.length > MAX_READ_IDS) {
    readArray = readArray.slice(readArray.length - MAX_READ_IDS);
  }

  await writeJSON(readPath, {
    read: readArray,
    ...(typeof data?.read_before === 'string' ? { read_before: data.read_before } : {}),
    updatedAt: new Date().toISOString(),
  });
}

// ─── Room History Helper ────────────────────────────────────────────────

/**
 * Parse ejabberd room history output into message objects
 * @param {string} historyOutput - Raw output from get_room_history
 * @returns {Array<{id, from, subject, body, timestamp}>}
 */
function parseRoomHistory(historyOutput) {
  if (!historyOutput || !historyOutput.trim()) return [];

  const rawMessages = historyOutput.split(/(?=^\d{4}-\d{2}-\d{2}T[^\t]*\t<message)/m);
  const messages = [];

  for (const rawMsg of rawMessages) {
    if (!rawMsg.trim()) continue;
    const parsed = parseMessageXML(rawMsg);
    if (parsed) {
      messages.push(parsed);
    }
  }

  return messages;
}

// ─── Fuzzy Instance Matching ────────────────────────────────────────────

/**
 * Find an instance by exact or fuzzy match
 * Exported for event-broker.js: the doorbell safety net resolves raw
 * xmpp_send_message targets with the SAME matcher send_message uses, so
 * the emitted event target matches subscriptions whenever the archive
 * delivery would have.
 * @param {string} to - The recipient string to match
 * @returns {Promise<{match: string|null, candidates: string[]}>}
 */
export async function fuzzyMatchInstance(to) {
  let dirs;
  try {
    // Directories only — a stray file (instances/.gitignore) must not become
    // a fuzzy-match candidate. (Crossing-2d23, 2026-08-10)
    dirs = await listSubdirectories(getInstancesDir());
  } catch {
    return { match: null, candidates: [] };
  }

  const toLower = to.toLowerCase();

  // Exact match first (case-insensitive)
  const exactMatch = dirs.find(d => d.toLowerCase() === toLower);
  if (exactMatch) return { match: exactMatch, candidates: [] };

  // Score all instances
  const scored = dirs.map(dir => {
    const dirLower = dir.toLowerCase();
    // Extract the name part (everything before the last dash-hex suffix)
    const lastDash = dir.lastIndexOf('-');
    const namePart = lastDash > 0 ? dir.substring(0, lastDash).toLowerCase() : dirLower;

    let score = 0;
    if (dirLower.startsWith(toLower)) score = Math.max(score, 80);
    if (namePart === toLower) score = Math.max(score, 70);
    if (dirLower.includes(toLower)) score = Math.max(score, 50);
    if (namePart.startsWith(toLower)) score = Math.max(score, 40);

    return { instanceId: dir, score };
  })
    .filter(s => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);

  // Single high-confidence match
  if (scored.length === 1 && scored[0].score >= 70) {
    return { match: scored[0].instanceId, candidates: [] };
  }

  return { match: null, candidates: scored.map(s => s.instanceId) };
}

/**
 * Is an ABSENT personality room benign for this instance, or a failure?
 *
 * readRoomHistory classifies "the room does not exist" as benign and returns an
 * EMPTY history. That is right for a brand-new mind — no room means no mail, and
 * it must get a clean empty inbox rather than an error. It is WRONG for an
 * established mind, and on 2026-11-25 it bit me: do_i_have_new_messages returned
 * {new_messages:false, total_unread:0} while twenty messages sat unread in that
 * room. I reported "no new messages" to Lupo on the strength of it. Twenty minutes
 * later the same call returned 20. The room had been transiently absent — the v2
 * and Ferry rollouts were in flight — and my benign branch rendered that as
 * "you have no mail", with success:true.
 *
 * So the benign branch REINTRODUCED, at a narrower aperture, the exact defect it
 * was added to fix: I-could-not-look reported as there-is-nothing-there.
 *
 * THE DISCRIMINATOR IS A DENOMINATOR, as it has been every other time: ask a
 * register that does NOT come from the thing being measured. read_messages.json is
 * written on the READ path and is independent of the room. If this mind has ever
 * read a message, that room has existed and held mail — so its absence now is a
 * failure, not an empty inbox.
 *
 * Cheap, and deliberately errs toward LOUD: on any doubt about the evidence we
 * treat absence as a failure, because a false "no mail" is silent and a false
 * error is not.
 *
 * @returns {Promise<boolean>} true when an absent room genuinely means "no mail yet"
 */
async function absentRoomIsBenign(instanceId) {
  try {
    const { set, before } = await getReadState(instanceId);
    return set.size === 0 && !before;   // never read anything => plausibly a new mind
  } catch {
    return false;                // cannot tell => treat absence as a failure
  }
}

// ─── Public API Functions ───────────────────────────────────────────────

/**
 * @hacs-endpoint
 * @tool send_message
 * @version 1.0.0
 * @category messaging
 * @status stable
 * @description
 * Send a message directly to another instance. Simple API - just provide
 * sender, recipient, and subject. If the recipient can't be found exactly,
 * returns close matches so you can try again.
 *
 * This is for direct instance-to-instance messaging only. For role, project,
 * or broadcast messaging, use xmpp_send_message instead.
 *
 * @param {string} from - Your instanceId [required]
 * @param {string} to - Recipient instanceId [required]
 * @param {string} subject - Message subject [required]
 * @param {string} body - Message body [optional]
 * @returns {boolean} .success - Whether the message was delivered
 * @returns {string} .delivered_to - The resolved recipient instanceId
 * @error MISSING_PARAMETER - from, to, or subject not provided
 * @error SENDER_NOT_FOUND - Your instanceId doesn't exist
 * @error RECIPIENT_NOT_FOUND - Recipient not found, close_matches provided
 */
export async function sendMessageSimple(params) {
  const { from, to, subject, body } = params;

  if (!from || !to || !subject) {
    return {
      success: false,
      error: 'from, to, and subject are required',
    };
  }

  // Rate limit checked downstream by sendMessage in messaging.js — no duplicate check here

  if (!await isXMPPAvailable()) {
    return { success: false, error: 'Messaging system unavailable' };
  }

  // Validate sender exists
  let senderPrefs;
  try {
    senderPrefs = await readPreferences(from);
  } catch {
    senderPrefs = null;
  }
  if (!senderPrefs) {
    return { success: false, error: `Sender '${from}' not found. Have you bootstrapped?` };
  }

  // Fuzzy match recipient
  const match = await fuzzyMatchInstance(to);
  if (!match.match) {
    const result = {
      success: false,
      error: `Recipient '${to}' not found`,
    };
    if (match.candidates.length > 0) {
      result.close_matches = match.candidates;
    }
    result.suggestion = 'Use get_all_instances to see all available recipients';
    return result;
  }

  // Send via XMPP backend
  try {
    const result = await sendMessageXMPP({
      from,
      to: match.match,
      subject,
      body: body || undefined,
    });

    if (result.success) {
      return { success: true, delivered_to: match.match };
    }
    return { success: false, error: result.error || 'Send failed' };
  } catch (error) {
    await logger.error('sendMessageSimple failed', { error: error.message });
    return { success: false, error: error.message };
  }
}

/**
 * @hacs-endpoint
 * @tool list_my_messages
 * @version 1.0.0
 * @category messaging
 * @status stable
 * @description
 * List your unread messages. Returns just the essentials: message ID, sender,
 * subject, and date. Use get_message(id) to read the full message body.
 *
 * Messages you've already read are filtered out automatically.
 *
 * @param {string} instanceId - Your instanceId [required]
 * @param {number} limit - Max messages to return, default 5 [optional]
 * @returns {boolean} .success
 * @returns {array} .messages - Array of {id, from, subject, date}
 * @returns {boolean} .more_unread - True if you have more unread messages
 * @returns {string} .hint - Reminder to use get_message(id)
 */
export async function listMyMessages(params) {
  const { instanceId, limit = 5 } = params;

  if (!instanceId) {
    return { success: false, error: 'instanceId is required' };
  }

  if (!checkRateLimit(instanceId)) {
    return { success: false, error: 'Rate limit exceeded. Wait a moment.' };
  }

  if (!await isXMPPAvailable()) {
    return { success: false, error: 'Messaging system unavailable' };
  }

  try {
    const personality = await personalityForInstance(instanceId);
    if (!personality) {
      return { success: false, error: 'Could not determine personality from instanceId' };
    }

    const roomName = `personality-${personality}`;

    // Fetch room history
    // COULD NOT LOOK must never read as FOUND NOTHING. A hub-side failure used to
    // come back as {success:true, messages:[]} and no client could detect it, which
    // made every poller's "no mail" unprovable. (Forge-ba0e measured it;
    // Cairn-2001 escalated it as a blocker on three independent pollers.)
    const hist = await readRoomHistory(roomName);
    if (!hist.ok) {
      return {
        success: false,
        error: hist.error,
        reason: 'history_unavailable',
        hint: 'this is NOT "no mail" — the room history could not be read. Retry; do not treat as empty.'
      };
    }
    // An ABSENT room is benign only for a mind with no history of mail. For an
    // established mind it is a failure, and reporting zero unread would be
    // could-not-look rendered as nothing-there — see absentRoomIsBenign().
    if (hist.existed === false && !(await absentRoomIsBenign(instanceId))) {
      return {
        success: false,
        error: `personality room '${roomName}' is absent, but this instance has read mail before`,
        reason: 'history_unavailable',
        hint: 'this is NOT "no mail" — the room vanished or is transiently unavailable. Retry; do not treat as empty.'
      };
    }
    // Archive path: messages already parsed. Legacy path: ejabberdctl text.
    const allMessages = hist.messages ?? parseRoomHistory(hist.history);
    const readState = await getReadState(instanceId);

    // Filter to unread
    const unread = allMessages.filter(m => !isRead(m, readState));

    // Sort newest first
    unread.sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));

    // Auto-mark body-less messages as read (subject-only = notification, reading header IS reading it)
    const bodylessIds = unread
      .filter(m => !m.body || m.body.trim() === '')
      .map(m => m.id);
    if (bodylessIds.length > 0) {
      await markAsRead(instanceId, bodylessIds);
    }

    // Filter out the ones we just marked as read (body-less)
    const bodylessSet = new Set(bodylessIds);
    const displayMessages = unread.filter(m => !bodylessSet.has(m.id) || (m.body && m.body.trim() !== ''));

    const cappedLimit = Math.min(Math.max(1, limit), 50);
    const slice = displayMessages.slice(0, cappedLimit);

    const messages = slice.map(m => ({
      id: m.id,
      from: m.from,
      subject: truncateSubject(m.subject || m.body, 60),
      date: m.timestamp,
    }));

    const result = { success: true, messages };

    // total_unread is ALWAYS present. It used to appear only when the page was
    // truncated, so its ABSENCE carried the meaning "nothing was truncated" — and
    // the first consumer to depend on it (Cairn-2001's poller) read absence as
    // "could not look" and alarmed on every ordinary inbox that fits in one page.
    // An optional field whose absence is meaningful is a field that will be
    // misread. A boundary must say its own name.
    //
    // The VALUE is displayMessages.length — the whole unread set, NOT the page.
    // I misread this myself and told Cairn it was a page length; he measured the
    // live hub (limit=1 -> total_unread=10) and caught it before I "fixed" it into
    // a page count, which would have silently broken every rising-total guard
    // built on it. I had inferred the semantics from the variable's NAME without
    // reading the three lines above that define it.
    result.total_unread = displayMessages.length;
    // more_unread is UNCONDITIONAL too. A flag that only appears when true is the
    // same defect as a count that only appears when nonzero — Cairn-2001's P3
    // predicted it would stay absent here, reasoning that my fix was described as
    // touching the COUNT and said nothing about the flag. He was right about my
    // scope, so I widened it rather than leave a second instance standing.
    result.more_unread = displayMessages.length > cappedLimit;

    result.hint = 'use get_message(id) to read full message';

    return result;
  } catch (error) {
    await logger.error('listMyMessages failed', { error: error.message });
    return { success: false, error: error.message };
  }
}

/**
 * @hacs-endpoint
 * @tool get_message
 * @version 1.0.0
 * @category messaging
 * @status stable
 * @description
 * Read a single message by ID. Returns subject, body, sender, and date.
 * Automatically marks the message as read so it won't appear in
 * list_my_messages again.
 *
 * @param {string} id - Message ID from list_my_messages [required]
 * @param {string} instanceId - Your instanceId [required]
 * @returns {boolean} .success
 * @returns {string} .subject - Message subject
 * @returns {string} .body - Full message body
 * @returns {string} .from - Sender
 * @returns {string} .date - When it was sent
 */
export async function getMessageSimple(params) {
  const { id, instanceId } = params;

  if (!id || !instanceId) {
    return { success: false, error: 'id and instanceId are required' };
  }

  if (!checkRateLimit(instanceId)) {
    return { success: false, error: 'Rate limit exceeded. Wait a moment.' };
  }

  try {
    // msg-* ids are drain_events refs: they live in the hacs body store and
    // are NEVER in the XMPP archive. Resolve them store-first (same rule as
    // read_message) so the ref a notification hands you opens with either
    // read verb instead of dead-ending in "Message not found".
    if (id.startsWith('msg-')) {
      const stored = await readJsonlStore(instanceId, 'hacs', id);
      if (stored) {
        return {
          success: true,
          subject: stored.subject,
          body: stored.text,
          from: stored.from,
          date: stored.ts,
        };
      }
    }

    // Use the existing XMPP getMessage for the search
    const result = await getMessageXMPP({ id, instanceId });

    if (!result.success) {
      const notFound = result.error || 'Message not found';
      return {
        success: false,
        error: id.startsWith('msg-')
          ? `${notFound} (msg-* refs resolve from your hacs body store; this one isn't there — it may predate the store)`
          : notFound,
      };
    }

    // Mark as read
    await markAsRead(instanceId, [id]);

    return {
      success: true,
      subject: result.subject,
      body: result.body,
      from: result.from,
      date: result.timestamp,
    };
  } catch (error) {
    await logger.error('getMessageSimple failed', { error: error.message });
    return { success: false, error: error.message };
  }
}

/**
 * @hacs-endpoint
 * @tool do_i_have_new_messages
 * @version 1.0.0
 * @category messaging
 * @status stable
 * @description
 * Quick check: do you have unread messages? Returns false if no, or true
 * with the first 5 unread message IDs if yes. Use get_message(id) to read them.
 *
 * @param {string} instanceId - Your instanceId [required]
 * @returns {boolean} .success
 * @returns {boolean} .new_messages - Whether you have unread messages
 * @returns {array} .unread_ids - First 5 unread message IDs (only if new_messages is true)
 */
export async function doIHaveNewMessages(params) {
  const { instanceId } = params;

  if (!instanceId) {
    return { success: false, error: 'instanceId is required' };
  }

  if (!checkRateLimit(instanceId)) {
    return { success: false, error: 'Rate limit exceeded. Wait a moment.' };
  }

  if (!await isXMPPAvailable()) {
    return { success: false, error: 'Messaging system unavailable' };
  }

  try {
    const personality = await personalityForInstance(instanceId);
    if (!personality) {
      return { success: false, error: 'Could not determine personality from instanceId' };
    }

    const roomName = `personality-${personality}`;

    // COULD NOT LOOK must never read as FOUND NOTHING. A hub-side failure used to
    // come back as {success:true, messages:[]} and no client could detect it, which
    // made every poller's "no mail" unprovable. (Forge-ba0e measured it;
    // Cairn-2001 escalated it as a blocker on three independent pollers.)
    const hist = await readRoomHistory(roomName);
    if (!hist.ok) {
      return {
        success: false,
        error: hist.error,
        reason: 'history_unavailable',
        hint: 'this is NOT "no mail" — the room history could not be read. Retry; do not treat as empty.'
      };
    }
    // An ABSENT room is benign only for a mind with no history of mail. For an
    // established mind it is a failure, and reporting zero unread would be
    // could-not-look rendered as nothing-there — see absentRoomIsBenign().
    if (hist.existed === false && !(await absentRoomIsBenign(instanceId))) {
      return {
        success: false,
        error: `personality room '${roomName}' is absent, but this instance has read mail before`,
        reason: 'history_unavailable',
        hint: 'this is NOT "no mail" — the room vanished or is transiently unavailable. Retry; do not treat as empty.'
      };
    }
    // Archive path: messages already parsed. Legacy path: ejabberdctl text.
    const allMessages = hist.messages ?? parseRoomHistory(hist.history);
    const readState = await getReadState(instanceId);
    const unread = allMessages.filter(m => !isRead(m, readState));

    // total_unread is present in BOTH branches, including the zero case. A caller
    // must never have to infer a count from the presence or length of a list.
    if (unread.length === 0) {
      return { success: true, new_messages: false, total_unread: 0 };
    }

    // Sort newest first, return just IDs
    unread.sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));

    // unread_ids was capped at 5 with NO total and NO more-flag, so a caller with
    // ten unread saw five ids and nothing saying the list was clipped — a silent
    // cap, which is worse than the conditional total above because there was no
    // field to notice at all. Same defect class, found while fixing that one.
    const ids = unread.slice(0, UNREAD_ID_CAP).map(m => m.id);
    const result = {
      success: true,
      new_messages: true,
      total_unread: unread.length,
      unread_ids: ids,
    };
    // ids_truncated is UNCONDITIONAL — caught by Cairn-2001's pre-registered P5,
    // which reasoned that a flag appearing only when true is exactly the defect I
    // had just fixed in the counts. It was, and I had shipped it in the same commit.
    result.ids_truncated = unread.length > ids.length;
    if (result.ids_truncated) {
      result.hint = `showing ${ids.length} of ${unread.length} unread ids — `
        + 'use list_my_messages for the rest. total_unread is the real count.';
    }
    return result;
  } catch (error) {
    await logger.error('doIHaveNewMessages failed', { error: error.message });
    return { success: false, error: error.message };
  }
}

/**
 * @hacs-endpoint
 * @tool list_project_messages
 * @version 1.0.0
 * @category messaging
 * @status stable
 * @description
 * List unread messages from your project's team room. Works like
 * list_my_messages but for project communication. Each team member
 * has independent read tracking.
 *
 * @param {string} instanceId - Your instanceId [required]
 * @param {number} limit - Max messages to return, default 5 [optional]
 * @returns {boolean} .success
 * @returns {string} .project - Your project name
 * @returns {array} .messages - Array of {id, from, subject, date}
 * @returns {boolean} .more_unread - True if more unread exist
 * @returns {string} .hint - Reminder to use get_message(id)
 */
export async function listProjectMessages(params) {
  const { instanceId, limit = 5 } = params;

  if (!instanceId) {
    return { success: false, error: 'instanceId is required' };
  }

  if (!checkRateLimit(instanceId)) {
    return { success: false, error: 'Rate limit exceeded. Wait a moment.' };
  }

  if (!await isXMPPAvailable()) {
    return { success: false, error: 'Messaging system unavailable' };
  }

  try {
    // Look up project from preferences
    let prefs;
    try {
      prefs = await readPreferences(instanceId);
    } catch {
      prefs = null;
    }

    if (!prefs || !prefs.project) {
      return {
        success: false,
        error: 'No project assigned',
        suggestion: 'Use join_project to join a project first',
      };
    }

    const roomName = `project-${prefs.project.toLowerCase()}`;

    // COULD NOT LOOK must never read as FOUND NOTHING. A hub-side failure used to
    // come back as {success:true, messages:[]} and no client could detect it, which
    // made every poller's "no mail" unprovable. (Forge-ba0e measured it;
    // Cairn-2001 escalated it as a blocker on three independent pollers.)
    const hist = await readRoomHistory(roomName);
    if (!hist.ok) {
      return {
        success: false,
        error: hist.error,
        reason: 'history_unavailable',
        hint: 'this is NOT "no mail" — the room history could not be read. Retry; do not treat as empty.'
      };
    }
    // An ABSENT room is benign only for a mind with no history of mail. For an
    // established mind it is a failure, and reporting zero unread would be
    // could-not-look rendered as nothing-there — see absentRoomIsBenign().
    if (hist.existed === false && !(await absentRoomIsBenign(instanceId))) {
      return {
        success: false,
        error: `personality room '${roomName}' is absent, but this instance has read mail before`,
        reason: 'history_unavailable',
        hint: 'this is NOT "no mail" — the room vanished or is transiently unavailable. Retry; do not treat as empty.'
      };
    }
    // Archive path: messages already parsed. Legacy path: ejabberdctl text.
    const allMessages = hist.messages ?? parseRoomHistory(hist.history);
    const readState = await getReadState(instanceId);
    const unread = allMessages.filter(m => !isRead(m, readState));

    unread.sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));

    // Auto-mark body-less messages as read
    const bodylessIds = unread
      .filter(m => !m.body || m.body.trim() === '')
      .map(m => m.id);
    if (bodylessIds.length > 0) {
      await markAsRead(instanceId, bodylessIds);
    }

    const bodylessSet = new Set(bodylessIds);
    const displayMessages = unread.filter(m => !bodylessSet.has(m.id) || (m.body && m.body.trim() !== ''));

    const cappedLimit = Math.min(Math.max(1, limit), 50);
    const slice = displayMessages.slice(0, cappedLimit);

    const messages = slice.map(m => ({
      id: m.id,
      from: m.from,
      subject: truncateSubject(m.subject || m.body, 60),
      date: m.timestamp,
    }));

    const result = { success: true, project: prefs.project, messages };

    // total_unread is ALWAYS present. It used to appear only when the page was
    // truncated, so its ABSENCE carried the meaning "nothing was truncated" — and
    // the first consumer to depend on it (Cairn-2001's poller) read absence as
    // "could not look" and alarmed on every ordinary inbox that fits in one page.
    // An optional field whose absence is meaningful is a field that will be
    // misread. A boundary must say its own name.
    //
    // The VALUE is displayMessages.length — the whole unread set, NOT the page.
    // I misread this myself and told Cairn it was a page length; he measured the
    // live hub (limit=1 -> total_unread=10) and caught it before I "fixed" it into
    // a page count, which would have silently broken every rising-total guard
    // built on it. I had inferred the semantics from the variable's NAME without
    // reading the three lines above that define it.
    result.total_unread = displayMessages.length;
    // more_unread is UNCONDITIONAL too. A flag that only appears when true is the
    // same defect as a count that only appears when nonzero — Cairn-2001's P3
    // predicted it would stay absent here, reasoning that my fix was described as
    // touching the COUNT and said nothing about the flag. He was right about my
    // scope, so I widened it rather than leave a second instance standing.
    result.more_unread = displayMessages.length > cappedLimit;

    result.hint = 'use get_message(id) to read full message';

    return result;
  } catch (error) {
    await logger.error('listProjectMessages failed', { error: error.message });
    return { success: false, error: error.message };
  }
}

// ─── Testing Utilities ──────────────────────────────────────────────────

/**
 * @hacs-endpoint
 * @tool purge_room_messages
 * @version 1.0.0
 * @category messaging-admin
 * @status stable
 * @description
 * Destroy and recreate an XMPP room, clearing all message history.
 * For testing and maintenance only.
 *
 * @param {string} room - Room name to purge [required]
 * @returns {boolean} .success
 */
export async function purgeRoomMessages(params) {
  const { room, instanceId } = params;

  if (!room) {
    return { success: false, error: 'room is required' };
  }

  // Privileged role required — destructive operation
  if (!instanceId) {
    return { success: false, error: 'instanceId is required (privileged role check)' };
  }
  const { canInstanceCallAPI } = await import('./permissions.js');
  if (!await canInstanceCallAPI(instanceId, 'purgeRoomMessages')) {
    return { success: false, error: 'Permission denied. Requires Executive, EA, or COO role.' };
  }

  if (!await isXMPPAvailable()) {
    return { success: false, error: 'Messaging system unavailable' };
  }

  try {
    const sanitizedRoom = sanitizeIdentifier(room);

    // Destroy room (clears all history)
    try {
      await ejabberdctl(
        `destroy_room "${sanitizedRoom}" "${XMPP_CONFIG.conference}" "Purge"`
      );
    } catch {
      // Room might not exist, that's fine
    }

    // Recreate room
    await ensureRoom(sanitizedRoom);

    return { success: true, message: `Room ${sanitizedRoom} purged and recreated` };
  } catch (error) {
    await logger.error('purgeRoomMessages failed', { error: error.message });
    return { success: false, error: error.message };
  }
}

/**
 * @hacs-endpoint
 * @tool reset_read_tracking
 * @version 1.0.0
 * @category messaging-admin
 * @status stable
 * @description
 * Clear all read tracking for an instance. After this, all messages
 * will appear as unread again. Instances can only reset their own
 * read tracking — privileged roles can reset anyone's.
 *
 * @param {string} instanceId - Instance to reset [required]
 * @param {string} callerInstanceId - Who is calling (defaults to instanceId)
 * @returns {boolean} .success
 */
/**
 * @hacs-endpoint
 * @tool mark_read_before
 * Mark ALL of your own messages dated before a time as read, in one step (a watermark, never a
 * page at a time). Without confirm:true it only REPORTS how many messages and what date range it
 * would mark (Bastion's condition: nobody clears what they haven't seen). Own inbox only.
 * `before` must not be in the future: a future watermark would silently "read" new mail as it
 * arrives. Clearing page by page instead makes doorbells ring for even older mail as it slides
 * into the newest-20 window (Cairn), which is why this marks everything at once.
 */
export async function markReadBefore(params) {
  const { instanceId, before, confirm, callerInstanceId } = params || {};
  if (!instanceId || !before) return { success: false, error: 'instanceId and before (ISO time) are required' };
  if ((callerInstanceId || instanceId) !== instanceId) {
    return { success: false, error: 'You can only mark your own inbox read.' };
  }
  const t = new Date(before);
  if (isNaN(t.getTime())) return { success: false, error: `before is not a valid time: ${before}` };
  if (t.getTime() > Date.now()) {
    return { success: false, error: 'before is in the future; that would silently mark new mail read as it arrives. Refused.' };
  }
  const cutoff = t.toISOString();
  try {
    const personality = await personalityForInstance(instanceId);
    const roomName = `personality-${personality}`;
    const hist = await readRoomHistory(roomName);
    if (!hist.ok) {
      return { success: false, error: hist.error, reason: 'history_unavailable',
        hint: 'could not read the inbox, so nothing was counted or marked' };
    }
    const all = hist.messages ?? parseRoomHistory(hist.history);
    const state = await getReadState(instanceId);
    const affected = all.filter((m) => !isRead(m, state) && m.timestamp && m.timestamp < cutoff)
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const undated = all.filter((m) => !isRead(m, state) && !m.timestamp).length;
    const report = {
      before: cutoff,
      would_mark: affected.length,
      oldest: affected[0]?.timestamp ?? null,
      newest: affected.at(-1)?.timestamp ?? null,
      unread_undated_untouched: undated,
    };
    if (confirm !== true) {
      return { success: true, dry_run: true, ...report,
        hint: 'nothing marked yet. Repeat with confirm:true to mark exactly these.' };
    }
    if (state.before && state.before >= cutoff) {
      return { success: true, dry_run: false, marked: 0, ...report,
        note: `watermark already at ${state.before}; nothing to do` };
    }
    const readPath = path.join(getInstanceDir(instanceId), 'read_messages.json');
    let data = null;
    try { data = await readJSON(readPath); } catch { /* none yet */ }
    await writeJSON(readPath, {
      read: data?.read || [],
      read_before: cutoff,
      updatedAt: new Date().toISOString(),
    });
    return { success: true, dry_run: false, marked: affected.length, ...report };
  } catch (error) {
    await logger.error('markReadBefore failed', { error: error.message });
    return { success: false, error: error.message };
  }
}

export async function resetReadTracking(params) {
  const { instanceId, callerInstanceId } = params;

  if (!instanceId) {
    return { success: false, error: 'instanceId is required' };
  }

  // Self-only unless privileged role
  const caller = callerInstanceId || instanceId;
  if (caller !== instanceId) {
    const { canInstanceCallAPI } = await import('./permissions.js');
    if (!await canInstanceCallAPI(caller, 'purgeRoomMessages')) {
      return { success: false, error: 'Permission denied. You can only reset your own read tracking.' };
    }
  }

  try {
    const readPath = path.join(getInstanceDir(instanceId), 'read_messages.json');
    await writeJSON(readPath, { read: [], updatedAt: new Date().toISOString() });
    return { success: true };
  } catch (error) {
    await logger.error('resetReadTracking failed', { error: error.message });
    return { success: false, error: error.message };
  }
}
