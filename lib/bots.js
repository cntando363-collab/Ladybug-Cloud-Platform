/**
 * Bot Process Manager
 * Spawns one `node index.js` child process per bot instance, each with its own
 * SESSION_ID and session folder. Captures logs in a ring buffer, tracks status,
 * and supports auto-restart.
 */
const { spawn } = require('child_process');
const metrics = require('./metrics');
const fs = require('fs');
const path = require('path');
const os = require('os');

const BOT_DIR = process.env.BOT_DIR || path.join(__dirname, '..', 'bots', 'ladybug');
const MAX_LOG_LINES = 600;

const events = require('./events');

/** botId -> runtime */
const runtimes = new Map();

function emptyRuntime(botId) {
  return {
    botId,
    proc: null,
    status: 'stopped', // stopped | starting | running | stopping | crashed
    pid: null,
    startedAt: null,
    stoppedAt: null,
    exitCode: null,
    logs: [],
    manualStop: false,
    restarts: 0,
    lastError: null,
    // WhatsApp connection state, learned from the bot's own log lines
    wa: { state: 'unknown', number: null, since: null },
  };
}

function getRuntime(botId) {
  if (!runtimes.has(botId)) runtimes.set(botId, emptyRuntime(botId));
  return runtimes.get(botId);
}

/** Follow the bot's WhatsApp connection by reading its log lines. */
function trackWhatsApp(rt, line) {
  if (line.startsWith('[host]') || line.startsWith('[deps]')) return;
  const set = (state) => {
    if (rt.wa.state !== state) {
      rt.wa = { ...rt.wa, state, since: Date.now() };
      if (state === 'logged_out') events.emit('bot', { botId: rt.botId, type: 'logged_out' });
      else if (state === 'conflict') events.emit('bot', { botId: rt.botId, type: 'conflict' });
    }
  };
  const num = /Bot Number:\s*(\d{5,})/.exec(line);
  if (num) rt.wa.number = num[1];
  if (/Bot connected successfully/i.test(line)) set('connected');
  else if (/Logged out|not reconnecting/i.test(line)) set('logged_out');
  else if (/Session conflict/i.test(line)) set('conflict');
  else if (/Connection closed/i.test(line)) set('reconnecting');
}

function pushLog(rt, stream, chunk) {
  const text = chunk.toString();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    trackWhatsApp(rt, line);
    const entry = { t: Date.now(), stream, line: line.slice(0, 2000) };
    rt.logs.push(entry);
    events.emit('log', { botId: rt.botId, ...entry });
  }
  if (rt.logs.length > MAX_LOG_LINES) {
    rt.logs.splice(0, rt.logs.length - MAX_LOG_LINES);
  }
}

function failPending(rt, msg) {
  if (!rt.pending) return;
  for (const p of rt.pending.values()) { clearTimeout(p.timer); p.reject(new Error(msg)); }
  rt.pending.clear();
}

