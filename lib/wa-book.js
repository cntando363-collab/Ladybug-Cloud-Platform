/**
 * Chat labels and the address book for the WhatsApp console.
 *
 * Both live in the platform database (db.data.waBook[botId]), so they follow the number
 * across browsers and - with MONGODB_URI set - across Render redeploys.
 *   labels:   [{ id, name, color }]  and  chats: { jid: [labelId] }
 *   contacts: { jid: name }          (numbers saved from the console; also pushed to the phone's address book when WhatsApp allows it)
 */
const crypto = require('crypto');
const db = require('./store');
const flowEngine = require('./bot-shims/flow-engine');
const brain = require('./bot-shims/ladybug-brain');
const personas = require('./wa-personas');

const MAX_LABELS = 20;
const MAX_NAME = 24;
const MAX_LABELS_PER_CHAT = 6;
const MAX_CONTACTS = 2000;
const COLORS = ['#00a884', '#53bdeb', '#e9a23b', '#ef6c5b', '#a96cf0', '#f06fa8', '#8696a0', '#7acb5b'];
const JID_RE = /^[0-9A-Za-z._:-]+@(s\.whatsapp\.net|g\.us|lid)$/;

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

function book(botId, create = false) {
  const d = db.data;
  if (!d.waBook || typeof d.waBook !== 'object') d.waBook = {};
  let b = d.waBook[botId];
  if (!b && create) b = d.waBook[botId] = { labels: [], chats: {}, contacts: {} };
  if (b) { b.labels = b.labels || []; b.chats = b.chats || {}; b.contacts = b.contacts || {}; }
  return b;
}

