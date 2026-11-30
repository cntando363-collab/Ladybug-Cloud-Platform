/**
 * Web console: "WhatsApp Web" for a bot's own number, served from the dashboard and the API.
 * The bot (utils/webBridge.js) does the work; this module only forwards requests over IPC,
 * rate-limits sending, and relays live events as Server-Sent Events. History lives in the bot's saved
 * snapshot (see chat-archive.js), which is also shown read-only while the bot is offline.
 */
const bots = require('./bots');
const events = require('./events');
const book = require('./wa-book');
const archive = require('./chat-archive');
const ledger = require('./chat-ledger');
const ai = require('./wa-ai');
const brain = require('./bot-shims/ladybug-brain');
const usage = require('./usage');

const SEND_PER_MINUTE = 20; // guardrail: a human-like pace keeps the number safe
const sends = new Map(); // botId -> [timestamps]
const typingAt = new Map(); // botId -> last 'typing' presence sent
const streams = new Map(); // `${userId}` -> open count
const MAX_STREAMS = 4;

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of sends) if (!v.some((t) => now - t < 60_000)) sends.delete(k);
  for (const [k, v] of groupEdits) if (!v.some((t) => now - t < 60_000)) groupEdits.delete(k);
}, 120_000).unref();

function fail(res, e) {
  const code = e && e.status ? e.status : 400;
  res.status(code).json({ error: e && e.message ? e.message : 'Request failed' });
}

/** Push the paused-chat map to the running bot so a pause takes effect immediately. */
async function pushPause(botId) {
  const saved = book.autoFor(botId);
  try { await bots.rpc(botId, 'autoSet', { paused: saved.paused || {}, pauseHours: saved.pauseHours }, 8000); return true; }
  catch (e) { return false; } // bot offline: it picks the map up on next start
}

const intQ = (v, d, min, max) => Math.min(max, Math.max(min, parseInt(v || String(d), 10) || d));


const mediaHits = new Map();
const MEDIA_PER_MINUTE = 40;
const trCache = new Map(); // "from|to|text" -> { text, at } for the translator
const statusPosts = new Map(); // botId -> [timestamps] of status updates
const STATUS_PER_HOUR = 10;
const chanPosts = new Map(); // botId -> [timestamps] of channel posts
const chanPostsPerHour = 10;
const chanFollows = new Map(); // botId -> [timestamps] of follow / open-by-link
const chanFollowsPerHour = 20;
const chanCreates = new Map(); // botId -> [timestamps] of channel creations
const chanCreatesPerDay = 3;
const chanReads = new Map(); // botId -> [timestamps] of channel refreshes
const chanReadsPerMinute = 30;
const edits = new Map(); // botId -> [timestamps] of profile / privacy changes
const EDITS_PER_MINUTE = 8;
const aiHits = new Map(); // botId -> [timestamps] of AI calls
const AI_PER_MINUTE = 20;
const groupEdits = new Map(); // botId -> [timestamps] of group create / participant changes
const GROUP_EDITS_PER_MINUTE = 12;
// One counter per WhatsApp message the console sends, so the plan meter matches
// what the customer actually did. Never let bookkeeping break a send.
function countSend(bot) {
  try { usage.record(bot.userId, 'messages', 1); } catch (e) { /* ignore */ }
}


/* Ledger helpers: the bot only remembers a recent window, the ledger remembers everything. */
function mergeLedgerChats(botId, r, q, limit) {
  try {
    if (!r || !Array.isArray(r.chats)) return;
    const have = new Set(r.chats.map((c) => c.jid));
    const extra = ledger.chats(botId, { q, limit: 2000 }).filter((c) => !have.has(c.jid));
    if (!extra.length) return;
    r.chats = r.chats.concat(extra).sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0)).slice(0, Math.max(limit, 1));
  } catch (e) { /* ledger is additive, never break the console */ }
}
function mergeLedgerHistory(botId, jid, r, lim, before) {
  try {
    if (!r || !Array.isArray(r.messages)) return;
    const L = ledger.messages(botId, jid, { limit: 200, before });
    if (!L || !L.messages.length) return;
    const byId = new Map(L.messages.map((m) => [m.id, m]));
    for (const m of r.messages) byId.set(m.id, m); // the live bot's copy is the freshest
    const all = [...byId.values()].sort((a, b) => (a.ts || 0) - (b.ts || 0));
    r.hasMore = !!(r.hasMore || L.hasMore || all.length > lim);
    r.messages = all.slice(-lim);
  } catch (e) { /* ledger is additive, never break the console */ }
}

const pick = (o, keys) => { const out = {}; for (const k of keys) if (o && o[k] !== undefined) out[k] = o[k]; return out; };

/* ---------------------------------------------------------------- Translation helpers
 * Google's free endpoint is the best quality but it throttles unknown callers, so we walk a
 * short ladder of providers and use the first one that answers. Everything stays server-side:
 * the bot's number never talks to a translation service. */
async function fetchJson(url, ms = 9000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) LadybugCloud/1.0' } });
    if (!r.ok) { const err = new Error('HTTP ' + r.status); err.status = r.status; throw err; }
    return await r.json();
  } finally { clearTimeout(timer); }
}

async function googleTranslate(text, from, to, client) {
  const url = 'https://translate.googleapis.com/translate_a/single?client=' + client +
    '&sl=' + encodeURIComponent(from) + '&tl=' + encodeURIComponent(to) +
    '&dt=t&q=' + encodeURIComponent(text);
  const data = await fetchJson(url);
  const segs = (data && data[0]) || [];
  const out = segs.map((seg) => (seg && seg[0]) || '').join('').trim();
  if (!out) throw new Error('empty');
  return { text: out, detected: (data && data[2]) || null, via: client };
}

async function myMemoryTranslate(text, from, to) {
  const pair = encodeURIComponent((from === 'auto' ? 'Autodetect' : from) + '|' + to);
  const data = await fetchJson('https://api.mymemory.translated.net/get?q=' + encodeURIComponent(text) + '&langpair=' + pair, 12000);
  const out = data && data.responseData && data.responseData.translatedText;
  if (!out || /MYMEMORY WARNING|INVALID SOURCE LANGUAGE/i.test(out)) throw new Error('empty');
  return { text: String(out).trim(), detected: (data.responseData.detectedLanguage) || null, via: 'mymemory' };
}