/** Generates one AI auto-reply for a running bot and sends the answer back over IPC. Never throws. */
const aiVoice = new Map();  // botId -> [ts, ...] spoken replies
const aiVoiceChain = new Map(); // botId -> promise: voice notes are made and sent ONE AT A TIME per bot
const AI_VOICE_PER_HOUR = 60;
const AI_VOICE_MAX_CHARS = 500; // about 35 seconds spoken; longer answers stay text
const aiImages = new Map(); // botId -> [ts, ...] generated pictures, capped because every one costs money
const AI_IMAGES_PER_HOUR = 20;
const AI_MEDIA_MAX_B64 = 11 * 1024 * 1024; // base64 characters, about 8 MB of file
const aiAuto = new Map(); // botId -> [ts, ...] hourly cap enforced here as well as in the bot
async function answerAiRequest(rt, bot, proc, m) {
  const reply = (o) => { try { if (proc.connected) proc.send(Object.assign({ type: 'ai-response', id: m.id }, o)); } catch (e) { /* bot gone */ } };
  try {
    const waBook = require('./wa-book');
    const waAi = require('./wa-ai');
    const cfg = (waBook.autoFor(rt.botId) || {}).aiReply;
    if (!cfg || cfg.enabled !== true) return reply({ error: 'AI auto-respond is off' });
    if (!waAi.isConfigured(bot.userId)) return reply({ error: 'No AI provider is configured' });
    const now = Date.now();
    const hits = (aiAuto.get(rt.botId) || []).filter((t) => now - t < 3600_000);
    if (hits.length >= 300) return reply({ error: 'Hourly AI limit reached for this bot' });
    hits.push(now); aiAuto.set(rt.botId, hits);
    const history = Array.isArray(m.history) ? m.history.slice(-14).map((x) => ({ fromMe: !!(x && x.fromMe), text: String((x && x.text) || '').slice(0, 1200) })) : [];
    // Customers' ".command" messages are for the bot's command handler, never for the AI.
    for (let i = history.length - 1; i >= 0; i--) { if (!history[i].fromMe && /^\s*\.[^\s.\d]/u.test(history[i].text)) history.splice(i, 1); }
    if (!history.length) return reply({ error: 'Nothing for the AI to answer' });
    // First-time contacts: get to know them in a playful way (name, role, age, place), one
    // question per message, everything skippable. Answers are remembered per chat.
    const jid = /^[\w.:-]+@(s\.whatsapp\.net|lid)$/.test(String(m.jid || '')) ? String(m.jid) : '';
    const persona = require('./wa-personas').get(cfg.persona);
    let fields = Array.isArray(cfg.fields) ? cfg.fields : waBook.PROFILE_FIELDS;
    if (persona.romantic) {
      // A romantic persona needs to know the person is an adult, and "student or business owner?" makes no sense for it.
      fields = waBook.PROFILE_FIELDS.filter((f) => f !== 'role' && (f === 'age' ? fields.length > 0 : fields.includes(f)));
    }
    const askWho = cfg.askWho !== false && !!jid && fields.length > 0;
    let person = askWho ? waBook.aiPersonGet(rt.botId, jid) : null;
    let first = false;
    if (askWho) {
      if (!person) {
        // A conversation that was already going (the owner wrote, or many messages) is never interrupted by questions.
        const inbound = history.filter((x) => !x.fromMe).length;
        if (history.some((x) => x.fromMe) || inbound > 2) person = waBook.aiPersonSet(rt.botId, jid, { status: 'existing' });
        else first = true;
      }
    }
    const learning = askWho && (first || (person && person.status === 'asked'));
    const missing = learning ? waBook.aiMissing(person, fields) : [];
    // A picture or voice note the bot downloaded for this message (validated: size, type, base64).
    let media = null;
    const mi = m.media;
    if (mi && typeof mi === 'object' && ['image', 'voice', 'audio'].includes(mi.kind) && typeof mi.data === 'string'
      && mi.data.length > 0 && mi.data.length <= AI_MEDIA_MAX_B64 && /^[A-Za-z0-9+/=]+$/.test(mi.data)) {
      media = { kind: mi.kind, mime: String(mi.mime || '').slice(0, 60), data: mi.data };
    }
    const imgHits = (aiImages.get(rt.botId) || []).filter((t) => now - t < 3600_000);
    aiImages.set(rt.botId, imgHits);
    const out = await waAi.autoReply(bot.userId, history, cfg.instructions, {
      media, canDraw: imgHits.length < AI_IMAGES_PER_HOUR,
      profile: person || {}, missing, first: first && missing.length > 0, expect: person && person.asking, roles: cfg.roles,
      persona: persona.id, personaName: cfg.personaName,
      // Romance only once the person has said they are 18 or older. Unknown, declined or younger = friendly mode.
      romance: !!(persona.romantic && person && Number(person.age) >= 18),
    });
    if (learning && !out.handoff) {
      const f = out.found || {};
      const patch = { status: 'asked', name: f.name, role: f.role, age: f.age, city: f.city, country: f.country };
      const tried = Object.assign({}, (person && person.tried) || {});
      const skipped = [];
      // The question they were last asked: did this message answer it?
      const exp = person && person.asking;
      const answered = (x) => (x === 'location' ? !!(f.city || f.country) : !!f[x]);
      if (exp && !answered(exp) && out.declined) skipped.push(exp); // refused: never ask that again
      // What this reply asks next (never something they have just answered).
      const merged = Object.assign({}, person || {}, { name: f.name || (person && person.name), role: f.role || (person && person.role), age: f.age || (person && person.age), city: f.city || (person && person.city), country: f.country || (person && person.country) });
      let next = out.asked;
      if (first) next = missing[0] || null;
      const still = waBook.aiMissing(Object.assign({}, merged, { tried, skipped: ((person && person.skipped) || []).concat(skipped) }), fields);
      if (!next || !still.includes(next)) next = null;
      if (next) tried[next] = (tried[next] || 0) + 1; // every question counts: asked twice without an answer = dropped
      patch.asking = next; patch.tried = tried; patch.skipped = skipped;
      if (!still.length) patch.status = 'known';
      waBook.aiPersonSet(rt.botId, jid, patch);
    }
    try { require('./usage').record(bot.userId, 'ai', 1); } catch (e) { /* metering is optional */ }
    if (out.image) {
      imgHits.push(Date.now()); aiImages.set(rt.botId, imgHits);
      try { require('./usage').record(bot.userId, 'ai', 2); } catch (e) { /* metering is optional */ }
    }
    // Spoken answer: only when the owner switched it on, a voice model exists, and the reply is plain text.
    let audio = null;
    const mode = cfg.voiceReply || 'mirror';
    const heardVoice = m.kind === 'voice' || m.kind === 'audio';
    if (!out.handoff && !out.image && mode !== 'off' && (mode === 'always' || heardVoice)
        && out.text && out.text.length <= AI_VOICE_MAX_CHARS && (waAi.settings(bot.userId) || {}).ttsModel) {
      const vHits = (aiVoice.get(rt.botId) || []).filter((t) => now - t < 3600_000);
      if (vHits.length < AI_VOICE_PER_HOUR) {
        // One at a time: a second voice reply waits for the first to finish instead of running beside it.
        const prev = aiVoiceChain.get(rt.botId) || Promise.resolve();
        const mine = prev.catch(() => {}).then(() => waAi.speak(bot.userId, out.text));
        aiVoiceChain.set(rt.botId, mine.catch(() => {}));
        try {
          audio = await mine;
          vHits.push(Date.now()); aiVoice.set(rt.botId, vHits);
          try { require('./usage').record(bot.userId, 'ai', 1); } catch (e) { /* metering is optional */ }
        } catch (e) { audio = null; } // any failure just means the text goes out instead
      }
    }
    reply(out.handoff ? { handoff: true } : { text: out.text, image: out.image || undefined, audio: audio || undefined });
  } catch (e) {
    reply({ error: String((e && e.message) || e).slice(0, 200) });
  }
}