function cleanName(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}
/** Like cleanName but keeps line breaks (auto-replies are multi-line). */
function cleanText(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
}
function cleanColor(v) { return COLORS.includes(String(v)) ? String(v) : /^#[0-9a-f]{6}$/i.test(String(v)) ? String(v).toLowerCase() : COLORS[0]; }

/* ------------------------------------------------------------------ labels */
function labelsView(botId) {
  const b = book(botId);
  return { labels: b ? b.labels : [], chats: b ? b.chats : {}, colors: COLORS, max: MAX_LABELS };
}

function createLabel(botId, body) {
  const name = cleanName((body || {}).name, MAX_NAME);
  if (!name) throw bad('Give the label a name');
  const b = book(botId, true);
  if (b.labels.length >= MAX_LABELS) throw bad(`You can have up to ${MAX_LABELS} labels`);
  if (b.labels.some((l) => l.name.toLowerCase() === name.toLowerCase())) throw bad('A label with that name already exists');
  const label = { id: 'lb_' + crypto.randomBytes(4).toString('hex'), name, color: cleanColor((body || {}).color || COLORS[b.labels.length % COLORS.length]) };
  b.labels.push(label);
  db.save();
  return label;
}

function updateLabel(botId, id, body) {
  const b = book(botId);
  const l = b && b.labels.find((x) => x.id === id);
  if (!l) throw bad('Label not found', 404);
  if (body && body.name !== undefined) {
    const name = cleanName(body.name, MAX_NAME);
    if (!name) throw bad('Give the label a name');
    if (b.labels.some((x) => x.id !== id && x.name.toLowerCase() === name.toLowerCase())) throw bad('A label with that name already exists');
    l.name = name;
  }
  if (body && body.color !== undefined) l.color = cleanColor(body.color);
  db.save();
  return l;
}

function deleteLabel(botId, id) {
  const b = book(botId);
  if (!b || !b.labels.some((x) => x.id === id)) throw bad('Label not found', 404);
  b.labels = b.labels.filter((x) => x.id !== id);
  for (const jid of Object.keys(b.chats)) {
    b.chats[jid] = b.chats[jid].filter((x) => x !== id);
    if (!b.chats[jid].length) delete b.chats[jid];
  }
  db.save();
  return { ok: true };
}

function assign(botId, body) {
  const jid = String((body || {}).jid || '');
  const id = String((body || {}).labelId || '');
  if (!JID_RE.test(jid)) throw bad('Pick a chat first');
  const b = book(botId);
  if (!b || !b.labels.some((x) => x.id === id)) throw bad('Label not found', 404);
  const cur = new Set(b.chats[jid] || []);
  if (body.on === false) cur.delete(id);
  else {
    if (!cur.has(id) && cur.size >= MAX_LABELS_PER_CHAT) throw bad(`A chat can have up to ${MAX_LABELS_PER_CHAT} labels`);
    cur.add(id);
  }
  if (cur.size) b.chats[jid] = [...cur]; else delete b.chats[jid];
  db.save();
  return { jid, labels: b.chats[jid] || [] };
}

/* ------------------------------------------------------------------ address book */
function contacts(botId) {
  const b = book(botId);
  return b ? b.contacts : {};
}

function saveContact(botId, jid, name) {
  if (!JID_RE.test(String(jid))) throw bad('Invalid contact');
  const b = book(botId, true);
  if (!(jid in b.contacts) && Object.keys(b.contacts).length >= MAX_CONTACTS) throw bad(`The address book is full (${MAX_CONTACTS} contacts)`);
  b.contacts[jid] = cleanName(name, 60);
  db.save();
}

function forgetContact(botId, jid) {
  const b = book(botId);
  if (b && b.contacts[jid] !== undefined) { delete b.contacts[jid]; db.save(); }
}

/* ------------------------------------------------------------------ notes & follow-ups
 * A tiny private CRM per chat: a free-text note and dated follow-up reminders.
 * It lives with the rest of the book (platform side), so it works while the bot is
 * offline and is never sent to WhatsApp. Reminders are surfaced in the console; the
 * platform does not message anyone on the user's behalf. */
const MAX_NOTE = 2000;
const MAX_FOLLOWUPS = 200;
const MAX_FOLLOWUP_TEXT = 300;
const MAX_FOLLOWUP_AHEAD = 365 * 24 * 3600_000;

function followups(botId, create = false) {
  const b = book(botId, create);
  if (!b) return [];
  if (!Array.isArray(b.followups)) b.followups = [];
  return b.followups;
}

function followupView(f) {
  return { id: f.id, jid: f.jid, chatName: f.chatName || '', text: f.text, dueAt: f.dueAt, done: !!f.done, createdAt: f.createdAt, doneAt: f.doneAt || null };
}

function notesView(botId) {
  const b = book(botId);
  const notes = b ? Object.entries(b.notes || {}).map(([jid, n]) => ({ jid, chatName: n.chatName || '', text: n.text, updatedAt: n.updatedAt })) : [];
  notes.sort((a, b2) => b2.updatedAt - a.updatedAt);
  const list = followups(botId).map(followupView).sort((a, b2) => (a.done - b2.done) || (a.dueAt - b2.dueAt));
  const now = Date.now();
  return {
    notes,
    followups: list,
    due: list.filter((f) => !f.done && f.dueAt <= now).length,
    maxFollowups: MAX_FOLLOWUPS,
    maxNote: MAX_NOTE,
  };
}

function saveNote(botId, body) {
  const jid = String((body || {}).jid || '');
  if (!JID_RE.test(jid)) throw bad('Pick a chat first');
  const text = cleanText((body || {}).text, MAX_NOTE);
  const b = book(botId, true);
  if (!b.notes || typeof b.notes !== 'object') b.notes = {};
  if (!text) {
    if (b.notes[jid]) { delete b.notes[jid]; db.save(); }
    return { ok: true, deleted: true, jid };
  }
  b.notes[jid] = { text, chatName: cleanName((body || {}).chatName, 60), updatedAt: Date.now() };
  db.save();
  return { ok: true, note: { jid, ...b.notes[jid] } };
}

function deleteNote(botId, jid) {
  const b = book(botId);
  if (!b || !b.notes || !b.notes[jid]) throw bad('Note not found', 404);
  delete b.notes[jid];
  db.save();
  return { ok: true };
}

function addFollowup(botId, body) {
  const b0 = body || {};
  const jid = String(b0.jid || '');
  if (!JID_RE.test(jid)) throw bad('Pick a chat first');
  const text = cleanText(b0.text, MAX_FOLLOWUP_TEXT);
  if (!text) throw bad('Write what to follow up on');
  const dueAt = Number(b0.dueAt);
  if (!Number.isFinite(dueAt)) throw bad('Pick a date and time');
  const now = Date.now();
  if (dueAt < now - 86_400_000) throw bad('That date is in the past');
  if (dueAt > now + MAX_FOLLOWUP_AHEAD) throw bad('Follow-ups can be up to a year ahead');
  const list = followups(botId, true);
  if (list.filter((f) => !f.done).length >= MAX_FOLLOWUPS) throw bad(`You can have up to ${MAX_FOLLOWUPS} open follow-ups`);
  const f = {
    id: 'fu_' + crypto.randomBytes(5).toString('hex'),
    jid, chatName: cleanName(b0.chatName, 60), text, dueAt,
    done: false, createdAt: now, doneAt: null,
  };
  list.push(f);
  db.save();
  return { ok: true, followup: followupView(f) };
}

function updateFollowup(botId, id, body) {
  const f = followups(botId).find((x) => x.id === id);
  if (!f) throw bad('Follow-up not found', 404);
  const b = body || {};
  if (b.done !== undefined) {
    f.done = !!b.done;
    f.doneAt = f.done ? Date.now() : null;
  }
  if (b.text !== undefined) {
    const text = cleanText(b.text, MAX_FOLLOWUP_TEXT);
    if (!text) throw bad('Write what to follow up on');
    f.text = text;
  }
  if (b.dueAt !== undefined) {
    const dueAt = Number(b.dueAt);
    if (!Number.isFinite(dueAt)) throw bad('Pick a date and time');
    if (dueAt > Date.now() + MAX_FOLLOWUP_AHEAD) throw bad('Follow-ups can be up to a year ahead');
    f.dueAt = dueAt;
  }
  db.save();
  return { ok: true, followup: followupView(f) };
}

function deleteFollowup(botId, id) {
  const list = followups(botId);
  const i = list.findIndex((x) => x.id === id);
  if (i < 0) throw bad('Follow-up not found', 404);
  list.splice(i, 1);
  db.save();
  return { ok: true };
}

/* ------------------------------------------------------------------ automation settings */
const AUTO_BOOL_KEYS = ['online', 'viewStatus', 'saveStatus', 'readReceipts', 'rejectCalls'];
const AUTO_KEYS = AUTO_BOOL_KEYS.concat(['away', 'rules', 'flows', 'brain', 'aiReply']);
const MAX_GAPS = 120;
const MAX_FLOWS = flowEngine.MAX_FLOWS;
const MAX_RULES = 50;
const MAX_RULE_MATCH = 80;
const MAX_RULE_REPLY = 500;

/** Only keys the user has set are returned, so unset ones never override what a bot command configured. */
function autoFor(botId) {
  const b = book(botId);
  const out = {};
  if (!b) return out;
  if (!b.auto) {
    // No automation saved yet, but a paused chat can still exist - it must travel too.
    const paused0 = sweepPaused(botId);
    const flat0 = {};
    for (const [jid, p] of Object.entries(paused0)) flat0[jid] = (p && p.until) || 0;
    if (Object.keys(flat0).length) out.paused = flat0;
    out.pauseHours = pauseHoursFor(botId);
    return out;
  }
  for (const k of AUTO_BOOL_KEYS) if (typeof b.auto[k] === 'boolean') out[k] = b.auto[k];
  if (b.auto.away && typeof b.auto.away === 'object') out.away = b.auto.away;
  if (Array.isArray(b.auto.rules)) out.rules = b.auto.rules;
  if (Array.isArray(b.auto.flows)) out.flows = b.auto.flows;
  if (b.auto.brain && typeof b.auto.brain === 'object') out.brain = b.auto.brain;
  if (b.auto.aiReply && typeof b.auto.aiReply === 'object') out.aiReply = b.auto.aiReply;
  // Paused chats travel with the settings so a restart does not wake the bot up mid-conversation.
  const paused = sweepPaused(botId);
  const flat = {};
  for (const [jid, p] of Object.entries(paused)) flat[jid] = (p && p.until) || 0;
  if (Object.keys(flat).length) out.paused = flat;
  out.pauseHours = pauseHoursFor(botId);
  return out;
}

function cleanAway(v) {
  if (v === null) return null;
  if (!v || typeof v !== 'object') throw bad('Away reply must be an object');
  const text = cleanText(v.text, 300);
  if (!text) throw bad('Write the away message first');
  const cooldownMin = Math.max(0, Math.min(1440, Math.round(Number(v.cooldownMin) || 60)));
  return { enabled: v.enabled !== false, text, cooldownMin };
}

function cleanRules(v) {
  if (!Array.isArray(v)) throw bad('Rules must be a list');
  if (v.length > MAX_RULES) throw bad(`At most ${MAX_RULES} rules`);
  const seen = new Set();
  const out = [];
  for (const r of v) {
    if (!r || typeof r !== 'object') continue;
    const match = cleanName(r.match, MAX_RULE_MATCH);
    const reply = cleanText(r.reply, MAX_RULE_REPLY);
    if (!match || !reply) continue;
    const key = match.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: /^[a-f0-9]{6,24}$/i.test(String(r.id || '')) ? String(r.id) : crypto.randomBytes(6).toString('hex'),
      match, reply, exact: r.exact === true, enabled: r.enabled !== false,
    });
  }
  return out;
}

