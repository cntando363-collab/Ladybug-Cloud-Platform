/**
 * Chat ledger: the permanent, append-only record of every WhatsApp message the console has seen.
 *
 * Why it exists
 *   The bot keeps only a window of recent messages in memory (200 per chat, 300 chats) and the
 *   snapshot in chat-archive.js is trimmed to stay under MongoDB's 16 MB document limit. The
 *   ledger never trims anything: one line per message version on disk, one document per message
 *   in MongoDB, so after any restart or redeploy the user still has every chat, can scroll back to
 *   the very first message, and can download all of it.
 *
 * How it works
 *   - The bot's web bridge sends batches of ops over IPC ({type:'wa-ledger', ops}) a few times a
 *     second. record() appends them to DATA_DIR/ledger/<botId>/ immediately (sync append: it is on
 *     disk before record() returns) and queues them for MongoDB (flushed every 2 s, retried until
 *     it works, flushed again on shutdown).
 *   - Files: c_<jid>.ndjson per chat (one JSON op per line, the LAST line for a message id wins, so
 *     edits, deletions, reactions and delivery ticks are just newer lines), _meta.ndjson for chat
 *     names / last message / contacts.
 *   - restore() runs when a bot starts: if the cloud has messages this disk lacks (fresh Render
 *     disk) they are written back; if this disk has messages the cloud lacks they are pushed.
 *   - Media files themselves (photos, voice notes) are not stored, only their text, metadata and
 *     small preview thumbnails.
 */
const fs = require('fs');
const path = require('path');
const mongoSync = require('./mongo-sync');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const ROOT = path.join(DATA_DIR, 'ledger');
const FLUSH_MS = 2000;
const OUTBOX_MAX = 60000;
const CLOUD_THUMB_MAX = 15000; // previews bigger than this stay on disk only, to keep the free MongoDB tier small
const SNAP_CHATS = 300;
const SNAP_PER_CHAT = 150;

const safeId = (s) => String(s || '').replace(/[^A-Za-z0-9_-]/g, '');
const safeJid = (j) => String(j || '').replace(/[^A-Za-z0-9@._-]/g, '_').slice(0, 120);
const okJid = (j) => /^[A-Za-z0-9._:-]{3,80}@(s\.whatsapp\.net|g\.us|lid|newsletter|broadcast)$/.test(String(j || ''));
const botDir = (botId) => path.join(ROOT, safeId(botId));
const chatFile = (botId, jid) => path.join(botDir(botId), 'c_' + safeJid(jid) + '.ndjson');
const metaFile = (botId) => path.join(botDir(botId), '_meta.ndjson');
const num = (jid) => String(jid || '').split('@')[0].split(':')[0];
const isGroup = (jid) => String(jid).endsWith('@g.us');

const outbox = []; // docs waiting for MongoDB
let flushTimer = null;
let flushing = false;
const metaCache = new Map(); // botId -> { chats: Map jid->meta, names: Map jid->{name,saved} }
const readCache = new Map(); // file -> { key, list }
const stats = { written: 0, lastWriteAt: 0, lastCloudAt: 0, lastError: null };

/* ----------------------------------------------------------------- low level */

function appendLines(file, lines) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, lines.join('\n') + '\n');
  readCache.delete(file);
}

function parseLines(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch (e) { /* a torn last line after a hard kill is skipped, never fatal */ }
  }
  return out;
}

/** Every message of a chat, oldest first, newest version of each id. */
function readChat(botId, jid) {
  const f = chatFile(botId, jid);
  let st;
  try { st = fs.statSync(f); } catch (e) { return []; }
  const key = st.mtimeMs + ':' + st.size;
  const hit = readCache.get(f);
  if (hit && hit.key === key) return hit.list;
  let ops;
  try { ops = parseLines(fs.readFileSync(f, 'utf8')); } catch (e) { return []; }
  const byId = new Map();
  for (const op of ops) if (op && op.o === 'm' && op.e && op.e.id) byId.set(op.e.id, op.e);
  const list = [...byId.values()].sort((a, b) => (a.ts || 0) - (b.ts || 0));
  // compact when the file is mostly superseded lines (reactions, ticks, edits)
  if (ops.length > byId.size * 2 + 100) {
    try {
      const tmp = f + '.tmp';
      fs.writeFileSync(tmp, list.map((e) => JSON.stringify({ o: 'm', j: jid, e })).join('\n') + '\n');
      fs.renameSync(tmp, f);
      st = fs.statSync(f);
    } catch (e) { /* compaction is optional */ }
  }
  readCache.set(f, { key: st.mtimeMs + ':' + st.size, list });
  if (readCache.size > 40) readCache.delete(readCache.keys().next().value);
  return list;
}