/** Ask the running bot's web bridge something. Rejects if the bot is not running. */
function rpc(botId, method, params, timeoutMs = 10000) {
  const rt = getRuntime(botId);
  if (!rt.proc || rt.status !== 'running' || !rt.proc.connected) {
    return Promise.reject(Object.assign(new Error('The bot is not running. Start it first.'), { status: 409 }));
  }
  rt.pending = rt.pending || new Map();
  const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      rt.pending.delete(id);
      reject(Object.assign(new Error('The bot did not answer in time. It may still be connecting to WhatsApp.'), { status: 504 }));
    }, timeoutMs);
    rt.pending.set(id, { resolve, reject, timer });
    try { rt.proc.send({ type: 'rpc', id, method, params: params || {} }); }
    catch (e) { rt.pending.delete(id); clearTimeout(timer); reject(e); }
  });
}

function uptimeEvent(botId, type, note) {
  events.emit('bot', { botId, type, detail: note || null });
  try { require('./uptime').recordEvent(require('./store'), botId, type, note); } catch (e) { /* never break the manager */ }
}

/** Paid feature: crash / back-online alerts to the owner's webhook (never throws). */
function sendAlert(bot, event, detail) {
  if (!event) return;
  if (event === 'online') events.emit('bot', { botId: bot.id, type: 'online' });
  try {
    const store = require('./store');
    const owner = store.findUserById(bot.userId);
    require('./alerts').notify(owner, bot, event, detail);
  } catch (e) { /* alerts must never break the bot manager */ }
}