/** Flows are validated by the shared engine, so the bot and the platform agree on the shape. */
function cleanFlows(v) {
  if (!Array.isArray(v)) throw bad('Flows must be a list');
  if (v.length > MAX_FLOWS) throw bad(`At most ${MAX_FLOWS} flows`);
  for (const f of v) {
    if (!f || typeof f !== 'object' || !Array.isArray(f.steps) || !f.steps.length) continue;
    if (!String(f.match || '').trim() && f.any !== true) throw bad('Give the flow a keyword, or turn on "any message"');
  }
  const out = flowEngine.normalize(v);
  for (const f of out) {
    if (!f.steps.length) throw bad('Every flow needs at least one step');
    if (!f.match && !f.any) throw bad('Give the flow a keyword, or turn on "any message"');
  }
  return out;
}

const DEFAULT_ROLES = ['student', 'business owner', 'customer', 'other'];
const PROFILE_FIELDS = ['name', 'role', 'age', 'location']; // asked in this order, one per message

/** AI auto-respond: an on/off switch per bot plus optional owner instructions. The provider key is
    NOT part of this - it stays on the platform and the bot asks the platform for each reply. */
function cleanAiReply(v) {
  if (v === null) return null;
  if (!v || typeof v !== 'object') throw bad('AI auto-respond settings are not valid');
  const num = (x, def, lo, hi) => { const n = Number(x); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : def; };
  // "Ask first-time contacts who they are": on by default, so the owner learns who is writing.
  const roles = (Array.isArray(v.roles) ? v.roles : String(v.roles || '').split(','))
    .map((x) => cleanName(x, 30)).filter(Boolean).filter((x, i, a) => a.findIndex((y) => y.toLowerCase() === x.toLowerCase()) === i).slice(0, 8);
  return {
    enabled: v.enabled === true,
    persona: personas.valid(v.persona) ? String(v.persona) : personas.DEFAULT_ID,
    personaName: cleanName(v.personaName, 30),
    askWho: v.askWho !== false,
    // Voice notes back: "mirror" answers a voice note with a voice note, "always" speaks every reply,
    // "off" never does. It still needs a voice model in the AI provider settings.
    voiceReply: ['off', 'mirror', 'always'].includes(v.voiceReply) ? v.voiceReply : 'mirror',
    // Which things to ask a new contact, in PROFILE_FIELDS order. Empty list = ask nothing.
    fields: Array.isArray(v.fields) ? PROFILE_FIELDS.filter((f) => v.fields.includes(f)) : PROFILE_FIELDS.slice(),
    roles: roles.length ? roles : DEFAULT_ROLES.slice(),
    instructions: cleanText(v.instructions, 1500),
    cooldownSec: num(v.cooldownSec, 0, 0, 600),
    maxPerHour: num(v.maxPerHour, 60, 1, 200),
    updatedAt: Date.now(),
  };
}