function loadMeta(botId) {
  let m = metaCache.get(botId);
  if (m) return m;
  m = { chats: new Map(), names: new Map() };
  try {
    for (const op of parseLines(fs.readFileSync(metaFile(botId), 'utf8'))) {
      if (op.o === 'c' && op.j) m.chats.set(op.j, { ...(m.chats.get(op.j) || {}), ...op.c });
      else if (op.o === 'n' && op.j) m.names.set(op.j, { name: op.name || null, saved: !!op.saved });
    }
  } catch (e) { /* none yet */ }
  metaCache.set(botId, m);
  return m;
}

function listChatFiles(botId) {
  try { return fs.readdirSync(botDir(botId)).filter((f) => f.startsWith('c_') && f.endsWith('.ndjson')); } catch (e) { return []; }
}

/* ----------------------------------------------------------------- recording */

function cloudDoc(botId, op) {
  if (op.o === 'm') {
    const e = op.e;
    let d = e;
    if (e.thumb && e.thumb.length > CLOUD_THUMB_MAX) { d = { ...e }; delete d.thumb; }
    return { _id: `${botId}|${op.j}|${e.id}`, b: botId, k: 'm', j: op.j, ts: e.ts || 0, d };
  }
  if (op.o === 'c') return { _id: `${botId}|c|${op.j}`, b: botId, k: 'c', j: op.j, ts: (op.c && op.c.lastTs) || 0, d: op.c };
  return { _id: `${botId}|n|${op.j}`, b: botId, k: 'n', j: op.j, ts: 0, d: { name: op.name || null, saved: !!op.saved } };
}

/**
 * Persist a batch of ops from the bot. Returns how many messages were written.
 * opts.seed: the bot is re-announcing what it loaded at boot; never overwrite a version the ledger already has.
 */
function record(botId, ops, opts = {}) {
  if (!botId || !Array.isArray(ops) || !ops.length) return 0;
  const perFile = new Map();
  const metaLines = [];
  const accepted = [];
  const known = new Map(); // jid -> Set(ids) (seed only)
  let n = 0;
  for (const op of ops) {
    if (!op || !okJid(op.j)) continue;
    if (op.o === 'm') {
      if (!op.e || !op.e.id) continue;
      if (opts.seed) {
        if (!known.has(op.j)) known.set(op.j, new Set(readChat(botId, op.j).map((x) => x.id)));
        if (known.get(op.j).has(op.e.id)) continue;
        known.get(op.j).add(op.e.id);
      }
      const clean = { o: 'm', j: op.j, e: op.e };
      const f = chatFile(botId, op.j);
      if (!perFile.has(f)) perFile.set(f, []);
      perFile.get(f).push(JSON.stringify(clean));
      accepted.push(clean);
      n++;
    } else if (op.o === 'c' || op.o === 'n') {
      const clean = op.o === 'c'
        ? { o: 'c', j: op.j, c: { name: op.c && op.c.name || null, unread: (op.c && op.c.unread) | 0, lastTs: (op.c && op.c.lastTs) | 0, lastText: String(op.c && op.c.lastText || '').slice(0, 160), lastFromMe: !!(op.c && op.c.lastFromMe) } }
        : { o: 'n', j: op.j, name: String(op.name || '').slice(0, 80), saved: !!op.saved };
      if (opts.seed && op.o === 'c' && loadMeta(botId).chats.has(op.j)) continue;
      metaLines.push(JSON.stringify(clean));
      accepted.push(clean);
      const m = loadMeta(botId);
      if (clean.o === 'c') {
        const prev = m.chats.get(op.j);
        // never let an older seed move the "last message" backwards
        if (!prev || (clean.c.lastTs || 0) >= (prev.lastTs || 0)) m.chats.set(op.j, { ...(prev || {}), ...clean.c });
        else m.chats.set(op.j, { ...prev, name: clean.c.name || prev.name, unread: clean.c.unread });
      } else m.names.set(op.j, { name: clean.name, saved: clean.saved });
    }
  }
  try {
    for (const [f, lines] of perFile) appendLines(f, lines);
    if (metaLines.length) appendLines(metaFile(botId), metaLines);
    stats.written += n;
    stats.lastWriteAt = Date.now();
  } catch (e) {
    stats.lastError = e.message;
    console.error('[ledger] disk write failed:', e.message);
  }
  if (mongoSync.status().enabled) {
    for (const op of accepted) outbox.push(cloudDoc(botId, op));
    if (outbox.length > OUTBOX_MAX) outbox.splice(0, outbox.length - OUTBOX_MAX); // disk still has them; restore() re-pushes
    scheduleFlush();
  }
  return n;
}