async function translateText(text, from, to) {
  const ladder = [
    () => googleTranslate(text, from, to, 'gtx'),
    () => googleTranslate(text, from, to, 'dict-chrome-ex'),
    () => myMemoryTranslate(text, from, to),
  ];
  let last = null;
  for (const step of ladder) {
    try {
      const out = await step();
      if (out && out.text) return out;
    } catch (e) { last = e; }
  }
  throw new Error((last && last.message) || 'no provider answered');
}
async function profileWrite(bot, res, method, params, timeout = 15000) {
  const now = Date.now();
  const arr = (edits.get(bot.id) || []).filter((t) => now - t < 60_000);
  if (arr.length >= EDITS_PER_MINUTE) return res.status(429).json({ error: 'Too many profile changes in a minute. Wait a bit: WhatsApp restricts accounts that change settings too fast.' });
  arr.push(now);
  edits.set(bot.id, arr);
  try { res.json(await bots.rpc(bot.id, method, params, timeout)); } catch (e) { fail(res, e); }
}

const handlers = {
  async chats(bot, req, res) {
    try {
      const r = await bots.rpc(bot.id, 'chats', { q: String(req.query.q || '').slice(0, 60), limit: intQ(req.query.limit, 100, 1, 300) });
      // names saved from the console win over WhatsApp push names
      const names = book.contacts(bot.id);
      for (const c of r.chats || []) if (!c.isGroup && names[c.jid]) c.name = names[c.jid];
      mergeLedgerChats(bot.id, r, String(req.query.q || '').slice(0, 60), intQ(req.query.limit, 100, 1, 300));
      res.json(r);
    }
    catch (e) {
      // Bot stopped or still connecting: show the saved history instead of an empty screen.
      // ensure() pulls the MongoDB copy when this machine has no file yet (fresh redeploy).
      if (e && (e.status === 409 || e.status === 504)) { try { await archive.ensure(bot.id); } catch (e2) { /* ignore */ } }
      let off = e && (e.status === 409 || e.status === 504) ? archive.chats(bot.id, { q: String(req.query.q || '').slice(0, 60), limit: intQ(req.query.limit, 100, 1, 300) }) : null;
      if (!off && e && (e.status === 409 || e.status === 504) && ledger.hasData(bot.id)) {
        off = { chats: [], online: 0, conn: { state: 'offline', since: null, number: null, name: null }, me: null, offline: true, savedAt: null };
      }
      if (off) {
        mergeLedgerChats(bot.id, off, String(req.query.q || '').slice(0, 60), intQ(req.query.limit, 100, 1, 300));
        const names = book.contacts(bot.id);
        for (const c of off.chats) if (!c.isGroup && names[c.jid]) c.name = names[c.jid];
        return res.json(off);
      }
      fail(res, e);
    }
  },
  async messages(bot, req, res) {
    try {
      const r = await bots.rpc(bot.id, 'messages', { jid: String(req.query.jid || ''), limit: intQ(req.query.limit, 50, 1, 200), before: intQ(req.query.before, 0, 0, 4e10) });
      mergeLedgerHistory(bot.id, String(req.query.jid || ''), r, intQ(req.query.limit, 50, 1, 200), intQ(req.query.before, 0, 0, 4e10));
      const saved = book.contacts(bot.id)[String(req.query.jid || '')];
      if (saved && r && r.chat && !r.chat.isGroup) r.chat.name = saved;
      res.json(r);
    }
    catch (e) {
      if (e && (e.status === 409 || e.status === 504)) { try { await archive.ensure(bot.id); } catch (e2) { /* ignore */ } }
      let off = e && (e.status === 409 || e.status === 504) ? archive.messages(bot.id, { jid: String(req.query.jid || ''), limit: intQ(req.query.limit, 50, 1, 200), before: intQ(req.query.before, 0, 0, 4e10) }) : null;
      if (e && (e.status === 409 || e.status === 504)) {
        // the ledger holds the complete history, so it wins over the trimmed snapshot
        const full = ledger.messages(bot.id, String(req.query.jid || ''), { limit: intQ(req.query.limit, 50, 1, 200), before: intQ(req.query.before, 0, 0, 4e10) });
        if (full) off = { ...(off || {}), ...full, offline: true, savedAt: (off && off.savedAt) || null };
      }
      if (off) {
        const saved = book.contacts(bot.id)[String(req.query.jid || '')];
        if (saved && off.chat && !off.chat.isGroup) off.chat.name = saved;
        return res.json(off);
      }
      fail(res, e);
    }
  },
  async send(bot, req, res) {
    const b = req.body || {};
    const now = Date.now();
    const arr = (sends.get(bot.id) || []).filter((t) => now - t < 60_000);
    if (arr.length >= SEND_PER_MINUTE) {
      res.setHeader('Retry-After', String(Math.ceil((60_000 - (now - arr[0])) / 1000)));
      return res.status(429).json({ error: `Slow down: at most ${SEND_PER_MINUTE} messages per minute per bot. Sending too fast is a common reason WhatsApp restricts a number.`, guardrail: 'whatsapp-safety' });
    }
    arr.push(now);
    sends.set(bot.id, arr);
    try {
      const out = await bots.rpc(bot.id, 'send', { jid: String(b.jid || ''), text: b.text, quotedId: b.quotedId, react: b.react, mentions: Array.isArray(b.mentions) ? b.mentions.slice(0, 30) : undefined }, 20000);
      // Answering from the console is the owner taking the chat over, so the bot stands down
      // here too - not just when they reply from their phone.
      if (b.jid && b.noPause !== true) {
        try { book.pauseChat(bot.id, String(b.jid), { by: 'owner', reason: 'console' }); await pushPause(bot.id); } catch (e) { /* pause is best-effort */ }
      }
      countSend(bot);
      res.json(out);
    } catch (e) { fail(res, e); }
  },
  async read(bot, req, res) {
    try { res.json(await bots.rpc(bot.id, 'read', { jid: String((req.body || {}).jid || '') })); }
    catch (e) { fail(res, e); }
  },
  async lookup(bot, req, res) {
    try { res.json(await bots.rpc(bot.id, 'lookup', { phone: (req.body || {}).phone }, 15000)); }
    catch (e) { fail(res, e); }
  },
  async presence(bot, req, res) {
    try { res.json(await bots.rpc(bot.id, 'presence', { jid: String(req.query.jid || '') }, 15000)); }
    catch (e) { fail(res, e); }
  },
  async typing(bot, req, res) {
    const b = req.body || {};
    const now = Date.now();
    const last = typingAt.get(bot.id) || 0;
    if (b.on && now - last < 2000) return res.json({ ok: true, skipped: true }); // guardrail: at most one 'typing' per 2 s
    if (b.on) typingAt.set(bot.id, now);
    try { res.json(await bots.rpc(bot.id, 'typing', { jid: String(b.jid || ''), on: !!b.on, mode: b.mode === 'recording' ? 'recording' : undefined })); }
    catch (e) { fail(res, e); }
  },
  /* profile + privacy: reads are free, changes are limited to 8 a minute per bot */
  async profile(bot, req, res) {
    try { res.json(await bots.rpc(bot.id, 'profileGet', {}, 15000)); } catch (e) { fail(res, e); }
  },
  async profileSet(bot, req, res) { return profileWrite(bot, res, 'profileSet', pick(req.body, ['name', 'about', 'picture', 'removePicture']), 30000); },
  async privacy(bot, req, res) {
    try { res.json(await bots.rpc(bot.id, 'privacyGet', {}, 15000)); } catch (e) { fail(res, e); }
  },
  async privacySet(bot, req, res) { return profileWrite(bot, res, 'privacySet', pick(req.body, ['key', 'value'])); },
  async blocklist(bot, req, res) {
    try { res.json(await bots.rpc(bot.id, 'blocklist', {}, 15000)); } catch (e) { fail(res, e); }
  },
  async block(bot, req, res) { return profileWrite(bot, res, 'block', pick(req.body, ['jid', 'block'])); },
  async disappearing(bot, req, res) { return profileWrite(bot, res, 'disappearing', pick(req.body, ['seconds'])); },
  async media(bot, req, res) {
    const now = Date.now();
    const arr = (mediaHits.get(bot.id) || []).filter((t) => now - t < 60_000);
    if (arr.length >= MEDIA_PER_MINUTE) return res.status(429).json({ error: 'Opening files too fast. Try again in a few seconds.' });
    arr.push(now); mediaHits.set(bot.id, arr);
    try { res.json(await bots.rpc(bot.id, 'media', { jid: String(req.query.jid || ''), id: String(req.query.id || '') }, 45000)); } catch (e) { fail(res, e); }
  },
  /** Poll / location / contact: same 20-a-minute guardrail as normal messages. */
  rich(method, pickKeys) {
    return async (bot, req, res) => {
      const b = req.body || {};
      const now = Date.now();
      const arr = (sends.get(bot.id) || []).filter((t) => now - t < 60_000);
      if (arr.length >= SEND_PER_MINUTE) {
        res.setHeader('Retry-After', String(Math.ceil((60_000 - (now - arr[0])) / 1000)));
        return res.status(429).json({ error: `Slow down: at most ${SEND_PER_MINUTE} messages per minute per bot.`, guardrail: 'whatsapp-safety' });
      }
      arr.push(now); sends.set(bot.id, arr);
      const params = {};
      for (const k of pickKeys) params[k] = b[k];
      try { const out = await bots.rpc(bot.id, method, params, 30000); countSend(bot); res.json(out); } catch (e) { fail(res, e); }
    };
  },
  async sendMedia(bot, req, res) {
    const b = req.body || {};
    const now = Date.now();
    const arr = (sends.get(bot.id) || []).filter((t) => now - t < 60_000);
    if (arr.length >= SEND_PER_MINUTE) {
      res.setHeader('Retry-After', String(Math.ceil((60_000 - (now - arr[0])) / 1000)));
      return res.status(429).json({ error: `Slow down: at most ${SEND_PER_MINUTE} messages per minute per bot.`, guardrail: 'whatsapp-safety' });
    }
    arr.push(now); sends.set(bot.id, arr);
    try { const out = await bots.rpc(bot.id, 'sendMedia', { jid: String(b.jid || ''), data: b.data, name: b.name, caption: b.caption }, 90000); countSend(bot); res.json(out); } catch (e) { fail(res, e); }
  },
  async sendVoice(bot, req, res) {
    const b = req.body || {};
    const now = Date.now();
    const arr = (sends.get(bot.id) || []).filter((t) => now - t < 60_000);
    if (arr.length >= SEND_PER_MINUTE) {
      res.setHeader('Retry-After', String(Math.ceil((60_000 - (now - arr[0])) / 1000)));
      return res.status(429).json({ error: `Slow down: at most ${SEND_PER_MINUTE} messages per minute per bot.`, guardrail: 'whatsapp-safety' });
    }
    arr.push(now); sends.set(bot.id, arr);
    try { const out = await bots.rpc(bot.id, 'sendVoice', { jid: String(b.jid || ''), data: b.data, mime: b.mime, seconds: b.seconds, quotedId: b.quotedId }, 60000); countSend(bot); res.json(out); } catch (e) { fail(res, e); }
  },
  /** Download the saved history: one chat (jid) or everything, as zip / json / csv / txt. */
  exportData(bot, req, res) {
    try {
      const fmt = String(req.query.format || 'zip').toLowerCase();
      if (!['zip', 'json', 'csv', 'txt'].includes(fmt)) return res.status(400).json({ error: 'Choose zip, json, csv or txt' });
      const out = ledger.exportData(bot.id, { jid: String(req.query.jid || '').slice(0, 80), format: fmt, botName: bot.name });
      if (!out) return res.status(404).json({ error: 'There is nothing saved to download yet. Messages are saved from the moment the bot is online.' });
      res.setHeader('Content-Type', out.mime);
      res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
      res.setHeader('Cache-Control', 'no-store');
      res.send(out.body);
    } catch (e) { fail(res, e); }
  },
  /** How much is saved, and whether the cloud copy is keeping up. */
  historyStatus(bot, req, res) {
    try { res.json(ledger.status(bot.id)); } catch (e) { fail(res, e); }
  },
  /** Search every message ever saved (not just the recent window the bot keeps in memory). */
  historySearch(bot, req, res) {
    try { res.json({ results: ledger.search(bot.id, String(req.query.q || '').slice(0, 80), { jid: String(req.query.jid || '').slice(0, 80), limit: intQ(req.query.limit, 50, 1, 200) }) }); }
    catch (e) { fail(res, e); }
  },
  async search(bot, req, res) {
    try { res.json(await bots.rpc(bot.id, 'search', { q: String(req.query.q || '').slice(0, 80), limit: intQ(req.query.limit, 40, 1, 100) }, 10000)); } catch (e) { fail(res, e); }
  },

  /* ---------------------------------------------------------------- Anti-delete */
  /** Messages other people deleted for everyone, with the original text preserved by the bot. */
  async deleted(bot, req, res) {
    try {
      const r = await bots.rpc(bot.id, 'deletedList', {
        jid: String(req.query.jid || '').slice(0, 80),
        limit: intQ(req.query.limit, 200, 1, 300),
      }, 10000);
      res.json(r);
    } catch (e) { fail(res, e); }
  },
  async deletedClear(bot, req, res) {
    try { res.json(await bots.rpc(bot.id, 'deletedClear', { jid: String((req.body || {}).jid || '').slice(0, 80) }, 10000)); }
    catch (e) { fail(res, e); }
  },

  /* ---------------------------------------------------------------- Analytics */
  async analytics(bot, req, res) {
    try { res.json(await bots.rpc(bot.id, 'analytics', { days: intQ(req.query.days, 7, 1, 90) }, 20000)); }
    catch (e) { fail(res, e); }
  },

  /* ---------------------------------------------------------------- Chat Digest */
  /**
   * A local summary of one conversation: topics, open questions, requests, decisions,
   * links and activity. Computed on the platform from the bot's snapshot (or the saved
   * archive while it is offline). No AI provider is called and no message text leaves
   * the server, which is the same promise the rest of the console makes.
   */
  async digest(bot, req, res) {
    const jid = String(req.query.jid || '');
    if (!jid) return res.status(400).json({ error: 'Pick a chat first' });
    const days = intQ(req.query.days, 7, 1, 90);
    let messages = null;
    let chat = null;
    let offline = false;
    const st = bots.status(bot.id);
    const live = st.status === 'running' && st.running;
    if (live) {
      try {
        const r = await bots.rpc(bot.id, 'messages', { jid, limit: 200, before: 0 }, 12000);
        messages = (r && r.messages) || [];
        chat = (r && r.chat) || null;
      } catch (e) {
        if (!(e && (e.status === 409 || e.status === 504))) return fail(res, e);
        offline = true;
      }
    } else {
      offline = true;
    }
    if (offline) {
      const a = archive.messages(bot.id, { jid, limit: 200, before: 0 });
      messages = (a && a.messages) || [];
      chat = (a && a.chat) || null;
    }
    const saved = book.contacts(bot.id)[jid];
    if (saved && chat && !chat.isGroup) chat.name = saved;
    const digest = require('./wa-digest').summarize(messages, { days });
    res.json({ ...digest, jid, chat, offline, sampled: messages.length, truncated: messages.length >= 200 });
  },

  /* ---------------------------------------------------------------- Notes & follow-ups */
  notes(bot, req, res) { res.json(book.notesView(bot.id)); },
  noteSave(bot, req, res) { try { res.json(book.saveNote(bot.id, req.body)); } catch (e) { fail(res, e); } },
  noteDelete(bot, req, res) {
    try { res.json(book.deleteNote(bot.id, String((req.body || {}).jid || ''))); } catch (e) { fail(res, e); }
  },
  followupAdd(bot, req, res) { try { res.json(book.addFollowup(bot.id, req.body)); } catch (e) { fail(res, e); } },
  followupUpdate(bot, req, res) {
    try { res.json(book.updateFollowup(bot.id, String(req.params.followupId || ''), req.body)); } catch (e) { fail(res, e); }
  },
  followupDelete(bot, req, res) {
    try { res.json(book.deleteFollowup(bot.id, String(req.params.followupId || ''))); } catch (e) { fail(res, e); }
  },

  /* ---------------------------------------------------------------- Translation */
  /**
   * Translate a message. Runs on the platform (not the bot) so the phone's number never
   * talks to a third party. Results are cached for an hour; failures degrade to the original.
   */
  async translate(bot, req, res) {
    const text = String((req.body || {}).text || '').slice(0, 4000).trim();
    const to = String((req.body || {}).to || 'en').slice(0, 8).toLowerCase();
    const from = String((req.body || {}).from || 'auto').slice(0, 8).toLowerCase();
    if (!text) return res.status(400).json({ error: 'Nothing to translate' });
    if (!/^[a-z]{2,3}(-[a-z]{2,4})?$|^auto$/.test(to) || !/^[a-z]{2,3}(-[a-z]{2,4})?$|^auto$/.test(from)) {
      return res.status(400).json({ error: 'Unsupported language code' });
    }
    const key = from + '|' + to + '|' + text;
    const hit = trCache.get(key);
    if (hit && Date.now() - hit.at < 3600_000) return res.json({ text: hit.text, to, from, cached: true });
    try {
      const out = await translateText(text, from, to);
      trCache.set(key, { text: out.text, at: Date.now() });
      if (trCache.size > 500) trCache.delete(trCache.keys().next().value);
      res.json({ text: out.text, to, from, detected: out.detected || null, via: out.via, cached: false });
    } catch (e) {
      res.status(502).json({ error: 'Translation is unavailable right now. ' + (e && e.message ? e.message : '') });
    }
  },
  async deleteMsg(bot, req, res) { return profileWrite(bot, res, 'deleteMsg', pick(req.body, ['jid', 'id'])); },
  async editMsg(bot, req, res) { return profileWrite(bot, res, 'editMsg', pick(req.body, ['jid', 'id', 'text'])); },
  /* ---------------------------------------------------------------- Status (stories) */
  async statusList(bot, req, res) {
    try {
      const r = await bots.rpc(bot.id, 'statusList', {}, 15000);
      const names = book.contacts(bot.id);
      for (const g of r.groups || []) if (!g.mine && names[g.jid]) g.name = names[g.jid];
      res.json(r);
    } catch (e) { fail(res, e); }
  },
  async statusMedia(bot, req, res) {
    const now = Date.now();
    const arr = (mediaHits.get(bot.id) || []).filter((t) => now - t < 60_000);
    if (arr.length >= MEDIA_PER_MINUTE) return res.status(429).json({ error: 'Opening statuses too fast. Try again in a few seconds.' });
    arr.push(now); mediaHits.set(bot.id, arr);
    try { res.json(await bots.rpc(bot.id, 'statusMedia', { id: String(req.query.id || '') }, 60000)); } catch (e) { fail(res, e); }
  },
  async statusSeen(bot, req, res) {
    const ids = Array.isArray((req.body || {}).ids) ? req.body.ids.map(String).slice(0, 30) : [];
    try { res.json(await bots.rpc(bot.id, 'statusSeen', { ids }, 20000)); } catch (e) { fail(res, e); }
  },
  /** Posting a status reaches every contact at once, so it is held to 10 an hour per bot. */
  async statusPost(bot, req, res) {
    const b = req.body || {};
    const now = Date.now();
    const arr = (statusPosts.get(bot.id) || []).filter((t) => now - t < 3_600_000);
    if (arr.length >= STATUS_PER_HOUR) {
      res.setHeader('Retry-After', String(Math.ceil((3_600_000 - (now - arr[0])) / 1000)));
      return res.status(429).json({ error: `At most ${STATUS_PER_HOUR} status updates an hour per number. Posting more is a quick way to get a number restricted.`, guardrail: 'whatsapp-safety' });
    }
    arr.push(now); statusPosts.set(bot.id, arr);
    try {
      res.json(await bots.rpc(bot.id, 'statusPost', {
        kind: b.kind === 'media' ? 'media' : 'text', text: b.text, bg: b.bg, font: b.font, data: b.data, name: b.name, caption: b.caption,
        audience: Array.isArray(b.audience) ? b.audience.map(String).slice(0, 1000) : undefined,
      }, 90000));
    } catch (e) { arr.pop(); fail(res, e); }
  },
  async statusDelete(bot, req, res) { return profileWrite(bot, res, 'statusDelete', pick(req.body, ['id']), 30000); },

  /* ---------------------------------------------------------------- Channels (newsletters) */
  async channels(bot, req, res) {
    try { res.json(await bots.rpc(bot.id, 'channels', {}, 10000)); }
    catch (e) {
      if (e && (e.status === 409 || e.status === 504)) { try { await archive.ensure(bot.id); } catch (e2) { /* ignore */ } }
      const off = e && (e.status === 409 || e.status === 504) ? archive.channels(bot.id) : null;
      if (off) return res.json(off);
      fail(res, e);
    }
  },
  async channelPosts(bot, req, res) {
    const jid = String(req.query.jid || '');
    const limit = intQ(req.query.limit, 50, 1, 100);
    const now = Date.now();
    const arr = (chanReads.get(bot.id) || []).filter((t) => now - t < 60_000);
    const refresh = arr.length < chanReadsPerMinute && req.query.refresh !== '0';
    if (refresh) { arr.push(now); chanReads.set(bot.id, arr); }
    try { res.json(await bots.rpc(bot.id, 'channelPosts', { jid, limit, refresh }, 30000)); }
    catch (e) {
      if (e && (e.status === 409 || e.status === 504)) { try { await archive.ensure(bot.id); } catch (e2) { /* ignore */ } }
      const off = e && (e.status === 409 || e.status === 504) ? archive.channelPosts(bot.id, jid, limit) : null;
      if (off) return res.json(off);
      fail(res, e);
    }
  },
  /** Open / follow a channel by link. Held to 20 an hour so a number cannot be flagged for mass-following. */
  async channelAdd(bot, req, res) {
    const now = Date.now();
    const arr = (chanFollows.get(bot.id) || []).filter((t) => now - t < 3_600_000);
    if (arr.length >= chanFollowsPerHour) return res.status(429).json({ error: `At most ${chanFollowsPerHour} channels can be followed an hour per number.`, guardrail: 'whatsapp-safety' });
    arr.push(now); chanFollows.set(bot.id, arr);
    try { res.json(await bots.rpc(bot.id, 'channelAdd', { link: String((req.body || {}).link || '').slice(0, 300) }, 40000)); }
    catch (e) { arr.pop(); fail(res, e); }
  },
  async channelUnfollow(bot, req, res) { return profileWrite(bot, res, 'channelUnfollow', { jid: String((req.body || {}).jid || '') }, 30000); },
  async channelMute(bot, req, res) { return profileWrite(bot, res, 'channelMute', { jid: String((req.body || {}).jid || ''), mute: !!(req.body || {}).mute }, 30000); },
  async channelCreate(bot, req, res) {
    const now = Date.now();
    const arr = (chanCreates.get(bot.id) || []).filter((t) => now - t < 86_400_000);
    if (arr.length >= chanCreatesPerDay) return res.status(429).json({ error: `At most ${chanCreatesPerDay} channels can be created a day per number.`, guardrail: 'whatsapp-safety' });
    arr.push(now); chanCreates.set(bot.id, arr);
    const b = req.body || {};
    try { res.json(await bots.rpc(bot.id, 'channelCreate', { name: b.name, description: b.description }, 40000)); }
    catch (e) { arr.pop(); fail(res, e); }
  },
  /** A channel post reaches every follower at once, so it is held to 10 an hour per bot. */
  async channelPost(bot, req, res) {
    const b = req.body || {};
    const now = Date.now();
    const arr = (chanPosts.get(bot.id) || []).filter((t) => now - t < 3_600_000);
    if (arr.length >= chanPostsPerHour) {
      res.setHeader('Retry-After', String(Math.ceil((3_600_000 - (now - arr[0])) / 1000)));
      return res.status(429).json({ error: `At most ${chanPostsPerHour} channel posts an hour per number. Posting more is a quick way to get a number restricted.`, guardrail: 'whatsapp-safety' });
    }
    arr.push(now); chanPosts.set(bot.id, arr);
    try { res.json(await bots.rpc(bot.id, 'channelPost', { jid: String(b.jid || ''), text: b.text, data: b.data, caption: b.caption }, 90000)); }
    catch (e) { arr.pop(); fail(res, e); }
  },

  /* ---------------------------------------------------------------- Media, docs and links gallery */
  async gallery(bot, req, res) {
    const kind = ['media', 'docs', 'links'].includes(String(req.query.kind)) ? String(req.query.kind) : 'media';
    try { res.json(await bots.rpc(bot.id, 'gallery', { jid: String(req.query.jid || ''), kind, limit: intQ(req.query.limit, 120, 1, 300) }, 10000)); } catch (e) { fail(res, e); }
  },

  /* ---------------------------------------------------------------- Contacts */
  async contacts(bot, req, res) {
    const saved = book.contacts(bot.id);
    let list = [];
    try { list = (await bots.rpc(bot.id, 'contactsList', {}, 10000)).contacts || []; } catch (e) { /* bot offline: show what we stored */ }
    const seen = new Set(list.map((c) => c.jid));
    for (const [jid, name] of Object.entries(saved)) {
      if (seen.has(jid)) { const c = list.find((x) => x.jid === jid); c.name = name; c.mine = true; }
      else list.push({ jid, name, phone: jid.split('@')[0].split(':')[0], saved: true, mine: true });
    }
    list.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    res.json({ contacts: list });
  },
  async contactAdd(bot, req, res) {
    const now = Date.now();
    const arr = (edits.get(bot.id) || []).filter((t) => now - t < 60_000);
    if (arr.length >= EDITS_PER_MINUTE) return res.status(429).json({ error: 'Adding contacts too fast. Wait a minute and try again.' });
    arr.push(now); edits.set(bot.id, arr);
    const b = req.body || {};
    try {
      const r = await bots.rpc(bot.id, 'contactAdd', { phone: b.phone, name: b.name }, 25000);
      if (r && r.ok) book.saveContact(bot.id, r.jid, r.name);
      res.status(r && r.ok ? 200 : 404).json(r);
    } catch (e) { fail(res, e); }
  },
  async contactRemove(bot, req, res) {
    const jid = String((req.body || {}).jid || '');
    try {
      let r = { ok: true, synced: false };
      try { r = await bots.rpc(bot.id, 'contactRemove', { jid }, 20000); } catch (e) { if (!/not running|not connected/i.test(e.message || '')) throw e; }
      book.forgetContact(bot.id, jid);
      res.json(r);
    } catch (e) { fail(res, e); }
  },

  /* ---------------------------------------------------------------- Automation: always online, auto-view / auto-save status */
  async automation(bot, req, res) {
    const saved = book.autoFor(bot.id);
    let live = null;
    try { live = await bots.rpc(bot.id, 'autoGet', {}, 6000); } catch (e) { /* bot offline: show what is saved */ }
    res.json({
      running: !!live, saved,
      online: live ? live.online : saved.online === true,
      viewStatus: live ? live.viewStatus : saved.viewStatus === true,
      saveStatus: live ? live.saveStatus : saved.saveStatus === true,
      readReceipts: live ? live.readReceipts : saved.readReceipts === true,
      rejectCalls: live ? live.rejectCalls : saved.rejectCalls === true,
      away: live ? live.away : (saved.away || null),
      rules: live ? (live.rules || []) : (saved.rules || []),
      flows: live ? (live.flows || []) : (saved.flows || []),
      brain: live ? (live.brain || null) : (saved.brain || null),
      aiReply: live ? (live.aiReply || null) : (saved.aiReply || null),
      saveSupported: live ? live.saveSupported : true,
      connected: live ? live.connected : false,
    });
  },
  async automationSet(bot, req, res) {
    const now = Date.now();
    const arr = (edits.get(bot.id) || []).filter((t) => now - t < 60_000);
    if (arr.length >= EDITS_PER_MINUTE) return res.status(429).json({ error: 'Changing settings too fast. Wait a minute and try again.' });
    arr.push(now); edits.set(bot.id, arr);
    try {
      const { saved, changed } = book.setAuto(bot.id, pick(req.body, ['online', 'viewStatus', 'saveStatus', 'readReceipts', 'rejectCalls', 'away', 'rules', 'flows', 'brain', 'aiReply']));
      let live = null;
      try { live = await bots.rpc(bot.id, 'autoSet', changed, 10000); } catch (e) { /* bot offline: applied on next start */ }
      res.json({ ok: true, saved, applied: !!live, saveSupported: live ? live.saveSupported : true });
    } catch (e) { fail(res, e); }
  },

  /* ---------------------------------------------------------------- Built-in brain
   * No key, no rules: the owner fills in a business profile and the bot answers from it.
   * `brainTest` runs the exact engine the bot uses, so what the owner sees in the "try it"
   * box is what a customer will get - including the reasoning trace, which makes a wrong
   * answer easy to diagnose instead of mysterious. */
  async brain(bot, req, res) {
    const saved = book.autoFor(bot.id);
    let live = null;
    try { live = await bots.rpc(bot.id, 'autoGet', {}, 6000); } catch (e) { /* offline: show saved */ }
    const cfg = (live && live.brain) || saved.brain || null;
    const gaps = book.gapsView(bot.id);
    const learned = book.learnedView(bot.id);
    // The "try it" box must see exactly what the bot sees, learned pairs included.
    if (cfg) {
      cfg.profile = cfg.profile || {};
      cfg.profile.learned = book.learnedFor(bot.id);
    }
    res.json({
      brain: cfg,
      gaps: gaps.gaps,
      maxGaps: gaps.max,
      learned: learned.learned,
      maxLearned: learned.max,
      ready: cfg ? brain.ready(cfg.profile || {}) : false,
      applied: !!live,
      connected: live ? !!live.connected : false,
    });
  },

  async brainTest(bot, req, res) {
    const now = Date.now();
    const arr = (aiHits.get(bot.id) || []).filter((t) => now - t < 60_000);
    if (arr.length >= AI_PER_MINUTE) return res.status(429).json({ error: 'Slow down: at most 20 brain tests a minute.' });
    arr.push(now); aiHits.set(bot.id, arr);
    const body = req.body || {};
    const text = String(body.text || '').trim().slice(0, 500);
    const media = String(body.media || '').trim().toLowerCase();
    if (!text && !media) return res.status(400).json({ error: 'Type a message to test' });
    const saved = book.autoFor(bot.id);
    const cfg = body.profile ? { profile: brain.normalizeProfile(body.profile) } : JSON.parse(JSON.stringify(saved.brain || {}));
    if (!cfg.profile) return res.status(400).json({ error: 'Fill in the business profile first' });
    // Unsaved edits in the panel still get tested against the answers the bot has learned.
    cfg.profile.learned = book.learnedFor(bot.id);
    // A voice note or a photo has no text, so let the owner hear exactly what the bot would say.
    if (media) {
      const out = brain.mediaReply(cfg.profile, media);
      if (!out) return res.json({ reply: '', intent: 'media:' + media, confidence: 0, action: 'ignore', trace: ['A ' + media + ' is not a question, so the bot stays quiet.'] });
      return res.json({ reply: out.text, intent: out.intent, confidence: out.confidence, action: 'answer', escalate: false, trace: ['The message is a ' + media + ' with no text.', 'The bot says plainly what it cannot do and asks for words instead.'] });
    }
    const out = brain.preview(cfg.profile, text, { jid: 'preview', now: body.now ? Number(body.now) : now });
    res.json({
      reply: out.reply, intent: out.intent, confidence: out.confidence, action: out.action,
      escalate: out.escalate, mood: out.mood, gap: out.gap, trace: out.trace,
    });
  },

  async brainGapsClear(bot, req, res) {
    res.json(book.clearGaps(bot.id));
  },

  /* ------------------------------------------------- Learned from the owner's own replies
   * Every pair below is a real customer question and the answer the owner typed back. The
   * owner can promote one into a hand-written FAQ (with the answer already filled in), say
   * no to it, or clear the list. Until they do, the brain simply uses the pair as-is. */
  async brainLearnedApprove(bot, req, res) {
    const id = String((req.body || {}).id || '');
    const row = book.learnedView(bot.id).learned.find((r) => r.id === id);
    if (!row) return res.status(404).json({ error: 'That learned answer is gone' });
    const saved = book.autoFor(bot.id);
    const cfg = JSON.parse(JSON.stringify(saved.brain || { enabled: false, profile: {} }));
    cfg.profile = cfg.profile || {};
    cfg.profile.faqs = Array.isArray(cfg.profile.faqs) ? cfg.profile.faqs : [];
    if (cfg.profile.faqs.length >= brain.MAX_FAQS) return res.status(400).json({ error: 'That is the maximum of ' + brain.MAX_FAQS + ' questions' });
    const dup = cfg.profile.faqs.some((f) => String((f && f.q) || '').toLowerCase() === row.q.toLowerCase());
    if (!dup) cfg.profile.faqs.push({ q: row.q, a: row.a, keys: '' });
    let out;
    try { out = book.setAuto(bot.id, { brain: cfg }); } catch (e) { return fail(res, e); }
    book.setLearnedStatus(bot.id, id, 'used');
    let live = null;
    try { live = await bots.rpc(bot.id, 'autoSet', out.changed, 10000); } catch (e) { /* offline: applied on next start */ }
    res.json({ ok: true, saved: out.saved, applied: !!live, duplicate: dup });
  },

  async brainLearnedStatus(bot, req, res) {
    const b = req.body || {};
    try {
      const row = book.setLearnedStatus(bot.id, String(b.id || ''), String(b.status || ''));
      const cfg = book.brainFor(bot.id);
      if (cfg) { try { await bots.rpc(bot.id, 'autoSet', { brain: cfg }, 8000); } catch (e) { /* offline */ } }
      res.json({ ok: true, row });
    } catch (e) { fail(res, e); }
  },

  async brainLearnedClear(bot, req, res) {
    res.json(book.clearLearned(bot.id));
  },

  /* ------------------------------------------------------- Ratings (".rate")
   * Star ratings customers give with .rate. The bot reports each one over IPC and lib/bots.js stores
   * it in the account book, so this works while the bot is stopped. */
  async ratings(bot, req, res) {
    res.json(book.ratingsView(bot.id));
  },
  async ratingHandle(bot, req, res) {
    const b = req.body || {};
    const id = String(b.id || '').trim();
    if (!/^RTG-[0-9A-F]{4}$/i.test(id)) return res.status(400).json({ error: 'Which rating?' });
    const row = book.markReport(bot.id, id, b.done !== false);
    if (!row || row.kind !== 'rating') return res.status(404).json({ error: 'That rating no longer exists' });
    res.json({ ok: true, ...book.ratingsView(bot.id) });
  },

  /* ------------------------------------------------------- Human takeover (pause)
   * Pausing is per chat. The bot is told immediately over IPC so it stops mid-conversation
   * rather than on the next restart, and the store keeps the pause so a restart does not
   * wake it back up. */
  async paused(bot, req, res) {
    res.json(book.pausedView(bot.id));
  },
  async pauseSet(bot, req, res) {
    const b = req.body || {};
    try {
      if (b.all === true) {
        const out = book.resumeAll(bot.id);
        await pushPause(bot.id);
        return res.json({ ok: true, ...out });
      }
      if (b.hours !== undefined && !b.jid) return res.json({ ok: true, ...book.setPauseHours(bot.id) });
      if (!b.jid) return res.status(400).json({ error: 'Which chat?' });
      const out = b.resume ? book.resumeChat(bot.id, b.jid) : book.pauseChat(bot.id, b.jid, { hours: b.hours, by: 'owner', reason: 'manual' });
      const applied = await pushPause(bot.id);
      res.json({ ok: true, ...out, applied, ...book.pausedView(bot.id) });
    } catch (e) { fail(res, e); }
  },

  /* ---------------------------------------------------------------- AI assistant (user's own provider key)
   * The key belongs to the account, not the bot, so it is configured once and reused by every
   * number. Chat context is read here on the server: the browser never has to upload a
   * transcript, and the provider only ever sees what the user asked for. */
  async ai(bot, req, res) {
    const now = Date.now();
    const arr = (aiHits.get(bot.id) || []).filter((t) => now - t < 60_000);
    if (arr.length >= AI_PER_MINUTE) {
      res.setHeader('Retry-After', '60');
      return res.status(429).json({ error: `Slow down: at most ${AI_PER_MINUTE} AI requests a minute per bot.` });
    }
    arr.push(now); aiHits.set(bot.id, arr);

    const b = req.body || {};
    const action = String(b.action || '');
    try {
      if (action === 'transcribe') {
        const r = await ai.transcribe(req.user.id, b);
        return res.json(r);
      }
      if (action === 'rewrite') {
        const r = await ai.rewrite(req.user.id, b.text, b.tone);
        return res.json(r);
      }
      if (action === 'translate') {
        const r = await ai.translate(req.user.id, b.text, b.target);
        return res.json(r);
      }
      if (action !== 'reply' && action !== 'summarize') throw Object.assign(new Error('Unknown AI action'), { status: 400 });

      const jid = String(b.jid || '');
      if (!/^[\w.:-]+@(s\.whatsapp\.net|g\.us|lid)$/.test(jid)) throw Object.assign(new Error('Open a chat first'), { status: 400 });
      let msgs = null;
      try {
        const r = await bots.rpc(bot.id, 'messages', { jid, limit: action === 'summarize' ? 120 : 40 }, 15000);
        msgs = (r && r.messages) || [];
      } catch (e) {
        try { await archive.ensure(bot.id); } catch (e2) { /* ignore */ }
        const off = archive.messages(bot.id, { jid, limit: action === 'summarize' ? 120 : 40 });
        msgs = (off && off.messages) || [];
      }
      if (!msgs.length) throw Object.assign(new Error('There are no saved messages in this chat yet'), { status: 400 });
      const out = action === 'summarize'
        ? await ai.summarize(req.user.id, msgs)
        : await ai.suggestReplies(req.user.id, msgs, b.count);
      try { usage.record(req.user.id, 'ai', 1); } catch (e) { /* ignore */ }
      res.json(Object.assign({ ok: true, sampled: msgs.length }, out));
    } catch (e) { fail(res, e); }
  },

  /** Who has been writing to the AI: role counts plus the latest people, from the first-contact question. */
  aiPeople(bot, req, res) { res.json(book.aiPeopleView(bot.id)); },
  aiPeopleClear(bot, req, res) { res.json(book.aiPeopleClear(bot.id)); },

  /* ---------------------------------------------------------------- Chat labels (platform side, work offline) */
  labels(bot, req, res) { res.json(book.labelsView(bot.id)); },
  labelCreate(bot, req, res) { try { res.json(book.createLabel(bot.id, req.body)); } catch (e) { fail(res, e); } },
  labelUpdate(bot, req, res) { try { res.json(book.updateLabel(bot.id, String(req.params.labelId), req.body)); } catch (e) { fail(res, e); } },
  labelDelete(bot, req, res) { try { res.json(book.deleteLabel(bot.id, String(req.params.labelId))); } catch (e) { fail(res, e); } },
  labelAssign(bot, req, res) { try { res.json(book.assign(bot.id, req.body)); } catch (e) { fail(res, e); } },
  /** Response Radar: who owes whom a reply, plus each side's typical reply time. */
  async radar(bot, req, res) {
    try { res.json(await bots.rpc(bot.id, 'radar', { days: intQ(req.query.days, 30, 1, 90) }, 12000)); }
    catch (e) {
      if (e && (e.status === 409 || e.status === 504)) return res.json({ ok: false, offline: true, waitingOnMe: [], waitingOnThem: [], totals: null });
      fail(res, e);
    }
  },
  async group(bot, req, res) {
    try { res.json(await bots.rpc(bot.id, 'group', { jid: String(req.query.jid || '') }, 15000)); } catch (e) { fail(res, e); }
  },

  /* ---------------------------------------------------------------- group management (write)
   * Group edits are the most spam-sensitive thing a number can do, so they share one small
   * per-bot budget with profile changes instead of getting their own generous one. */
  async groupCreate(bot, req, res) {
    const now = Date.now();
    const arr = (groupEdits.get(bot.id) || []).filter((t) => now - t < 60_000);
    if (arr.length >= GROUP_EDITS_PER_MINUTE) return res.status(429).json({ error: 'Slow down a little — try again in a minute.' });
    arr.push(now); groupEdits.set(bot.id, arr);
    try {
      const out = await bots.rpc(bot.id, 'groupCreate', pick(req.body, ['subject', 'participants']), 30000);
      res.json(out);
    } catch (e) { fail(res, e); }
  },
  async groupParticipants(bot, req, res) {
    const now = Date.now();
    const arr = (groupEdits.get(bot.id) || []).filter((t) => now - t < 60_000);
    if (arr.length >= GROUP_EDITS_PER_MINUTE) return res.status(429).json({ error: 'Slow down a little — try again in a minute.' });
    arr.push(now); groupEdits.set(bot.id, arr);
    try {
      const out = await bots.rpc(bot.id, 'groupParticipants', pick(req.body, ['jid', 'action', 'participants']), 30000);
      res.json(out);
    } catch (e) { fail(res, e); }
  },
  async groupSubject(bot, req, res) {
    try { res.json(await bots.rpc(bot.id, 'groupSubject', pick(req.body, ['jid', 'subject']), 20000)); } catch (e) { fail(res, e); }
  },
  async groupDesc(bot, req, res) {
    try { res.json(await bots.rpc(bot.id, 'groupDesc', pick(req.body, ['jid', 'desc']), 20000)); } catch (e) { fail(res, e); }
  },
  async groupSetting(bot, req, res) {
    try { res.json(await bots.rpc(bot.id, 'groupSetting', pick(req.body, ['jid', 'setting']), 20000)); } catch (e) { fail(res, e); }
  },
  async groupLeave(bot, req, res) {
    try { res.json(await bots.rpc(bot.id, 'groupLeave', pick(req.body, ['jid']), 20000)); } catch (e) { fail(res, e); }
  },
  async groupInvite(bot, req, res) {
    try { res.json(await bots.rpc(bot.id, 'groupInvite', pick(req.body, ['jid']), 20000)); } catch (e) { fail(res, e); }
  },
  async groupInviteRevoke(bot, req, res) {
    try { res.json(await bots.rpc(bot.id, 'groupInviteRevoke', pick(req.body, ['jid']), 20000)); } catch (e) { fail(res, e); }
  },
  async groupJoin(bot, req, res) {
    try { res.json(await bots.rpc(bot.id, 'groupJoin', pick(req.body, ['code']), 25000)); } catch (e) { fail(res, e); }
  },
  /** Clears the dashboard's in-memory copy of a chat. Nothing is deleted on WhatsApp. */
  async clearChat(bot, req, res) {
    try { res.json(await bots.rpc(bot.id, 'clearChat', pick(req.body, ['jid']), 10000)); }
    catch (e) {
      if (e && (e.status === 409 || e.status === 504 || /not connected|offline/i.test(e.message || ''))) return res.json({ ok: true, local: true });
      fail(res, e);
    }
  },
  async avatar(bot, req, res) {
    try { res.json(await bots.rpc(bot.id, 'avatar', { jid: String(req.query.jid || '') }, 12000)); }
    catch (e) { fail(res, e); }
  },
  async info(bot, req, res) {
    const st = bots.status(bot.id);
    const out = { running: st.running, status: st.status, wa: st.wa, conn: null, me: null };
    if (st.running) {
      try { Object.assign(out, await bots.rpc(bot.id, 'info', {}, 4000)); } catch (e) { /* bot still starting */ }
    }
    res.json(out);
  },
  stream(bot, req, res, userId) {
    const open = streams.get(userId) || 0;
    if (open >= MAX_STREAMS) return res.status(429).json({ error: `At most ${MAX_STREAMS} live consoles open at once.` });
    streams.set(userId, open + 1);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const write = (c) => { res.write(c); if (typeof res.flush === 'function') res.flush(); };
    write('retry: 4000\n\n');
    { const st = bots.status(bot.id); write(`event: hello\ndata: ${JSON.stringify({ running: st.running, status: st.status, wa: st.wa })}\n\n`); }
    const onWa = (e) => {
      if (e.botId !== bot.id) return;
      const { botId, event, ...data } = e;
      write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const onBot = (e) => { if (e.botId === bot.id && ['started', 'stopped', 'crashed', 'online', 'logged_out', 'conflict'].includes(e.type)) write(`event: bot\ndata: ${JSON.stringify({ type: e.type, wa: bots.status(bot.id).wa })}\n\n`); };
    events.bus.on('wa', onWa);
    events.bus.on('bot', onBot);
    const beat = setInterval(() => write(': keep-alive\n\n'), 20_000);
    const maxAge = setTimeout(() => { write('event: end\ndata: {"reason":"max-duration"}\n\n'); res.end(); }, 60 * 60_000);
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(beat); clearTimeout(maxAge);
      events.bus.off('wa', onWa); events.bus.off('bot', onBot);
      streams.set(userId, Math.max(0, (streams.get(userId) || 1) - 1));
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  },
};

/* Parental Guide devices are read-only and summary-first: the child's number is never opened as a
 * WhatsApp Web console (no reading, no sending, no export). Parents use /api/parental/* instead,
 * which respects the per-child visibility setting. This covers the dashboard AND the public API. */
function guardGuardian(fn) {
  return function guarded(bot, req, res) {
    if (bot && typeof bot === 'object' && bot.guardian && res && typeof res.status === 'function') {
      return res.status(403).json({ error: 'This number is a Parental Guide device. Open it from the Parental Guide page instead.', guardian: true });
    }
    const out = fn.apply(this, arguments);
    return typeof out === 'function' ? guardGuardian(out) : out;
  };
}
for (const k of Object.keys(handlers)) if (typeof handlers[k] === 'function') handlers[k] = guardGuardian(handlers[k]);

module.exports = handlers;