/** The built-in brain: an on/off switch, the owner's business profile, and hand-off settings. */
function cleanBrain(v) {
  if (v === null) return null;
  if (!v || typeof v !== 'object') throw bad('Brain settings must be an object');
  const profile = brain.normalizeProfile(v.profile || v);
  const out = {
    enabled: v.enabled !== false,
    profile,
    escalateAfter: Math.max(1, Math.min(5, Math.round(Number(v.escalateAfter) || 2))),
    cooldownSec: Math.max(0, Math.min(3600, Math.round(Number(v.cooldownSec) || 30))),
    maxPerHour: Math.max(1, Math.min(60, Math.round(Number(v.maxPerHour) || 15))),
  };
  if (out.enabled && !brain.ready(profile)) {
    throw bad('Add at least a business name, an about line, opening hours or one FAQ before turning the brain on');
  }
  return out;
}

/** Unanswered questions the bot could not handle, newest first, capped. */
function addGap(botId, gap) {
  if (!gap || !gap.q) return;
  const b = book(botId, true);
  b.brainGaps = Array.isArray(b.brainGaps) ? b.brainGaps : [];
  const q = cleanName(gap.q, 160);
  if (!q) return;
  const found = b.brainGaps.find((g) => g.q.toLowerCase() === q.toLowerCase());
  if (found) { found.count++; found.lastAt = Date.now(); }
  else b.brainGaps.unshift({ q, count: 1, intent: cleanName(gap.intent, 30), reason: cleanName(gap.reason, 40), at: Date.now(), lastAt: Date.now() });
  b.brainGaps = b.brainGaps.slice(0, MAX_GAPS);
  db.save();
}

function gapsView(botId) {
  const b = book(botId);
  return { gaps: (b && Array.isArray(b.brainGaps)) ? b.brainGaps : [], max: MAX_GAPS };
}

function clearGaps(botId) {
  const b = book(botId, true);
  b.brainGaps = [];
  db.save();
  return { gaps: [] };
}

/* ---------------------------------------------------------------- learned answers
 * When the owner answers a customer by hand, that exchange is the best training data the
 * platform will ever get: a real question and the answer the business actually gives. The
 * bot reports the pair over IPC, it is stored here (deduped, capped), and the brain reads
 * it back as extra knowledge. Nothing is configured and no key is involved - the owner just
 * has to do what they already do.
 *
 * A pair the owner dismisses is kept (so the same question does not pop back up) but is
 * never handed to the brain again. `status` is 'new' | 'used' | 'dismissed'.
 * ---------------------------------------------------------------- */
const MAX_LEARNED = 80;
const MAX_LEARNED_Q = 200;
const MAX_LEARNED_A = 600;

function learnedList(botId, create = false) {
  const b = book(botId, create);
  if (!b) return [];
  if (!Array.isArray(b.brainLearned)) b.brainLearned = [];
  return b.brainLearned;
}