function scheduleFlush() {
  if (flushTimer || !outbox.length) return;
  flushTimer = setTimeout(() => { flushTimer = null; flush().catch(() => {}); }, FLUSH_MS);
  if (flushTimer.unref) flushTimer.unref();
}

/** Push queued docs to MongoDB. Failed batches go back to the front of the queue. */
async function flush() {
  if (flushing || !outbox.length) return 0;
  flushing = true;
  let sent = 0;
  try {
    while (outbox.length) {
      const batch = outbox.splice(0, 500);
      // newest version of each doc is enough
      const last = new Map();
      for (const d of batch) last.set(d._id, d);
      const ok = await mongoSync.pushLedger([...last.values()]);
      if (!ok) { outbox.unshift(...batch); break; }
      sent += batch.length;
      stats.lastCloudAt = Date.now();
    }
  } finally {
    flushing = false;
    if (outbox.length) { flushTimer = setTimeout(() => { flushTimer = null; flush().catch(() => {}); }, 8000); if (flushTimer.unref) flushTimer.unref(); }
  }
  return sent;
}

/* ----------------------------------------------------------------- reading */

function count(botId) {
  let messages = 0;
  for (const f of listChatFiles(botId)) {
    const jid = f.slice(2, -7);
    messages += readChat(botId, jid).length;
  }
  return messages;
}

function chatView(jid, c, names) {
  const nm = names.get(jid);
  return {
    presence: null, avatar: null, jid,
    name: (nm && nm.name) || c.name || (isGroup(jid) ? 'Group' : '+' + num(jid)),
    isGroup: isGroup(jid), unread: c.unread || 0, lastTs: c.lastTs || 0, lastText: c.lastText || '', lastFromMe: !!c.lastFromMe,
  };
}

function hasData(botId) { return listChatFiles(botId).length > 0 || loadMeta(botId).chats.size > 0; }

/** Every chat ever seen, newest first. Same shape as the bot's `chats` answer. */
function chats(botId, { q = '', limit = 300 } = {}) {
  const m = loadMeta(botId);
  const needle = String(q || '').toLowerCase();
  let list = [...m.chats.entries()].map(([jid, c]) => chatView(jid, c, m.names)).filter((c) => c.lastTs);
  if (needle) list = list.filter((c) => c.name.toLowerCase().includes(needle) || num(c.jid).includes(needle));
  list.sort((a, b) => b.lastTs - a.lastTs);
  return list.slice(0, Math.min(2000, Math.max(1, limit)));
}

/** One page of a chat's history (newest page first, like the bot's `messages` answer). */
function messages(botId, jid, { limit = 50, before = 0 } = {}) {
  if (!okJid(jid)) return null;
  let list = readChat(botId, jid);
  if (!list.length && !loadMeta(botId).chats.has(jid)) return null;
  if (before) list = list.filter((e) => e.ts < before);
  const lim = Math.min(200, Math.max(1, limit));
  const m = loadMeta(botId);
  const c = m.chats.get(jid) || {};
  return {
    chat: chatView(jid, c, m.names),
    messages: list.slice(-lim), hasMore: list.length > lim, total: list.length, durable: true,
  };
}

/** Case-insensitive search across the whole history (all chats, or one). */
function search(botId, q, { jid = '', limit = 50 } = {}) {
  const needle = String(q || '').trim().toLowerCase();
  if (needle.length < 2) return [];
  const m = loadMeta(botId);
  const out = [];
  const jids = jid ? [jid] : listChatFiles(botId).map((f) => f.slice(2, -7));
  for (const j of jids) {
    for (const e of readChat(botId, j)) {
      if (e.text && String(e.text).toLowerCase().includes(needle)) out.push({ jid: j, chat: chatView(j, m.chats.get(j) || {}, m.names).name, entry: e });
    }
  }
  out.sort((a, b) => (b.entry.ts || 0) - (a.entry.ts || 0));
  return out.slice(0, limit);
}