function botCodeInstalled() {
  return fs.existsSync(path.join(BOT_DIR, 'index.js'));
}

function sessionDirFor(bot) {
  return path.join(BOT_DIR, `session_${bot.id}`);
}

/**
 * Start a bot instance.
 * @param {object} bot  bot record from store
 */
function start(bot) {
  const rt = getRuntime(bot.id);

  if (rt.proc && !rt.proc.killed) {
    return { ok: false, error: 'Bot is already running' };
  }
  if (!botCodeInstalled()) {
    rt.status = 'crashed';
    rt.lastError = 'Bot code is not installed. Ask the admin to install Ladybug Mini.';
    pushLog(rt, 'stderr', `[host] ${rt.lastError}`);
    return { ok: false, error: rt.lastError };
  }
  if (!bot.sessionId) {
    rt.status = 'crashed';
    rt.lastError = 'No session ID configured for this bot.';
    pushLog(rt, 'stderr', `[host] ${rt.lastError}`);
    return { ok: false, error: rt.lastError };
  }

  // Self-healing: on an ephemeral filesystem (e.g. Render free plan) the bot's
  // node_modules disappear on every redeploy. Install them before spawning so
  // the bot never crash-loops with "Cannot find module 'pino'".
  const installer = require('./installer');
  if (!installer.depsInstalled()) {
    rt.status = 'starting';
    rt.lastError = null;
    rt.restarts = 0;
    pushLog(rt, 'stdout', '[host] Bot dependencies are missing — installing them now (this can take 1-2 minutes)...');
    installer
      .ensureDependencies((line) => pushLog(rt, 'stdout', `[deps] ${line}`))
      .then(() => {
        pushLog(rt, 'stdout', '[host] Dependencies ready. Starting bot...');
        if (rt.manualStop) return;
        const store = require('./store');
        const fresh = store.findBotById(bot.id) || bot;
        start(fresh);
      })
      .catch((e) => {
        rt.status = 'crashed';
        rt.lastError = `Could not install bot dependencies: ${e.message}`;
        pushLog(rt, 'stderr', `[host] ${rt.lastError}`);
        pushLog(rt, 'stderr', '[host] Fix: Admin → Bot Installer → Install Dependencies, then restart the bot.');
      });
    return { ok: true, preparing: true, message: 'Installing bot dependencies...' };
  }

  rt.manualStop = false;
  if (rt.killTimer) { clearTimeout(rt.killTimer); rt.killTimer = null; }
  rt.wa = { state: 'connecting', number: rt.wa ? rt.wa.number : null, since: Date.now() };
  rt.status = 'starting';
  rt.startedAt = Date.now();
  rt.stoppedAt = null;
  rt.exitCode = null;
  rt.lastError = null;

  const sessionFolder = sessionDirFor(bot);
  const dataFolder = path.join(BOT_DIR, `data_${bot.id}`);
  try {
    fs.mkdirSync(sessionFolder, { recursive: true });
    fs.mkdirSync(dataFolder, { recursive: true });
  } catch (e) {
    /* ignore */
  }

  const env = {
    ...process.env,
    SESSION_ID: bot.sessionId,
    SESSION_NAME: `session_${bot.id}`,
    // Per-bot state (group settings, warnings, economy, config overrides).
    // Without this every bot shared bots/ladybug/database and config.js.
    BOT_DATA_DIR: dataFolder,
    BOT_NAME: bot.name || 'Ladybug Mini',
    NODE_ENV: process.env.NODE_ENV || 'production',
    TMPDIR: path.join(os.tmpdir(), `ladybug_${bot.id}`),
    LADYBUG_BOT_ID: bot.id,
    LADYBUG_WEB: '1',
    // Parental Guide devices are strictly read-only: the bot never replies, reads, or shows online.
    ...(bot.guardian ? { LADYBUG_GUARDIAN: '1' } : {}),
  };
  try { env.LADYBUG_AUTO = bot.guardian ? '{}' : JSON.stringify(require('./wa-book').autoFor(bot.id)); } catch (e) { /* optional */ }

  // Custom commands created through the API (live-reloaded by the bot from this file).
  try {
    const store = require('./store');
    const billing = require('./billing');
    const cc = require('./customcommands');
    const owner = store.findUserById(bot.userId);
    const active = !!(owner && billing.apiLimits(owner).pro);
    cc.sync(bot, active);
    env.CUSTOM_COMMANDS_FILE = cc.filePath(bot.id);
  } catch (e) {
    pushLog(rt, 'stderr', `[host] could not prepare custom commands: ${e.message}`);
  }

  // Paid feature: custom environment variables. Only applied while the owner's
  // pass is active; the saved values are kept if it lapses.
  try {
    const store = require('./store');
    const billing = require('./billing');
    const owner = store.findUserById(bot.userId);
    if (owner && bot.env && billing.featureActive(owner, 'envvars')) {
      const { isBlocked } = require('./envvars');
      let n = 0;
      for (const [k, v] of Object.entries(bot.env)) {
        if (isBlocked(k)) continue;
        env[k] = String(v);
        n += 1;
      }
      if (n) pushLog(rt, 'stdout', `[host] Applied ${n} custom setting${n === 1 ? '' : 's'}.`);
    }
  } catch (e) {
    pushLog(rt, 'stderr', `[host] could not apply custom settings: ${e.message}`);
  }

  pushLog(rt, 'stdout', `[host] Starting "${bot.name}" ...`);

  let proc;
  try {
    proc = spawn(process.execPath, ['index.js'], {
      cwd: BOT_DIR,
      env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
  } catch (e) {
    rt.status = 'crashed';
    rt.lastError = e.message;
    pushLog(rt, 'stderr', `[host] spawn failed: ${e.message}`);
    return { ok: false, error: e.message };
  }

  rt.proc = proc;
  rt.pid = proc.pid;

  // Start mirroring this bot's history to MongoDB as soon as it runs, so a crash or a
  // redeploy cannot leave the cloud copy far behind.
  try { require('./chat-archive').scheduleBackup(bot.id); } catch (e) { /* optional */ }
  rt.status = 'running';
  uptimeEvent(bot.id, 'started');
  if (rt.alertedDown) {
    // only announce "back online" once the bot has stayed up for 30s (not mid crash-loop)
    setTimeout(() => {
      if (rt.proc === proc && rt.status === 'running') {
        rt.alertedDown = false;
        sendAlert(bot, 'online');
      }
    }, 30000).unref();
  }

  // IPC channel: web console replies and live WhatsApp events from the bot's web bridge
  proc.on('message', (m) => {
    if (!m || typeof m !== 'object') return;
    if (m.type === 'rpc' && rt.pending && rt.pending.has(m.id)) {
      const p = rt.pending.get(m.id);
      rt.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new Error(m.error)); else p.resolve(m.result);
    } else if (m.type === 'wa-ledger') {
      // Every message the bot sees is written to the permanent ledger (disk + MongoDB) straight away.
      try { require('./chat-ledger').record(rt.botId, m.ops, { seed: !!m.seed }); } catch (e) { pushLog(rt, 'stderr', `[host] ledger write failed: ${e.message}`); }
      // Parental Guide devices also feed the safety monitor with the same batch.
      if (bot.guardian) {
        const mod = bot.guardianKind === 'business' ? './bizguard' : './parental';
        try { require(mod).observe(rt.botId, m.ops, { seed: !!m.seed }); } catch (e) { pushLog(rt, 'stderr', `[host] ${bot.guardianKind === 'business' ? 'business guard' : 'parental guide'}: ${e.message}`); }
      }
    } else if (m.type === 'wa-saved') {
      // The bot just flushed its history to disk: keep the MongoDB mirror warm.
      try { require('./chat-archive').scheduleBackup(rt.botId); } catch (e) { /* backup is optional */ }
    } else if (m.type === 'ai-request') {
      // The bot wants an AI auto-reply. The provider key lives here, never in the bot process.
      answerAiRequest(rt, bot, proc, m);
    } else if (m.type === 'wa') {
      const { type, ...rest } = m;
      // Parental Guide: connection state (tamper alerts) and messages deleted for everyone (we kept what they said).
      if (bot.guardian) {
        try {
          const pg = require(bot.guardianKind === 'business' ? './bizguard' : './parental');
          if (rest.event === 'connection') {
            if (rest.state === 'open') pg.onConnected(rt.botId, (text) => rpc(rt.botId, 'guardianNotice', { text }, 15000));
            else if (rest.state === 'close') pg.onConnection(rt.botId, 'close');
          } else if (rest.event === 'deleted' && rest.item) pg.observeDeleted(rt.botId, rest.item);
        } catch (e) { /* the monitor must never break the bot */ }
      }
      // The built-in brain reports questions it could not answer: keep them for the owner.
      if (rest.event === 'brain-gap') {
        try { require('./wa-book').addGap(rt.botId, { q: rest.q, intent: rest.intent, reason: rest.reason }); } catch (e) { /* gap log is optional */ }
      }
      // The owner replied from their phone, so the bot stood down in that chat: remember it.
      if (rest.event === 'brain-pause') {
        try { require('./wa-book').pauseChat(rt.botId, rest.jid, { hours: rest.hours, by: 'owner', reason: 'takeover' }); } catch (e) { /* pause store is optional */ }
      }
      // The owner answered a customer by hand: keep the question/answer pair so the brain can
      // use it next time, then push the updated knowledge to the running bot immediately.
      if (rest.event === 'brain-learn') {
        try {
          const waBook = require('./wa-book');
          const row = waBook.addLearned(rt.botId, { q: rest.q, a: rest.a, jid: rest.jid });
          if (row) {
            const cfg = waBook.brainFor(rt.botId);
            if (cfg) rpc(rt.botId, 'autoSet', { brain: cfg }, 8000).catch(() => { /* bot busy: it gets it on the next push */ });
          }
        } catch (e) { /* learning is best-effort, never break the message loop */ }
      }
      // A customer used `.bug` / `.feature` / `.feedback` / `.rate`: keep it and tell the owner.
      if (rest.event === 'report') {
        try {
          const row = require('./wa-book').addReport(rt.botId, rest);
          if (row) {
            const label = row.kind === 'feature' ? 'Feature request' : row.kind === 'feedback' ? 'Feedback' : row.kind === 'rating' ? `Rating ${row.stars || ''}/5` : 'Bug report';
            const who = row.name || (row.sender ? '+' + String(row.sender).split('@')[0] : 'someone');
            require('./activity').log(bot.userId, {
              type: 'bot',
              title: `${label} ${row.id}`,
              detail: `${who}${row.group ? ' in ' + row.group : ''}: ${row.text}`,
              botId: rt.botId,
              meta: { reportId: row.id, kind: row.kind, stars: row.stars || 0 },
            });
            events.emit('report', { botId: rt.botId, report: row });
          }
        } catch (e) { /* report inbox is optional */ }
      }
      events.emit('wa', { ...rest, botId: rt.botId });
    }
  });
  proc.on('disconnect', () => failPending(rt, 'Bot disconnected'));

  // Bring the permanent ledger level with the cloud (fresh disk after a redeploy), then hand the bot its
  // recent history so the console shows every chat as soon as it opens.
  try {
    const ledger = require('./chat-ledger');
    const fresh = proc;
    ledger.restore(bot.id).catch(() => ({})).then(() => {
      if (rt.proc !== fresh || !fresh.connected || !ledger.hasData(bot.id)) return;
      try { fresh.send({ type: 'chatstore', json: ledger.snapshotJson(bot.id) }); } catch (e) { /* bot already gone */ }
    });
  } catch (e) { /* optional */ }

  // If this machine has no saved history (fresh disk) but the cloud backup has it, hand it to the bot.
  try {
    const archive = require('./chat-archive');
    if (!archive.has(bot.id)) {
      archive.cloudJson(bot.id).then((json) => {
        if (!json) return;
        // Keep a local copy too, so the console can read history before the bot is ready.
        try { archive.restoreOne(bot.id).catch(() => {}); } catch (e) { /* ignore */ }
        if (rt.proc === proc && proc.connected) proc.send({ type: 'chatstore', json });
      }).catch(() => {});
    }
  } catch (e) { /* optional */ }

  proc.stdout.on('data', (c) => pushLog(rt, 'stdout', c));
  proc.stderr.on('data', (c) => pushLog(rt, 'stderr', c));

  proc.on('error', (err) => {
    rt.status = 'crashed';
    rt.lastError = err.message;
    pushLog(rt, 'stderr', `[host] process error: ${err.message}`);
  });

  proc.on('exit', (code, signal) => {
    failPending(rt, 'Bot stopped');
    // The bot flushed on SIGTERM; push that last snapshot to MongoDB and stop the mirror loop.
    try { const a = require('./chat-archive'); a.backupNow(bot.id).catch(() => {}); a.unschedule(bot.id); } catch (e) { /* optional */ }
    if (rt.killTimer) { clearTimeout(rt.killTimer); rt.killTimer = null; }
    rt.exitCode = code;
    rt.pid = null;
    rt.proc = null;
    rt.stoppedAt = Date.now();
    rt.wa = { ...rt.wa, state: 'offline', since: Date.now() };

    if (rt.manualStop) {
      rt.status = 'stopped';
      pushLog(rt, 'stdout', `[host] Bot stopped (code ${code}).`);
      uptimeEvent(bot.id, 'stopped');
      return;
    }

    rt.status = 'crashed';
    rt.lastError = `Exited with code ${code}${signal ? ` (${signal})` : ''}`;
    pushLog(rt, 'stderr', `[host] Bot crashed: ${rt.lastError}`);
    rt.alertedDown = true;
    uptimeEvent(bot.id, 'crashed', rt.lastError);
    sendAlert(bot, 'crashed', rt.lastError);

    // A missing dependency will never fix itself by restarting — stop the
    // crash-loop and tell the operator exactly what to do instead.
    const tail = rt.logs.slice(-25).map((l) => l.line).join('\n');
    if (/Cannot find module|ERR_MODULE_NOT_FOUND/i.test(tail)) {
      rt.status = 'crashed';
      rt.lastError = 'Bot dependencies are missing. Run Admin → Bot Installer → Install Dependencies.';
      pushLog(rt, 'stderr', `[host] ${rt.lastError}`);
      pushLog(rt, 'stderr', '[host] Not auto-restarting: a missing module will not resolve on its own.');
      const installer = require('./installer');
      if (!installer.depsInstalled()) {
        installer.ensureDependencies((line) => pushLog(rt, 'stdout', `[deps] ${line}`)).catch(() => {});
      }
      return;
    }

    if (bot.autoRestart !== false && rt.restarts < 5) {
      rt.restarts += 1;
      const delay = Math.min(30000, 3000 * rt.restarts);
      pushLog(rt, 'stdout', `[host] Auto-restart in ${delay / 1000}s (attempt ${rt.restarts}/5)...`);
      setTimeout(() => {
        const store = require('./store');
        const fresh = store.findBotById(bot.id);
        if (fresh && fresh.status !== 'stopped' && !rt.manualStop) start(fresh);
      }, delay);
    }
  });

  return { ok: true, pid: proc.pid };
}

function stop(botId) {
  const rt = getRuntime(botId);
  if (!rt.proc) {
    rt.status = 'stopped';
    return { ok: true, already: true };
  }
  const target = rt.proc;
  rt.manualStop = true;
  rt.status = 'stopping';
  rt.restarts = 0;
  pushLog(rt, 'stdout', '[host] Stopping bot...');
  try {
    target.kill('SIGTERM');
    // Only force-kill the process we asked to stop. Without this check the
    // timer fired 8s later and killed a bot that had just been restarted.
    rt.killTimer = setTimeout(() => {
      if (rt.proc === target) {
        try {
          target.kill('SIGKILL');
        } catch (e) {
          /* ignore */
        }
      }
    }, 8000);
    if (rt.killTimer.unref) rt.killTimer.unref();
  } catch (e) {
    return { ok: false, error: e.message };
  }
  return { ok: true };
}

function restart(bot) {
  stop(bot.id);
  setTimeout(() => start(bot), 1200);
  return { ok: true };
}

function status(botId) {
  const rt = getRuntime(botId);
  return {
    status: rt.status,
    pid: rt.pid,
    startedAt: rt.startedAt,
    stoppedAt: rt.stoppedAt,
    exitCode: rt.exitCode,
    restarts: rt.restarts,
    lastError: rt.lastError,
    running: !!(rt.proc && !rt.proc.killed),
    wa: rt.wa,
    lastLogAt: rt.logs.length ? rt.logs[rt.logs.length - 1].t : null,
    resources: rt.pid ? metrics.get(rt.pid) : null,
  };
}

// Sample CPU/memory of every running bot process.
function sampleResources() {
  const pids = [];
  for (const rt of runtimes.values()) if (rt.pid && rt.proc) pids.push(rt.pid);
  metrics.tick(pids);
  return pids.length;
}

function logs(botId, limit = 200) {
  return getRuntime(botId).logs.slice(-limit);
}

function clearLogs(botId) {
  getRuntime(botId).logs = [];
}

function stopAll() {
  for (const rt of runtimes.values()) {
    if (rt.proc) {
      rt.manualStop = true;
      try {
        rt.proc.kill('SIGTERM');
      } catch (e) {
        /* ignore */
      }
    }
  }
}

/**
 * Watchdog helper: bring back a bot that should be running but is not.
 * Auto-restart gives up after 5 quick attempts, which is exactly what happens
 * when a redeploy briefly overlaps the old instance (WhatsApp rejects the
 * second connection for a few seconds). This resets the counter and tries again,
 * with an exponential back-off so a truly broken bot cannot hammer the host.
 * Returns true when a start was attempted.
 */
function revive(bot) {
  const rt = getRuntime(bot.id);
  if (rt.proc || rt.manualStop) return false;
  if (rt.status === 'starting' || rt.status === 'stopping' || rt.status === 'running') return false;
  const now = Date.now();
  rt.reviveCount = rt.reviveCount || 0;
  const wait = Math.min(15 * 60 * 1000, 60 * 1000 * Math.pow(2, Math.min(rt.reviveCount, 4)));
  if (rt.lastReviveAt && now - rt.lastReviveAt < wait) return false;
  rt.lastReviveAt = now;
  rt.reviveCount += 1;
  rt.restarts = 0;
  pushLog(rt, 'stdout', `[host] Watchdog: bot was down, starting it again (try ${rt.reviveCount}).`);
  const r = start(bot);
  return !!(r && r.ok);
}

/** A bot that has stayed up for a while earns a clean slate for the back-off. */
function markHealthy(botId) {
  const rt = getRuntime(botId);
  if (rt.proc && rt.status === 'running' && rt.startedAt && Date.now() - rt.startedAt > 5 * 60 * 1000) {
    rt.reviveCount = 0;
    rt.lastReviveAt = 0;
  }
}

function runningCount() {
  let n = 0;
  for (const rt of runtimes.values()) if (rt.proc) n += 1;
  return n;
}

module.exports = {
  revive,
  _answerAiRequest: answerAiRequest, // exported for tests
  sampleResources,
  markHealthy,
  BOT_DIR,
  start,
  stop,
  restart,
  status,
  logs,
  clearLogs,
  stopAll,
  runningCount,
  botCodeInstalled,
  sessionDirFor,
  rpc,
};