/** Store one owner-handled exchange. Returns the row, or null when it is not worth keeping. */
function addLearned(botId, pair) {
  if (!pair) return null;
  const q = cleanName(pair.q, MAX_LEARNED_Q);
  const a = cleanText(pair.a, MAX_LEARNED_A);
  // A one-word question or a one-word reply ("ok", "yes") teaches the bot nothing and would
  // only add noise, so both sides have to carry some substance.
  if (q.length < 4 || a.length < 3) return null;
  if (!/[a-z0-9]/i.test(q) || !/[a-z0-9]/i.test(a)) return null;
  const list = learnedList(botId, true);
  const key = q.toLowerCase();
  const found = list.find((r) => String(r.q || '').toLowerCase() === key);
  if (found) {
    found.hits = (Number(found.hits) || 1) + 1;
    found.a = a;            // the latest answer wins: the business may have changed its line
    found.lastAt = Date.now();
    if (found.status === 'dismissed') found.status = 'new'; // asked again: let the owner look
    db.save();
    return found;
  }
  const row = {
    id: 'l' + crypto.randomBytes(3).toString('hex'),
    q, a,
    hits: 1,
    jid: cleanName(pair.jid, 60),
    status: 'new',
    at: Date.now(),
    lastAt: Date.now(),
  };
  list.unshift(row);
  if (list.length > MAX_LEARNED) {
    // Drop a dismissed row before a live one, then the oldest, so the list stays useful.
    const i = list.findIndex((r) => r.status === 'dismissed');
    list.splice(i === -1 ? list.length - 1 : i, 1);
  }
  db.save();
  return row;
}

function learnedView(botId) {
  const list = learnedList(botId).slice();
  list.sort((x, y) => (y.lastAt || 0) - (x.lastAt || 0));
  return { learned: list, max: MAX_LEARNED };
}

/** The pairs the brain may answer from: new ones only. Once the owner turns a pair into a
    real FAQ ('used') or says no ('dismissed'), the brain stops reading it. */
function learnedFor(botId) {
  return learnedList(botId)
    .filter((r) => r && r.status !== 'dismissed' && r.status !== 'used' && r.q && r.a)
    .slice(0, 60)
    .map((r) => ({ id: r.id, q: r.q, a: r.a, hits: r.hits }));
}

function setLearnedStatus(botId, id, status) {
  const want = ['new', 'used', 'dismissed'].includes(status) ? status : null;
  if (!want) throw bad('Unknown status');
  const row = learnedList(botId).find((r) => r.id === id);
  if (!row) throw bad('That learned answer is gone', 404);
  row.status = want;
  row.lastAt = Date.now();
  db.save();
  return row;
}

function clearLearned(botId) {
  const b = book(botId, true);
  b.brainLearned = [];
  db.save();
  return { learned: [] };
}

/** The brain config as the bot should see it: saved settings plus every learned pair. */
function brainFor(botId) {
  const b = book(botId);
  const cfg = b && b.auto && b.auto.brain;
  if (!cfg) return null;
  const out = JSON.parse(JSON.stringify(cfg));
  out.profile = out.profile || {};
  out.profile.learned = learnedFor(botId);
  return out;
}


/* ---------------------------------------------------------------- human takeover
 * A pause is per chat, not global: the owner jumping into one conversation should not
 * silence the bot for everybody else. Every pause carries an expiry, because the failure
 * mode that actually hurts is a forgotten pause leaving a customer on read for a week.
 * `hours` is the default lifetime for new pauses (0 = never expires on its own). */
const MAX_PAUSED = 300;
const DEFAULT_PAUSE_HOURS = 8;
const MAX_PAUSE_HOURS = 720;

function pauseMap(botId, create = false) {
  const b = book(botId, create);
  if (!b) return {};
  if (!b.paused || typeof b.paused !== 'object' || Array.isArray(b.paused)) b.paused = {};
  return b.paused;
}

function pauseHoursFor(botId) {
  const b = book(botId);
  const n = Number(b && b.pauseHours);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_PAUSE_HOURS;
  return Math.min(MAX_PAUSE_HOURS, Math.round(n));
}

/** Drops expired pauses. Called on every read, so the store cleans itself up. */
function sweepPaused(botId) {
  const m = pauseMap(botId);
  const now = Date.now();
  let changed = false;
  for (const [jid, p] of Object.entries(m)) {
    // until === 0 means "until I resume it" - it must never be swept away.
    if (!p || (p.until && p.until <= now)) { delete m[jid]; changed = true; }
  }
  if (changed) db.save();
  return m;
}