/** A snapshot in chat-archive's format, so a freshly started bot can load its recent history. */
function snapshotJson(botId) {
  const m = loadMeta(botId);
  const recent = [...m.chats.entries()].sort((a, b) => (b[1].lastTs || 0) - (a[1].lastTs || 0)).slice(0, SNAP_CHATS);
  const msgs = {};
  for (const [jid] of recent) { const l = readChat(botId, jid); if (l.length) msgs[jid] = l.slice(-SNAP_PER_CHAT); }
  const contacts = {}, saved = {};
  for (const [jid, n] of m.names) { if (n.name) { contacts[jid] = n.name; if (n.saved) saved[jid] = n.name; } }
  return JSON.stringify({ v: 1, savedAt: Date.now(), chats: recent.map(([jid, c]) => ({ jid, name: c.name || null, unread: 0, lastTs: c.lastTs || 0, lastText: c.lastText || '', lastFromMe: !!c.lastFromMe })), msgs, contacts, saved, deleted: [], channels: [] });
}

/* ----------------------------------------------------------------- cloud sync */

/**
 * Called when a bot starts. Brings disk and MongoDB level in both directions:
 * missing locally -> restored from the cloud; missing in the cloud -> pushed.
 */
async function restore(botId) {
  const out = { restored: 0, pushed: 0 };
  if (!mongoSync.status().enabled) return out;
  try {
    const cloud = await mongoSync.countLedger(botId);
    if (cloud === null) return out;
    const local = count(botId);
    if (cloud > local) {
      const batch = [];
      const flushBatch = () => {
        if (!batch.length) return;
        const ops = batch.splice(0).map((d) => (d.k === 'm' ? { o: 'm', j: d.j, e: d.d } : d.k === 'c' ? { o: 'c', j: d.j, c: d.d } : { o: 'n', j: d.j, name: d.d && d.d.name, saved: d.d && d.d.saved }));
        // never overwrite a local version; mark as seed so existing ids are skipped, but do not echo back to the cloud
        const before = outbox.length;
        out.restored += record(botId, ops, { seed: true });
        outbox.splice(before); // these came FROM the cloud
      };
      await mongoSync.eachLedger(botId, (d) => { batch.push(d); if (batch.length >= 500) flushBatch(); });
      flushBatch();
      metaCache.delete(botId);
    }
    if (local > cloud) {
      const docs = [];
      for (const f of listChatFiles(botId)) {
        const jid = f.slice(2, -7);
        for (const e of readChat(botId, jid)) docs.push(cloudDoc(botId, { o: 'm', j: jid, e }));
        if (docs.length > 2000) await new Promise((r) => setImmediate(r));
      }
      const m = loadMeta(botId);
      for (const [jid, c] of m.chats) docs.push(cloudDoc(botId, { o: 'c', j: jid, c }));
      for (const [jid, n] of m.names) docs.push(cloudDoc(botId, { o: 'n', j: jid, name: n.name, saved: n.saved }));
      for (let i = 0; i < docs.length; i += 500) { if (await mongoSync.pushLedger(docs.slice(i, i + 500))) out.pushed += Math.min(500, docs.length - i); }
    }
  } catch (e) { stats.lastError = e.message; }
  return out;
}

function status(botId) {
  const ms = mongoSync.status();
  const m = botId ? loadMeta(botId) : null;
  return {
    durable: true,
    cloud: ms.enabled ? (ms.ready ? 'on' : 'connecting') : 'off',
    pendingCloud: outbox.length,
    lastCloudAt: stats.lastCloudAt || null,
    lastWriteAt: stats.lastWriteAt || null,
    chats: m ? m.chats.size : undefined,
    messages: botId ? count(botId) : undefined,
    lastError: stats.lastError,
  };
}

function purge(botId) {
  try { fs.rmSync(botDir(botId), { recursive: true, force: true }); } catch (e) { /* ignore */ }
  metaCache.delete(botId);
  try { mongoSync.deleteLedger(botId); } catch (e) { /* optional */ }
}

async function flushAll() { return flush(); }

/* ----------------------------------------------------------------- export */

const iso = (ts) => (ts ? new Date(ts * 1000).toISOString() : '');
const kindOf = (e) => (e.type || 'text');
const who = (e) => (e.fromMe ? 'Me' : e.senderName || '+' + num(e.sender || ''));