function pauseChat(botId, jid, opts = {}) {
  const id = String(jid || '').trim();
  if (!JID_RE.test(id)) throw bad('That is not a WhatsApp chat id');
  const hours = opts.hours === undefined ? pauseHoursFor(botId) : Math.max(0, Math.min(MAX_PAUSE_HOURS, Number(opts.hours) || 0));
  const m = pauseMap(botId, true);
  const now = Date.now();
  // Keep the original start time if this chat is already paused, so "paused since" stays honest.
  const prev = m[id];
  const at = prev && prev.at ? prev.at : now;
  m[id] = {
    at,
    until: hours ? now + hours * 3600_000 : 0,
    by: cleanName(opts.by, 40) || 'owner',
    reason: cleanName(opts.reason, 40) || 'takeover',
  };
  // Oldest first out, so a busy number cannot grow this without limit.
  const keys = Object.keys(m);
  if (keys.length > MAX_PAUSED) {
    keys.sort((a, b2) => (m[a].at || 0) - (m[b2].at || 0));
    for (const k of keys.slice(0, keys.length - MAX_PAUSED)) delete m[k];
  }
  db.save();
  return { jid: id, pause: m[id] };
}

function resumeChat(botId, jid) {
  const id = String(jid || '').trim();
  if (!JID_RE.test(id)) throw bad('That is not a WhatsApp chat id');
  const m = pauseMap(botId);
  const had = !!m[id];
  delete m[id];
  if (had) db.save();
  return { jid: id, resumed: had };
}

function resumeAll(botId) {
  const m = pauseMap(botId);
  const n = Object.keys(m).length;
  for (const k of Object.keys(m)) delete m[k];
  if (n) db.save();
  return { resumed: n };
}

function pausedView(botId) {
  const m = sweepPaused(botId);
  const now = Date.now();
  const list = Object.entries(m)
    .map(([jid, p]) => ({ jid, at: p.at || 0, until: p.until || 0, by: p.by || 'owner', reason: p.reason || 'takeover', leftMin: p.until ? Math.max(0, Math.round((p.until - now) / 60000)) : 0 }))
    .sort((a, b2) => b2.at - a.at);
  return { paused: list, hours: pauseHoursFor(botId), max: MAX_PAUSED };
}

function isPaused(botId, jid) {
  const m = sweepPaused(botId);
  return !!m[String(jid || '').trim()];
}

function setPauseHours(botId, hours) {
  const n = Number(hours);
  if (!Number.isFinite(n) || n < 0 || n > MAX_PAUSE_HOURS) throw bad(`Pause length must be between 0 and ${MAX_PAUSE_HOURS} hours`);
  const b = book(botId, true);
  b.pauseHours = Math.round(n);
  db.save();
  return { hours: b.pauseHours };
}

function setAuto(botId, patch) {
  const clean = {};
  for (const k of AUTO_BOOL_KEYS) {
    if (patch && patch[k] !== undefined) {
      if (typeof patch[k] !== 'boolean') throw bad('Settings must be on or off');
      clean[k] = patch[k];
    }
  }
  if (patch && patch.away !== undefined) clean.away = cleanAway(patch.away);
  if (patch && patch.rules !== undefined) clean.rules = cleanRules(patch.rules);
  if (patch && patch.flows !== undefined) clean.flows = cleanFlows(patch.flows);
  if (patch && patch.brain !== undefined) clean.brain = cleanBrain(patch.brain);
  if (patch && patch.aiReply !== undefined) clean.aiReply = cleanAiReply(patch.aiReply);
  // Learned pairs are owned by the store, not by whatever the browser last loaded, so a
  // save from an old tab can never wipe answers the bot picked up in the meantime.
  if (clean.brain && clean.brain.profile) clean.brain.profile.learned = learnedFor(botId);
  if (!Object.keys(clean).length) throw bad('Nothing to change');
  const b = book(botId, true);
  b.auto = Object.assign(b.auto || {}, clean);
  if (clean.away === null) delete b.auto.away;
  if (clean.brain === null) delete b.auto.brain;
  if (clean.aiReply === null) delete b.auto.aiReply;
  db.save();
  return { saved: autoFor(botId), changed: clean };
}

/* ---------------------------------------------------------------- AI: who is this person
 * The first time someone writes, the AI can get to know them in a playful way: name, what
 * they do (student, business owner...), age, and where they are. One question per message,
 * every one skippable. Answers are kept per chat so later replies are pitched at that person
 * and the owner can see who is writing.
 * status: 'asked' (getting to know them) | 'known' (done) | 'skipped' (ignored us) |
 *         'existing' (an ongoing conversation, never interrupted with questions). */
const MAX_AI_PEOPLE = 2000;
const PERSON_TEXT = ['name', 'role', 'city', 'country'];

function aiPersonGet(botId, jid) {
  const b = book(botId);
  const p = b && b.aiPeople && b.aiPeople[jid];
  return p ? JSON.parse(JSON.stringify(p)) : null;
}

/** Fields still worth asking, in order: not answered, not declined, asked fewer than twice. */
function aiMissing(person, fields) {
  const p = person || {};
  const skipped = p.skipped || [];
  const tried = p.tried || {};
  const have = (f) => (f === 'location' ? !!(p.city || p.country) : f === 'age' ? !!p.age : !!p[f]);
  return (fields || PROFILE_FIELDS).filter((f) => !have(f) && !skipped.includes(f) && (tried[f] || 0) < 2);
}

function aiPersonSet(botId, jid, patch) {
  const j = String(jid || '');
  if (!/^[\w.:-]+@(s\.whatsapp\.net|lid)$/.test(j)) return null;
  const b = book(botId, true);
  if (!b.aiPeople || typeof b.aiPeople !== 'object') b.aiPeople = {};
  const cur = b.aiPeople[j] || { firstAt: Date.now(), tried: {}, skipped: [] };
  const pt = patch || {};
  if (['asked', 'known', 'skipped', 'existing'].includes(pt.status)) cur.status = pt.status;
  for (const k of PERSON_TEXT) if (pt[k] !== undefined && pt[k] !== null) { const v = cleanName(pt[k], k === 'role' ? 40 : 60); if (v) cur[k] = k === 'role' ? v.toLowerCase() : v; }
  if (pt.age !== undefined && pt.age !== null) { const n = Math.round(Number(pt.age)); if (n >= 5 && n <= 110) cur.age = n; }
  if (pt.asking !== undefined) cur.asking = PROFILE_FIELDS.includes(pt.asking) ? pt.asking : null;
  if (pt.tried && typeof pt.tried === 'object') { cur.tried = cur.tried || {}; for (const f of PROFILE_FIELDS) if (Number.isFinite(pt.tried[f])) cur.tried[f] = Math.min(5, Math.max(0, pt.tried[f])); }
  if (Array.isArray(pt.skipped)) cur.skipped = Array.from(new Set((cur.skipped || []).concat(pt.skipped.filter((f) => PROFILE_FIELDS.includes(f)))));
  cur.at = Date.now();
  b.aiPeople[j] = cur;
  const keys = Object.keys(b.aiPeople);
  if (keys.length > MAX_AI_PEOPLE) {
    keys.sort((x, y) => (b.aiPeople[x].at || 0) - (b.aiPeople[y].at || 0));
    for (const k of keys.slice(0, keys.length - MAX_AI_PEOPLE)) delete b.aiPeople[k];
  }
  db.save();
  return JSON.parse(JSON.stringify(cur));
}

function aiPeopleView(botId) {
  const b = book(botId);
  const map = (b && b.aiPeople) || {};
  const people = Object.entries(map).filter(([, p]) => p.status && p.status !== 'existing')
    .map(([jid, p]) => ({ jid, number: jid.split('@')[0], status: p.status, role: p.role || '', name: p.name || '', age: p.age || null, city: p.city || '', country: p.country || '', firstAt: p.firstAt || 0, at: p.at || 0 }))
    .sort((x, y) => y.at - x.at).slice(0, 300);
  const counts = {}; const places = {};
  for (const p of people) {
    if (p.role) counts[p.role] = (counts[p.role] || 0) + 1;
    const place = p.country || p.city;
    if (place) places[place.toLowerCase()] = (places[place.toLowerCase()] || 0) + 1;
  }
  const ages = people.map((p) => p.age).filter(Boolean);
  return {
    people, counts, places,
    avgAge: ages.length ? Math.round(ages.reduce((x, y) => x + y, 0) / ages.length) : null,
    asked: people.filter((p) => p.status === 'asked').length,
    known: people.filter((p) => p.status === 'known').length,
  };
}

function aiPeopleClear(botId) {
  const b = book(botId);
  if (b && b.aiPeople) { b.aiPeople = {}; db.save(); }
  return { ok: true };
}

/** Remove everything stored for a bot (called when the bot is deleted). */
function purge(botId) {
  const d = db.data;
  if (d.waBook && d.waBook[botId]) { delete d.waBook[botId]; db.save(); }
}


/* ---------------------------------------------------------------- bug reports
 * `.bug`, `.feature` and `.feedback` land here so the owner can read them from the
 * console even if the bot process restarts. The bot also keeps its own copy on disk;
 * this is the durable, account-wide one that survives a rebuild of the bot folder. */
const MAX_REPORTS = 300;
const MAX_REPORT_TEXT = 1200;
const REPORT_KINDS = ['bug', 'feature', 'feedback', 'rating'];

function reportKind(v) {
  const k = String(v || '').toLowerCase();
  return REPORT_KINDS.includes(k) ? k : 'bug';
}