function chatText(botId, jid) {
  const m = loadMeta(botId);
  const title = chatView(jid, m.chats.get(jid) || {}, m.names).name;
  const lines = [`Chat with ${title} (${num(jid)})`, `Exported ${new Date().toISOString()}`, ''];
  for (const e of readChat(botId, jid)) {
    const body = e.deleted ? '(deleted)' : e.text || (e.type && e.type !== 'text' ? `[${e.type}]` : '');
    lines.push(`[${iso(e.ts).replace('T', ' ').replace('.000Z', '')}] ${who(e)}: ${body}${e.edited ? ' (edited)' : ''}`);
  }
  return lines.join('\n') + '\n';
}

const csvCell = (v) => { const s = String(v == null ? '' : v).replace(/\r?\n/g, ' '); return /[",]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
function csvRows(botId, jids) {
  const m = loadMeta(botId);
  const rows = ['chat,chat_id,time_utc,direction,sender,type,text,edited,deleted,message_id'];
  for (const jid of jids) {
    const title = chatView(jid, m.chats.get(jid) || {}, m.names).name;
    for (const e of readChat(botId, jid)) {
      rows.push([title, jid, iso(e.ts), e.fromMe ? 'out' : 'in', who(e), kindOf(e), e.text || '', e.edited ? 'yes' : '', e.deleted ? 'yes' : '', e.id].map(csvCell).join(','));
    }
  }
  return rows.join('\n') + '\n';
}

const allJids = (botId) => {
  const set = new Set(listChatFiles(botId).map((f) => f.slice(2, -7)));
  for (const jid of loadMeta(botId).chats.keys()) set.add(jid);
  return [...set].filter(okJid);
};

/**
 * Build a download. format: json | csv | txt (one chat only) | zip (everything: README, one .txt per chat,
 * messages.csv and data.json). Returns { filename, mime, body (Buffer|string) }.
 */
function exportData(botId, { jid = '', format = 'zip', botName = 'ladybug' } = {}) {
  const slug = String(botName || 'ladybug').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'ladybug';
  const stamp = new Date().toISOString().slice(0, 10);
  const m = loadMeta(botId);
  const jids = jid ? (okJid(jid) ? [jid] : []) : allJids(botId);
  if (!jids.length) return null;
  const fmt = jid && format === 'zip' ? 'txt' : format;
  const base = jid ? `${slug}-chat-${safeJid(num(jid))}-${stamp}` : `${slug}-whatsapp-${stamp}`;
  const asObj = () => ({
    exportedAt: new Date().toISOString(), bot: botName,
    chats: jids.map((j) => ({ ...chatView(j, m.chats.get(j) || {}, m.names), messages: readChat(botId, j) })),
  });
  if (fmt === 'json') return { filename: base + '.json', mime: 'application/json', body: JSON.stringify(asObj(), null, 2) };
  if (fmt === 'csv') return { filename: base + '.csv', mime: 'text/csv; charset=utf-8', body: '\ufeff' + csvRows(botId, jids) };
  if (fmt === 'txt') return { filename: base + '.txt', mime: 'text/plain; charset=utf-8', body: jids.map((j) => chatText(botId, j)).join('\n') };
  const AdmZip = require('adm-zip');
  const zip = new AdmZip();
  const used = new Set();
  zip.addFile('README.txt', Buffer.from(`Ladybug Cloud export for "${botName}"\nCreated ${new Date().toISOString()}\n\nchats/      one readable .txt file per chat\nmessages.csv  every message in one spreadsheet-friendly file\ndata.json     everything, including message ids, reactions and previews\n\nPhotos, voice notes and documents themselves are not stored, only their type, caption and small preview.\n`));
  for (const j of jids) {
    let name = (chatView(j, m.chats.get(j) || {}, m.names).name || num(j)).replace(/[^\w.+ -]+/g, '_').trim().slice(0, 60) || num(j);
    let n = name; let i = 2; while (used.has(n.toLowerCase())) n = `${name} (${i++})`; used.add(n.toLowerCase());
    zip.addFile(`chats/${n}.txt`, Buffer.from(chatText(botId, j)));
  }
  zip.addFile('messages.csv', Buffer.from('\ufeff' + csvRows(botId, jids)));
  zip.addFile('data.json', Buffer.from(JSON.stringify(asObj())));
  return { filename: base + '.zip', mime: 'application/zip', body: zip.toBuffer() };
}

module.exports = { record, flush, flushAll, restore, chats, messages, search, snapshotJson, hasData, count, status, purge, exportData, readChat, ROOT };