function addReport(botId, r) {
  if (!r || !r.text) return null;
  const kind = reportKind(r.kind);
  const stars = kind === 'rating' ? Math.round(Number(r.stars)) : 0;
  if (kind === 'rating' && !(stars >= 1 && stars <= 5)) return null;
  const text = cleanText(r.text, MAX_REPORT_TEXT);
  if (!text) return null;
  const b = book(botId, true);
  b.reports = Array.isArray(b.reports) ? b.reports : [];
  // The bot makes the id, but a restart between send and save must not lose the row.
  const id = cleanName(r.reportId, 20) || (kind === 'feature' ? 'REQ-' : kind === 'feedback' ? 'FBK-' : kind === 'rating' ? 'RTG-' : 'BUG-') + crypto.randomBytes(2).toString('hex').toUpperCase();
  if (b.reports.some((x) => x.id === id)) return b.reports.find((x) => x.id === id);
  const item = {
    id,
    kind,
    text,
    jid: cleanName(r.jid, 60),
    sender: cleanName(r.sender, 60),
    name: cleanName(r.name, 40),
    group: cleanName(r.group, 60),
    at: Number(r.at) || Date.now(),
    done: false,
  };
  if (stars) item.stars = stars;
  b.reports.unshift(item);
  b.reports = b.reports.slice(0, MAX_REPORTS);
  db.save();
  return item;
}

function reportsView(botId, kind) {
  const b = book(botId);
  const all = (b && Array.isArray(b.reports)) ? b.reports : [];
  const k = kind ? reportKind(kind) : '';
  const rows = k ? all.filter((r) => r.kind === k) : all;
  const counts = { bug: 0, feature: 0, feedback: 0, rating: 0, total: all.length };
  all.forEach((r) => { counts[reportKind(r.kind)] += 1; });
  // Star ratings: the average and how many people gave each score.
  const spread = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let sum = 0;
  let n = 0;
  all.forEach((r) => {
    const v = r.kind === 'rating' ? Math.round(Number(r.stars)) : 0;
    if (v >= 1 && v <= 5) { spread[v] += 1; sum += v; n += 1; }
  });
  const ratings = { count: n, average: n ? Math.round((sum / n) * 10) / 10 : 0, spread };
  return { reports: rows.slice(0, 100), counts, ratings, max: MAX_REPORTS };
}

function markReport(botId, id, done = true) {
  const b = book(botId, true);
  b.reports = Array.isArray(b.reports) ? b.reports : [];
  const row = b.reports.find((r) => r.id === id);
  if (!row) return null;
  row.done = !!done;
  db.save();
  return row;
}

/**
 * Everything the Ratings panel needs in one read: the average, how many people gave each score,
 * the newest ratings, and the low ones (1-2 stars) nobody has handled yet, oldest first so the
 * customer who has waited longest is at the top.
 */
function ratingsView(botId) {
  const b = book(botId);
  const all = ((b && Array.isArray(b.reports)) ? b.reports : []).filter((r) => r && r.kind === 'rating' && Math.round(Number(r.stars)) >= 1 && Math.round(Number(r.stars)) <= 5);
  const spread = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let sum = 0;
  all.forEach((r) => { const v = Math.round(Number(r.stars)); spread[v] += 1; sum += v; });
  const day = 24 * 3600_000;
  const week = all.filter((r) => Date.now() - r.at < 7 * day);
  const weekAvg = week.length ? Math.round((week.reduce((a, r) => a + Math.round(Number(r.stars)), 0) / week.length) * 10) / 10 : 0;
  return {
    count: all.length,
    average: all.length ? Math.round((sum / all.length) * 10) / 10 : 0,
    spread,
    week: { count: week.length, average: weekAvg },
    attention: all.filter((r) => Number(r.stars) <= 2 && !r.done).sort((x, y) => x.at - y.at).slice(0, 50),
    recent: all.slice(0, 50),
  };
}

function clearReports(botId, kind) {
  const b = book(botId, true);
  const all = Array.isArray(b.reports) ? b.reports : [];
  if (!kind) { b.reports = []; db.save(); return { removed: all.length }; }
  const k = reportKind(kind);
  const keep = all.filter((r) => reportKind(r.kind) !== k);
  b.reports = keep;
  db.save();
  return { removed: all.length - keep.length };
}

module.exports = {
  autoFor, setAuto, cleanAiReply, aiPersonGet, aiPersonSet, aiMissing, aiPeopleView, aiPeopleClear, DEFAULT_ROLES, PROFILE_FIELDS, cleanFlows, cleanBrain, addGap, gapsView, clearGaps,
  addLearned, learnedView, learnedFor, setLearnedStatus, clearLearned, brainFor, MAX_LEARNED, labelsView, createLabel, updateLabel, deleteLabel, assign,
  contacts, saveContact, forgetContact, purge, COLORS,
  notesView, saveNote, deleteNote, addFollowup, updateFollowup, deleteFollowup,
  pauseChat, resumeChat, resumeAll, pausedView, isPaused, setPauseHours, pauseHoursFor, sweepPaused,
  DEFAULT_PAUSE_HOURS, MAX_PAUSED,
  addReport, reportsView, ratingsView, markReport, clearReports, REPORT_KINDS, MAX_REPORTS,
};
