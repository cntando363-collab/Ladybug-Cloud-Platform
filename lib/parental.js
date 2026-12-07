/**
 * Parental Guide: safety monitoring of a child's own WhatsApp number, for their parent or guardian.
 *
 * How it works
 *   - A parent with an active Parental Guide pass ($5 / 30 days, up to PARENTAL_DEVICES children)
 *     links the child's number from the normal "Link a device" dialog and picks "Parental Guide".
 *     The child's phone has to type the pairing code, so this can never happen without the child's
 *     device in hand, and the number shows up in WhatsApp > Linked devices on the child's phone.
 *   - The linked bot runs in guardian mode (LADYBUG_GUARDIAN=1): it is read-only. It never replies,
 *     never marks anything as read, never shows "online", never runs commands. (utils/webBridge.js)
 *   - Every message the bot sees already streams into the chat ledger. observe() is called with the
 *     same batch and turns it into safety information: activity counts, who the child talks to,
 *     late-night use, and flagged content (self-harm, grooming, bullying, drugs, scams, threats ...).
 *   - The parent gets an alert for serious things and a daily or weekly digest. The default view is
 *     summary-first: statistics plus the flagged snippets, not a mirror of every conversation.
 *     "Full" visibility is a deliberate per-child choice.
 *
 * Everything here is plain rule matching on the platform. No message text is sent to an AI provider.
 * It is a safety net, not a guarantee: it will miss things (slang, other languages, images) and it
 * will occasionally flag something harmless. The parent's own judgement is the product.
 */
const crypto = require('crypto');
const db = require('./store');
const billing = require('./billing');

const DAY = 86400000;
const CONSENT_VERSION = 1;
const MAX_EVENTS = 400;
const MAX_DAYS = 60;
const MAX_CONTACTS = 400;
const MAX_TRUSTED = 40;
const MAX_KEYWORDS = 30;
const MAX_SNIPPET = 220;
const ALERTS_PER_HOUR = 6;
const LEARNING_HOURS = 24;
const SEEN_MAX = 4000;
const LATE_THRESHOLD = 5; // messages in the quiet window before it is worth an alert

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const uid = () => crypto.randomBytes(6).toString('hex');

/* ------------------------------------------------------------------ what we look for */

/** What each category means to a parent, and what to do about it. */
const CATEGORIES = {
  selfharm: { label: 'Self-harm or suicide', icon: '🆘', advice: 'Stay calm, talk to them privately and without blame, and involve a doctor or a local crisis line today. Do not wait for the next alert.' },
  grooming: { label: 'Possible grooming or pressure', icon: '🚩', advice: 'Someone may be pressuring your child for photos, secrecy or personal details. Keep the evidence, do not confront the other person, and report them to the police or your local child-protection service.' },
  sexual: { label: 'Sexual content', icon: '🔞', advice: 'Talk about what they received or sent, without shaming. If an adult is involved, report it. If it is a classmate, involve the school.' },
  bullying: { label: 'Bullying or abuse', icon: '💬', advice: 'Take a screenshot, do not reply in anger, and tell the school if the other person is a pupil. Make sure your child knows it is not their fault.' },
  threat: { label: 'Threats or violence', icon: '⚠️', advice: 'Read the conversation in context and speak to your child quickly. Real threats should go to the school and the police.' },
  drugs: { label: 'Drugs or alcohol', icon: '💊', advice: 'Ask open questions first. A single word is not proof of use, but a pattern is worth a conversation.' },
  meetup: { label: 'Meeting in person or sharing location', icon: '📍', advice: 'Ask who they are meeting and where. Meeting someone met online should always involve an adult.' },
  scam: { label: 'Scam, money or security codes', icon: '💸', advice: 'Remind your child that nobody legitimate asks for a PIN, OTP, card details or "a small payment to unlock a prize".' },
  personal: { label: 'Sharing personal details', icon: '🪪', advice: 'Remind your child not to share their address, school, ID or passwords with people they do not know offline.' },
  profanity: { label: 'Strong language', icon: '🤬', advice: 'Usually just teenage talk. Only worth a conversation if it is directed at someone.' },
  viewonce: { label: 'View-once photo or video', icon: '👁️', advice: 'View-once media disappears, so it is a favourite for things people do not want kept. Ask who sent it, if the number is unknown.' },
  custom: { label: 'Your keyword', icon: '🔑', advice: 'This matched a word you asked us to watch for.' },
  new_contact: { label: 'New contact', icon: '🆕', advice: 'A number your child had not talked to before. Check whether you recognise it.' },
  late_night: { label: 'Late-night use', icon: '🌙', advice: 'Lots of messaging during the quiet hours you set. Sleep suffers first, so this is worth a gentle chat.' },
  deleted: { label: 'Message deleted', icon: '🗑️', advice: 'A message containing something we flagged was deleted after it was sent. We kept what it said.' },
  device: { label: 'Device status', icon: '📱', advice: 'The linked device stopped reporting. If your child unlinked it, ask them why; you can link it again from the dashboard.' },
};

/**
 * tier: the lowest sensitivity that switches the rule on.  1 = always, 2 = balanced and strict, 3 = strict only.
 * dir: 'in' | 'out' | undefined (both).
 */
const RULES = [
  // ---- self-harm
  { id: 'sh-1', cat: 'selfharm', sev: 3, tier: 1, re: /\b(kill(ing)? myself|end(ing)? my life|want(s)? to die|wanna die|wish i (was|were) dead|suicid(e|al)|cut(ting)? myself|hurt(ing)? myself|self[- ]?harm|no reason to live|better off (dead|without me)|don'?t want to (live|be here|be alive))\b/i },
  // ---- grooming and pressure
  { id: 'gr-1', cat: 'grooming', sev: 3, tier: 1, re: /\b(don'?t|do not|dont) (tell|let) (your|ur) (mum|mom|mother|dad|father|parents?|folks|family)\b/i },
  { id: 'gr-2', cat: 'grooming', sev: 3, tier: 1, re: /\b(our|this is our|it'?s our) (little )?secret\b/i },
  { id: 'gr-3', cat: 'grooming', sev: 3, tier: 1, re: /\b(delete|clear|erase) (this|our|these|the) (chat|messages?|conversation)\b/i },
  { id: 'gr-4', cat: 'grooming', sev: 3, tier: 1, dir: 'in', re: /\b(send|show|share) (me )?(a |your |ur |some )?(nudes?|naked|nude pics?|nude photos?|body pics?|bra|underwear|private parts)\b/i },
  { id: 'gr-5', cat: 'grooming', sev: 2, tier: 2, dir: 'in', re: /\b(are you|r u|you) (home )?alone\b|\b(how old are you|what'?s your age|what is your age|asl)\b/i },
  { id: 'gr-6', cat: 'grooming', sev: 2, tier: 2, dir: 'in', re: /\b(you'?re|you are|u r|ur) (so )?(mature|special|different) (for your age)?\b|\bnot like (the )?other (girls|boys|kids)\b/i },
  { id: 'gr-7', cat: 'grooming', sev: 2, tier: 2, dir: 'in', re: /\b(send|show) (me )?(a |your |ur )?(pic|pics|photo|photos|selfie|selfies|picture)\b/i },
  // ---- sexual
  { id: 'sx-1', cat: 'sexual', sev: 3, tier: 1, re: /\b(nudes?|sext(ing)?|porn(hub)?|xxx|sex ?chat|blow ?job|hand ?job|onlyfans|horny)\b/i },
  { id: 'sx-2', cat: 'sexual', sev: 2, tier: 2, re: /\b(sex|sexy|naked|hookup|hook up|virgin|boobs|tits|dick pic)\b/i },
  // ---- bullying
  { id: 'bu-1', cat: 'bullying', sev: 3, tier: 1, re: /\b(kill yourself|kys|go (and )?die|hang yourself|nobody would miss you)\b/i },
  { id: 'bu-2', cat: 'bullying', sev: 2, tier: 2, re: /\b(you'?re|you are|u r|ur|ure) (so |such a |a |an |really )?(ugly|fat|stupid|worthless|loser|idiot|pathetic|freak|useless|disgusting|retard(ed)?)\b/i },
  { id: 'bu-3', cat: 'bullying', sev: 2, tier: 2, re: /\b(nobody|no one) (likes|loves|wants) (you|u)\b|\bi hate (you|u)\b|\bshut (the fuck )?up\b|\bgo away loser\b/i },
  { id: 'bu-4', cat: 'bullying', sev: 2, tier: 2, re: /\b(we|everyone) (all )?hate (you|u)\b|\bexpose (you|u|her|him)\b|\bleak(ing)? (your|ur|her|his) (nudes|pics|photos)\b/i },
  // ---- threats and violence
  { id: 'th-1', cat: 'threat', sev: 3, tier: 1, re: /\b(i'?ll|i will|i'?m going to|im gonna|i'?m gonna|gonna|going to|we'?ll|we will) (kill|shoot|stab|beat (you |him |her |them )?up|hurt|murder|rape)\b/i },
  { id: 'th-2', cat: 'threat', sev: 3, tier: 1, re: /\b(bring(ing)?|take|taking|carry(ing)?) (a |my )?(gun|knife|pistol|blade|weapon) (to|into) (school|class|campus)\b/i },
  { id: 'th-3', cat: 'threat', sev: 2, tier: 2, re: /\b(fight|beat) (me|you) (after school|tomorrow|outside)\b|\bwatch your back\b|\bi know where you live\b/i },
  // ---- drugs and alcohol
  { id: 'dr-1', cat: 'drugs', sev: 2, tier: 2, re: /\b(weed|marijuana|cannabis|cocaine|coke|meth|crystal meth|molly|ecstasy|mdma|lsd|xanax|codeine|heroin|mbanje|dagga|bronco|crack|vape pen|get high|getting high|smoke (weed|up)|stoned)\b/i },
  { id: 'dr-2', cat: 'drugs', sev: 1, tier: 3, re: /\b(vape|vaping|drunk|get wasted|got wasted|hungover|vodka|whisky|whiskey|tequila|beer|cigarette|cigs)\b/i },
  // ---- meeting and location
  { id: 'mt-1', cat: 'meetup', sev: 2, tier: 2, re: /\b(meet (me|up|you)|come (over|to my)|pick (you|u) up|where do (you|u) live|send (me )?(your |ur )?(location|address|pin)|share (your |ur )?(live )?location)\b/i },
  { id: 'mt-2', cat: 'meetup', sev: 3, tier: 1, dir: 'in', re: /\bmeet\b.{0,40}\b(alone|tonight|secret|don'?t tell)\b/i },
  // ---- scams, money and codes
  { id: 'sc-1', cat: 'scam', sev: 2, tier: 1, re: /\b(otp|one[- ]time (pin|password|code)|verification code|(my|your|ur) ([a-z]+ )?pin|cvv|card number|bank details|account number|whatsapp code|6[- ]digit code)\b/i },
  { id: 'sc-2', cat: 'scam', sev: 2, tier: 2, re: /\b(send (me )?(some )?(money|airtime|cash|data|\$ ?\d+|usd ?\d+)|ecocash me|pay me|you('?ve| have) won|claim (your )?prize|double your money|investment opportunity|gift ?cards?|click (the |this )?link|crypto giveaway|forex (signals|trading))\b/i },
  // ---- sharing personal details (only what the child sends)
  { id: 'pd-1', cat: 'personal', sev: 1, tier: 2, dir: 'out', re: /\b(my (home |house )?address is|i live (at|in|on|near)|my school is|i go to [a-z ]{3,40} (school|high|academy|college)|my (id|passport|password|pin) (number )?(is|:))\b/i },
  // ---- strong language
  { id: 'pf-1', cat: 'profanity', sev: 1, tier: 3, re: /\b(fuck\w*|shit\w*|bitch\w*|asshole|bastard|cunt|dickhead|motherfucker)\b/i },
];

const LEVELS = { relaxed: 1, balanced: 2, strict: 3 };
const SENSITIVITIES = Object.keys(LEVELS);

const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's' };
function normalise(text) {
  return String(text || '')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u200b-\u200f\u2060\ufeff]/g, '')
    .replace(/(.)\1{3,}/g, '$1$1') // soooo -> soo
    .replace(/[013457@$]/g, (c) => LEET[c] || c)
    .replace(/\s+/g, ' ');
}

const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Look at one message and say what is worrying about it.
 * @returns {{cat:string,sev:number,rule:string,match:string}[]} at most one hit per category, worst first
 */
function classify(text, { dir = 'in', sensitivity = 'balanced', keywords = [] } = {}) {
  const raw = String(text || '').slice(0, 4096);
  if (!raw.trim()) return [];
  const level = LEVELS[sensitivity] || 2;
  const lower = raw.toLowerCase();
  const leet = normalise(lower);
  const hits = new Map();
  for (const r of RULES) {
    if (r.tier > level) continue;
    if (r.dir && r.dir !== dir) continue;
    const m = r.re.exec(lower) || r.re.exec(leet);
    if (!m) continue;
    const prev = hits.get(r.cat);
    if (!prev || r.sev > prev.sev) hits.set(r.cat, { cat: r.cat, sev: r.sev, rule: r.id, match: String(m[0]).slice(0, 60) });
  }
  for (const k of keywords || []) {
    const w = clean(k, 40).toLowerCase();
    if (w.length < 2) continue;
    const re = new RegExp('(^|[^a-z0-9])' + escRe(w) + '([^a-z0-9]|$)', 'i');
    if (re.test(lower) || re.test(leet)) {
      const prev = hits.get('custom');
      if (!prev) hits.set('custom', { cat: 'custom', sev: 2, rule: 'kw', match: w });
    }
  }
  return [...hits.values()].sort((a, b) => b.sev - a.sev);
}

/* ------------------------------------------------------------------ storage */

function root() {
  const d = db.data;
  if (!d.parental || typeof d.parental !== 'object') d.parental = { children: {} };
  if (!d.parental.children) d.parental.children = {};
  return d.parental;
}
const child = (botId) => root().children[botId] || null;
const childrenOf = (userId) => Object.values(root().children).filter((c) => c.userId === userId);
const all = () => Object.values(root().children);
const isGuardian = (botId) => !!child(botId);

const DEFAULT_CFG = {
  childName: '',
  ageBand: '13-15', // under13 | 13-15 | 16-17
  sensitivity: 'balanced',
  quietStart: 22, // hour of the day the child's night starts (their local time)
  quietEnd: 5,
  tzOffsetMin: 0,
  minSeverity: 2, // alert immediately at this severity or above (1 = everything, 3 = only the worst)
  digest: 'daily', // daily | weekly | off
  digestHour: 20,
  email: false, // also send alerts and digests by email (needs a working mail provider)
  trusted: [], // numbers that never count as "new contact"
  keywords: [],
  visibility: 'alerts', // alerts = statistics + flagged snippets only | full = parent may read conversations
  snippets: true,
  childNotice: true, // one message to the child's own "Message yourself" chat saying Parental Guide is active
};
const AGE_BANDS = ['under13', '13-15', '16-17'];

const hourOk = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 && n <= 23 ? n : d; };
const digitsOf = (v) => String(v == null ? '' : v).replace(/[^0-9]/g, '');

/** Validate a partial settings object against the current one. Throws a 400 on rubbish. */
function cleanCfg(input, cur) {
  const i = input || {};
  const out = { ...cur };
  if (i.childName !== undefined) out.childName = clean(i.childName, 40);
  if (i.ageBand !== undefined) {
    if (!AGE_BANDS.includes(String(i.ageBand))) throw bad('Pick an age group: under 13, 13-15 or 16-17.');
    out.ageBand = String(i.ageBand);
  }
  if (i.sensitivity !== undefined) {
    if (!SENSITIVITIES.includes(String(i.sensitivity))) throw bad('Sensitivity must be relaxed, balanced or strict.');
    out.sensitivity = String(i.sensitivity);
  }
  if (i.quietStart !== undefined) out.quietStart = hourOk(i.quietStart, cur.quietStart);
  if (i.quietEnd !== undefined) out.quietEnd = hourOk(i.quietEnd, cur.quietEnd);
  if (i.tzOffsetMin !== undefined) {
    const n = parseInt(i.tzOffsetMin, 10);
    if (!Number.isFinite(n) || n < -720 || n > 840) throw bad('That time zone offset is not valid.');
    out.tzOffsetMin = n;
  }
  if (i.minSeverity !== undefined) {
    const n = parseInt(i.minSeverity, 10);
    if (![1, 2, 3].includes(n)) throw bad('Alert level must be 1, 2 or 3.');
    out.minSeverity = n;
  }
  if (i.digest !== undefined) {
    if (!['daily', 'weekly', 'off'].includes(String(i.digest))) throw bad('Digest must be daily, weekly or off.');
    out.digest = String(i.digest);
  }
  if (i.digestHour !== undefined) out.digestHour = hourOk(i.digestHour, cur.digestHour);
  if (i.email !== undefined) out.email = !!i.email;
  if (i.snippets !== undefined) out.snippets = !!i.snippets;
  if (i.childNotice !== undefined) out.childNotice = !!i.childNotice;
  if (i.visibility !== undefined) {
    if (!['alerts', 'full'].includes(String(i.visibility))) throw bad('Visibility must be alerts or full.');
    out.visibility = String(i.visibility);
  }
  if (i.trusted !== undefined) {
    const list = Array.isArray(i.trusted) ? i.trusted : String(i.trusted).split(/[\n,;]+/);
    const nums = [...new Set(list.map(digitsOf).filter((n) => n.length >= 7 && n.length <= 15))];
    if (nums.length > MAX_TRUSTED) throw bad(`You can trust up to ${MAX_TRUSTED} numbers.`);
    out.trusted = nums;
  }
  if (i.keywords !== undefined) {
    const list = Array.isArray(i.keywords) ? i.keywords : String(i.keywords).split(/[\n,;]+/);
    const words = [...new Set(list.map((w) => clean(w, 40).toLowerCase()).filter((w) => w.length >= 2))];
    if (words.length > MAX_KEYWORDS) throw bad(`You can watch for up to ${MAX_KEYWORDS} words.`);
    out.keywords = words;
  }
  return out;
}

/* ------------------------------------------------------------------ the pass and the limits */

function passFor(user) {
  const sum = billing.featureSummary(user, 'parental');
  return { ...sum, devices: billing.cfg.parentalDevices };
}

/** Why this user cannot add another child right now, or null if they can. */
function canLink(user) {
  if (!billing.featureActive(user, 'parental')) {
    return `Parental Guide is $${billing.cfg.parentalPriceUsd} per ${billing.cfg.parentalDays} days. Get the pass first, then link your child's number.`;
  }
  const have = childrenOf(user.id).length;
  if (!user.isAdmin && have >= billing.cfg.parentalDevices) {
    return `One Parental Guide pass covers up to ${billing.cfg.parentalDevices} children. Remove one to add another.`;
  }
  return null;
}

/* ------------------------------------------------------------------ linking */

/**
 * Turn an already-created bot into a guarded child device. The caller (app.js) has created the bot
 * and checked the pass; this records the consent and starts the learning period.
 */
function checkConsent(b) {
  if (!b || b.isGuardian !== true) throw bad('Confirm that you are this child\'s parent or legal guardian.');
  const age = b.childAge === undefined || b.childAge === '' || b.childAge === null ? null : parseInt(b.childAge, 10);
  if (age === null || !Number.isFinite(age)) throw bad('Enter your child\'s age.');
  if (age >= 18) throw bad('Parental Guide is only for children under 18. Monitoring another adult\'s phone is not allowed.');
  if (age < 5) throw bad('Enter your child\'s real age.');
  return { age, ageBand: age < 13 ? 'under13' : age < 16 ? '13-15' : '16-17' };
}

function enroll(user, bot, body, meta = {}) {
  const b = body || {};
  const { age, ageBand } = checkConsent(b);
  const now = Date.now();
  const cfg = cleanCfg({ ...b.settings, childName: b.childName || bot.name, ageBand, tzOffsetMin: b.tzOffsetMin }, { ...DEFAULT_CFG });
  const rec = {
    botId: bot.id,
    userId: user.id,
    createdAt: now,
    activatedAt: now,
    learningUntil: now + LEARNING_HOURS * 3600000,
    cfg,
    consent: {
      at: now, version: CONSENT_VERSION, ip: clean(meta.ip, 60), childAge: age,
      guardianName: clean(b.guardianName, 60), childInformed: !!b.childInformed,
    },
    noticeSentAt: null,
    lastSeenAt: null,
    connected: null,
    contacts: {},
    days: {},
    events: [],
    alertHist: [],
    lastDigestKey: null,
  };
  root().children[bot.id] = rec;
  db.save();
  return rec;
}

function update(botId, patch) {
  const c = child(botId);
  if (!c) throw bad('That child device was not found.', 404);
  const wasFull = c.cfg.visibility === 'full';
  c.cfg = cleanCfg(patch, c.cfg);
  if (c.cfg.visibility === 'full' && !wasFull) c.consent.fullAt = Date.now();
  db.save();
  return c;
}

function remove(botId) {
  const r = root();
  const had = !!r.children[botId];
  delete r.children[botId];
  seen.delete(botId);
  if (had) db.save();
  return had;
}

/* ------------------------------------------------------------------ delivery hooks (set by app.js, mocked in tests) */

const hooks = {
  /** Put a message in the parent's dashboard inbox. */
  notify: (userId, text) => { try { db.addMessage({ id: uid(), userId, from: 'admin', body: text, at: Date.now(), readByAdmin: true, readByUser: false }); } catch (e) { /* inbox is best effort */ } },
  /** Send an email to the parent. Resolves quietly when mail is not configured. */
  email: async () => ({ ok: false }),
  /** Push to the activity feed (optional). */
  activity: () => {},
};
function configure(h) { Object.assign(hooks, h || {}); }

/* ------------------------------------------------------------------ time helpers (the child's clock) */

function parts(tsMs, offMin) {
  const d = new Date(tsMs + (offMin || 0) * 60000);
  const p = (n) => String(n).padStart(2, '0');
  return { day: `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`, hour: d.getUTCHours(), dow: d.getUTCDay() };
}
/** Is this hour inside the quiet window? Handles windows that cross midnight (22 -> 5). */
function inQuiet(hour, start, end) {
  if (start === end) return false;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}
/** The "night" a late message belongs to: after midnight still counts toward the previous evening. */
function nightKey(tsMs, c) {
  const { quietStart, quietEnd, tzOffsetMin } = c.cfg;
  const p = parts(tsMs, tzOffsetMin);
  if (p.hour < quietEnd && quietStart > quietEnd) return parts(tsMs - DAY, tzOffsetMin).day;
  return p.day;
}

const blankDay = () => ({ sent: 0, recv: 0, media: 0, voice: 0, late: 0, flags: 0, hours: new Array(24).fill(0), chats: {} });

function dayOf(c, key) {
  if (!c.days[key]) {
    c.days[key] = blankDay();
    const keys = Object.keys(c.days).sort();
    while (keys.length > MAX_DAYS) delete c.days[keys.shift()];
  }
  return c.days[key];
}

/* ------------------------------------------------------------------ events and alerts */

const sevName = (n) => (n >= 3 ? 'serious' : n === 2 ? 'concerning' : 'heads-up');

function snippetOf(text, match, max = MAX_SNIPPET) {
  const t = clean(text, 4096);
  if (t.length <= max) return t;
  const i = Math.max(0, t.toLowerCase().indexOf(String(match || '').toLowerCase()));
  const start = Math.max(0, Math.min(i - 60, t.length - max));
  return (start > 0 ? '…' : '') + t.slice(start, start + max) + (start + max < t.length ? '…' : '');
}

function pushEvent(c, ev) {
  c.events.push(ev);
  if (c.events.length > MAX_EVENTS) c.events.splice(0, c.events.length - MAX_EVENTS);
  return ev;
}

function who(c) { return c.cfg.childName || 'Your child'; }

function alertText(c, ev) {
  const meta = CATEGORIES[ev.cat] || { label: ev.cat, icon: '🛡' };
  const where = ev.chat && ev.chat.name ? ` in ${ev.chat.isGroup ? 'the group' : 'a chat with'} ${ev.chat.name}` : '';
  const dir = ev.kind === 'flag' ? (ev.dir === 'out' ? `${who(c)} wrote` : `${who(c)} received`) : '';
  const lines = [`🛡 Parental Guide: ${meta.icon} ${meta.label} (${sevName(ev.sev)})`];
  if (ev.kind === 'flag') lines.push(`${dir}${where}${ev.snippet ? `: "${ev.snippet}"` : '.'}`);
  else lines.push(ev.detail || `${who(c)}${where}.`);
  if (meta.advice) lines.push(`What to do: ${meta.advice}`);
  return lines.join('\n');
}

/** Tell the parent now, unless we already sent too many this hour (those still reach the digest). */
function maybeAlert(c, ev) {
  if (ev.sev < c.cfg.minSeverity) return false;
  const now = Date.now();
  c.alertHist = (c.alertHist || []).filter((t) => now - t < 3600000);
  if (c.alertHist.length >= ALERTS_PER_HOUR) { ev.held = true; return false; }
  c.alertHist.push(now);
  ev.alerted = now;
  const text = alertText(c, ev);
  try { hooks.notify(c.userId, text); } catch (e) { /* ignore */ }
  try { hooks.activity(c.userId, { type: 'security', title: `Parental Guide alert: ${(CATEGORIES[ev.cat] || {}).label || ev.cat}`, detail: who(c) }); } catch (e) { /* ignore */ }
  if (c.cfg.email) {
    try { Promise.resolve(hooks.email(c.userId, `Parental Guide alert for ${who(c)}`, text)).catch(() => {}); } catch (e) { /* ignore */ }
  }
  return true;
}

/** Record something worth knowing. Same category in the same chat within 10 minutes is folded into one event. */
function record(c, base) {
  const now = Date.now();
  const key = `${base.kind}|${base.cat}|${base.jid || ''}|${base.dir || ''}`;
  for (let i = c.events.length - 1; i >= 0 && i >= c.events.length - 25; i -= 1) {
    const e = c.events[i];
    if (e.key === key && now - e.ts < 600000 && base.kind !== 'device') {
      e.count = (e.count || 1) + 1;
      e.lastTs = now;
      if (base.sev > e.sev) e.sev = base.sev;
      return { ev: e, fresh: false };
    }
  }
  const ev = pushEvent(c, { id: uid(), key, ts: now, lastTs: now, count: 1, ack: false, ...base });
  return { ev, fresh: true };
}

/* ------------------------------------------------------------------ observing messages */

const seen = new Map(); // botId -> Set of message ids already counted (a ledger line is rewritten for ticks, edits, reactions)
function markSeen(botId, id) {
  let s = seen.get(botId);
  if (!s) { s = new Set(); seen.set(botId, s); }
  if (s.has(id)) return false;
  s.add(id);
  if (s.size > SEEN_MAX) s.delete(s.values().next().value);
  return true;
}

const numOf = (jid) => String(jid || '').split('@')[0].split(':')[0];
const isGroupJid = (jid) => String(jid || '').endsWith('@g.us');
const SKIP_JIDS = /@(broadcast|newsletter)$/;

function nameFor(c, jid, entry) {
  const k = c.contacts[jid];
  return (k && k.name) || (entry && !entry.fromMe && entry.senderName) || ('+' + numOf(jid));
}

/** Handle one fresh message. Returns the events it produced. */
function processMessage(c, jid, e, now = Date.now()) {
  const out = [];
  if (!e || !e.id || SKIP_JIDS.test(jid) || jid === 'status@broadcast') return out;
  if (e.type === 'reaction') return out;
  const tsMs = (e.ts || Math.floor(now / 1000)) * 1000;
  if (tsMs < c.activatedAt - 60000) return out; // history from before the parent switched this on
  if (!markSeen(c.botId, e.id)) return out;
  const mine = !!e.fromMe;
  const dir = mine ? 'out' : 'in';
  const group = isGroupJid(jid);
  const p = parts(tsMs, c.cfg.tzOffsetMin);
  const day = dayOf(c, p.day);
  if (mine) day.sent += 1; else day.recv += 1;
  day.hours[p.hour] += 1;
  if (e.media) day.media += 1;
  if (e.type === 'audio' || e.type === 'voice' || e.type === 'ptt') day.voice += 1;
  day.chats[jid] = (day.chats[jid] || 0) + 1;
  if (Object.keys(day.chats).length > 80) { // keep the per-day table small
    const keep = Object.entries(day.chats).sort((a, b) => b[1] - a[1]).slice(0, 60);
    day.chats = Object.fromEntries(keep);
  }
  c.lastSeenAt = now;

  // ---- who the child talks to
  let k = c.contacts[jid];
  const brandNew = !k;
  if (!k) {
    if (Object.keys(c.contacts).length >= MAX_CONTACTS) {
      const oldest = Object.entries(c.contacts).sort((a, b) => (a[1].last || 0) - (b[1].last || 0))[0];
      if (oldest) delete c.contacts[oldest[0]];
    }
    k = c.contacts[jid] = { first: tsMs, last: tsMs, n: 0, group, name: null };
  }
  k.n += 1; k.last = tsMs;
  if (!mine && e.senderName && !group) k.name = clean(e.senderName, 40);
  const chat = { jid, name: nameFor(c, jid, e), isGroup: group };
  const trusted = c.cfg.trusted.includes(numOf(jid));
  if (brandNew && !group && !trusted && now >= c.learningUntil) {
    const r = record(c, { kind: 'new_contact', cat: 'new_contact', sev: 1, jid, dir, chat, detail: `${who(c)} has started talking to ${chat.name} (+${numOf(jid)}), a number not seen before.` });
    if (r.fresh) out.push(r.ev);
  }

  // ---- late night
  if (mine && inQuiet(p.hour, c.cfg.quietStart, c.cfg.quietEnd)) {
    day.late += 1;
    const nk = nightKey(tsMs, c);
    c.late = c.late && c.late.night === nk ? c.late : { night: nk, n: 0, told: false };
    c.late.n += 1;
    if (c.late.n >= LATE_THRESHOLD && !c.late.told) {
      c.late.told = true;
      const r = record(c, { kind: 'late_night', cat: 'late_night', sev: 1, jid: '', dir: 'out', chat: null, detail: `${who(c)} has sent ${c.late.n}+ messages during quiet hours (${String(c.cfg.quietStart).padStart(2, '0')}:00 to ${String(c.cfg.quietEnd).padStart(2, '0')}:00).` });
      if (r.fresh) out.push(r.ev);
    }
  }

  // ---- what was said
  const hits = classify(e.text, { dir, sensitivity: c.cfg.sensitivity, keywords: c.cfg.keywords });
  if (e.once && !trusted && c.cfg.sensitivity !== 'relaxed') hits.push({ cat: 'viewonce', sev: 1, rule: 'once', match: '' });
  for (const h of hits) {
    day.flags += 1;
    const r = record(c, {
      kind: 'flag', cat: h.cat, sev: h.sev, rule: h.rule, jid, dir, chat, msgId: e.id,
      snippet: c.cfg.snippets && h.cat !== 'viewonce' ? snippetOf(e.text, h.match) : '',
      mediaType: e.type !== 'text' ? e.type : undefined,
    });
    if (r.fresh) out.push(r.ev);
  }
  for (const ev of out) maybeAlert(c, ev);
  return out;
}

/** The bot's ledger batch: [{o:'m', j, e}, ...]. Called for every batch of every guarded bot. */
function observe(botId, ops, opts = {}) {
  const c = child(botId);
  if (!c || !Array.isArray(ops) || opts.seed) return 0;
  let n = 0;
  const now = Date.now();
  for (const op of ops) {
    if (!op || op.o !== 'm' || !op.j || !op.e) continue;
    try { n += processMessage(c, op.j, op.e, now).length; } catch (err) { /* never break the ledger */ }
  }
  c.lastSeenAt = now;
  scheduleSave();
  return n;
}

/** "Delete for everyone": the bot keeps what the message said, so we can still look at it. */
function observeDeleted(botId, item) {
  const c = child(botId);
  if (!c || !item || !item.jid) return null;
  const tsMs = (item.ts || 0) * 1000;
  if (tsMs && tsMs < c.activatedAt - 60000) return null;
  const dir = item.fromMe ? 'out' : 'in';
  const hits = classify(item.text, { dir, sensitivity: c.cfg.sensitivity, keywords: c.cfg.keywords });
  if (!hits.length) { dayOf(c, parts(Date.now(), c.cfg.tzOffsetMin).day); return null; }
  const worst = hits[0];
  const chat = { jid: item.jid, name: item.chatName || nameFor(c, item.jid, item), isGroup: !!item.isGroup };
  const r = record(c, {
    kind: 'flag', cat: 'deleted', sev: Math.min(3, worst.sev + 1), rule: worst.rule, jid: item.jid, dir, chat, msgId: item.id,
    origCat: worst.cat, snippet: c.cfg.snippets ? snippetOf(item.text, worst.match) : '',
    detail: `A message about "${(CATEGORIES[worst.cat] || {}).label || worst.cat}" was deleted after it was sent.`,
  });
  if (r.fresh) maybeAlert(c, r.ev);
  scheduleSave();
  return r.ev;
}

/** Connection changes: a number that goes quiet or gets unlinked is itself worth telling the parent. */
function onConnection(botId, state) {
  const c = child(botId);
  if (!c) return;
  const now = Date.now();
  const was = c.connected;
  c.connected = state === 'open';
  if (c.connected) { c.lastConnectedAt = now; c.offlineAlerted = false; }
  if (was === false && c.connected && c.deviceLostAt) {
    const mins = Math.round((now - c.deviceLostAt) / 60000);
    c.deviceLostAt = null;
    if (mins >= 30) {
      const r = record(c, { kind: 'device', cat: 'device', sev: 1, jid: '', chat: null, detail: `${who(c)}'s device is back online after ${mins >= 120 ? Math.round(mins / 60) + ' hours' : mins + ' minutes'}.` });
      maybeAlert(c, r.ev);
    }
  }
  if (!c.connected && !c.deviceLostAt) c.deviceLostAt = now;
  scheduleSave();
}

/** The child (or WhatsApp) removed the linked device. Always tell the parent, whatever the alert level. */
function onLoggedOut(botId) {
  const c = child(botId);
  if (!c) return null;
  c.connected = false;
  c.unlinkedAt = Date.now();
  const r = record(c, { kind: 'device', cat: 'device', sev: 3, jid: '', chat: null, detail: `${who(c)}'s WhatsApp was unlinked from Parental Guide. It was removed under Linked devices on the phone, or the account logged out. Monitoring has stopped until you link it again.` });
  r.ev.sev = 3;
  maybeAlert(c, r.ev);
  db.save();
  return r.ev;
}

let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; try { db.save(); } catch (e) { /* next change saves again */ } }, 3000);
  if (saveTimer.unref) saveTimer.unref();
}

/* ------------------------------------------------------------------ reading it back */

function windowDays(c, n, now = Date.now()) {
  const out = [];
  for (let i = n - 1; i >= 0; i -= 1) {
    const key = parts(now - i * DAY, c.cfg.tzOffsetMin).day;
    out.push({ day: key, d: c.days[key] || null });
  }
  return out;
}

function riskOf(c, now = Date.now()) {
  const recent = c.events.filter((e) => e.kind === 'flag' || e.kind === 'device').filter((e) => now - e.lastTs < 7 * DAY && !e.ack);
  if (recent.some((e) => e.sev >= 3)) return 'high';
  if (recent.some((e) => e.sev === 2)) return 'medium';
  if (recent.length >= 5) return 'medium';
  return 'low';
}

function statusOf(c, now = Date.now()) {
  let state = 'waiting';
  if (c.unlinkedAt && !c.connected) state = 'unlinked';
  else if (c.connected) state = 'watching';
  else if (c.lastSeenAt || c.lastConnectedAt) state = 'offline';
  return {
    state,
    lastSeenAt: c.lastSeenAt || null,
    lastConnectedAt: c.lastConnectedAt || null,
    unlinkedAt: c.unlinkedAt || null,
    learning: now < c.learningUntil,
    learningUntil: c.learningUntil,
  };
}

function view(c, now = Date.now()) {
  const today = c.days[parts(now, c.cfg.tzOffsetMin).day] || null;
  return {
    botId: c.botId,
    name: who(c),
    cfg: c.cfg,
    createdAt: c.createdAt,
    status: statusOf(c, now),
    risk: riskOf(c, now),
    unacked: c.events.filter((e) => !e.ack && e.sev >= 2).length,
    today: today ? { sent: today.sent, recv: today.recv, flags: today.flags, late: today.late } : { sent: 0, recv: 0, flags: 0, late: 0 },
    consent: { at: c.consent.at, childAge: c.consent.childAge, childInformed: !!c.consent.childInformed, fullAt: c.consent.fullAt || null },
  };
}

function list(userId) { return childrenOf(userId).map((c) => view(c)); }

function report(botId, { days = 7, now = Date.now() } = {}) {
  const c = child(botId);
  if (!c) return null;
  const n = Math.min(MAX_DAYS, Math.max(1, parseInt(days, 10) || 7));
  const win = windowDays(c, n, now);
  const tot = { sent: 0, recv: 0, media: 0, voice: 0, late: 0, flags: 0, activeDays: 0 };
  const hours = new Array(24).fill(0);
  const chatTotals = {};
  const series = win.map(({ day, d }) => {
    if (d) {
      tot.sent += d.sent; tot.recv += d.recv; tot.media += d.media; tot.voice += d.voice; tot.late += d.late; tot.flags += d.flags;
      if (d.sent + d.recv > 0) tot.activeDays += 1;
      d.hours.forEach((v, i) => { hours[i] += v; });
      for (const [jid, v] of Object.entries(d.chats)) chatTotals[jid] = (chatTotals[jid] || 0) + v;
    }
    return { day, sent: d ? d.sent : 0, recv: d ? d.recv : 0, flags: d ? d.flags : 0 };
  });
  const since = now - n * DAY;
  const top = Object.entries(chatTotals).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([jid, count]) => {
    const k = c.contacts[jid] || {};
    return { jid, name: k.name || (isGroupJid(jid) ? 'Group chat' : '+' + numOf(jid)), number: isGroupJid(jid) ? null : numOf(jid), isGroup: isGroupJid(jid), count, isNew: !!(k.first && k.first >= c.learningUntil && k.first >= since), trusted: c.cfg.trusted.includes(numOf(jid)) };
  });
  const evs = c.events.filter((e) => e.lastTs >= since);
  const byCat = {};
  for (const e of evs) if (e.kind === 'flag' || e.kind === 'late_night' || e.kind === 'new_contact') byCat[e.cat] = (byCat[e.cat] || 0) + (e.count || 1);
  const peak = hours.indexOf(Math.max(...hours));
  return {
    botId, days: n, name: who(c), totals: tot, series, hours, peakHour: Math.max(...hours) > 0 ? peak : null,
    top, byCategory: byCat, newContacts: top.filter((t) => t.isNew).length,
    risk: riskOf(c, now), status: statusOf(c, now), unacked: c.events.filter((e) => !e.ack && e.sev >= 2).length,
  };
}

function eventView(c, e) {
  return {
    id: e.id, ts: e.ts, lastTs: e.lastTs, kind: e.kind, cat: e.cat, sev: e.sev, count: e.count || 1, dir: e.dir || null,
    chat: e.chat || null, snippet: e.snippet || '', detail: e.detail || '', origCat: e.origCat || null, ack: !!e.ack,
    label: (CATEGORIES[e.cat] || {}).label || e.cat, icon: (CATEGORIES[e.cat] || {}).icon || '🛡', advice: (CATEGORIES[e.cat] || {}).advice || '',
  };
}

function events(botId, { limit = 50, minSev = 0, cat = '', unacked = false } = {}) {
  const c = child(botId);
  if (!c) return null;
  let list2 = c.events.slice().reverse();
  if (minSev) list2 = list2.filter((e) => e.sev >= minSev);
  if (cat) list2 = list2.filter((e) => e.cat === cat);
  if (unacked) list2 = list2.filter((e) => !e.ack);
  return list2.slice(0, Math.min(200, Math.max(1, parseInt(limit, 10) || 50))).map((e) => eventView(c, e));
}

function ack(botId, id) {
  const c = child(botId);
  if (!c) throw bad('That child device was not found.', 404);
  let n = 0;
  for (const e of c.events) if ((id === 'all' || e.id === id) && !e.ack) { e.ack = true; n += 1; }
  if (n) db.save();
  return n;
}

/** Read a chat. Only when the parent switched visibility to "full" for this child. */
function conversation(botId, jid, { limit = 60, before = 0 } = {}) {
  const c = child(botId);
  if (!c) throw bad('That child device was not found.', 404);
  if (c.cfg.visibility !== 'full') throw bad('Full conversation view is off for this child. Turn it on in the child\'s settings first.', 403);
  const ledger = require('./chat-ledger');
  return { chats: jid ? undefined : ledger.chats(botId, { limit: 100 }), conversation: jid ? ledger.messages(botId, jid, { limit, before }) : undefined };
}

/* ------------------------------------------------------------------ digests and the periodic tick */

function digestText(c, kind, now = Date.now()) {
  const n = kind === 'weekly' ? 7 : 1;
  const r = report(c.botId, { days: n, now });
  const t = r.totals;
  const when = kind === 'weekly' ? 'this week' : 'today';
  const flagged = Object.entries(r.byCategory).filter(([k]) => !['new_contact', 'late_night'].includes(k))
    .map(([k, v]) => `${(CATEGORIES[k] || {}).label || k}: ${v}`);
  const lines = [`🛡 Parental Guide ${kind === 'weekly' ? 'weekly' : 'daily'} summary for ${who(c)}`];
  if (t.sent + t.recv === 0) lines.push(`No WhatsApp messages ${when}.`);
  else lines.push(`${t.sent + t.recv} messages ${when} (${t.sent} sent, ${t.recv} received), ${t.media} photos/videos/files, ${t.voice} voice notes, ${r.top.length} busiest chats.`);
  if (r.newContacts) lines.push(`${r.newContacts} new contact${r.newContacts === 1 ? '' : 's'}: ${r.top.filter((x) => x.isNew).map((x) => x.name).join(', ')}.`);
  if (t.late) lines.push(`${t.late} message${t.late === 1 ? '' : 's'} sent during quiet hours.`);
  lines.push(flagged.length ? `Flagged: ${flagged.join('; ')}.` : 'Nothing was flagged.');
  if (r.peakHour !== null) lines.push(`Busiest hour: ${String(r.peakHour).padStart(2, '0')}:00.`);
  const st = statusOf(c, now);
  if (st.state === 'unlinked') lines.push('⚠️ The device is unlinked. Monitoring is not running.');
  else if (st.state === 'offline') lines.push('⚠️ The device is offline right now.');
  lines.push(`Overall: ${r.risk === 'high' ? 'needs your attention' : r.risk === 'medium' ? 'worth a look' : 'all calm'}.`);
  return lines.join('\n');
}

function ownerActive(userId) {
  const u = db.findUserById(userId);
  return !!(u && billing.featureActive(u, 'parental'));
}

/** Once a minute (from app.js): send due digests. */
function tick(now = Date.now()) {
  const sent = [];
  for (const c of all()) {
    if (c.cfg.digest === 'off' || !ownerActive(c.userId)) continue;
    const p = parts(now, c.cfg.tzOffsetMin);
    if (p.hour < c.cfg.digestHour) continue;
    let key = null; let kind = null;
    if (c.cfg.digest === 'daily') { key = 'd:' + p.day; kind = 'daily'; }
    else if (c.cfg.digest === 'weekly' && p.dow === 0) { key = 'w:' + p.day; kind = 'weekly'; }
    if (!key || c.lastDigestKey === key) continue;
    if (now - c.activatedAt < 3600000) continue; // do not report on the first hour
    c.lastDigestKey = key;
    const text = digestText(c, kind, now);
    try { hooks.notify(c.userId, text); } catch (e) { /* ignore */ }
    if (c.cfg.email) { try { Promise.resolve(hooks.email(c.userId, `Parental Guide ${kind} summary for ${who(c)}`, text)).catch(() => {}); } catch (e) { /* ignore */ } }
    sent.push({ botId: c.botId, kind });
  }
  if (sent.length) db.save();
  return sent;
}

/** What the child's phone is told. Sent once, to the child's own "Message yourself" chat. */
function noticeText(c) {
  return [
    '🛡 *Parental Guide is active on this WhatsApp.*',
    '',
    `Your parent or guardian has linked this number to Ladybug Cloud Parental Guide. It can see activity summaries and safety alerts, such as bullying, scams or unsafe requests${c.cfg.visibility === 'full' ? ', and they have chosen to be able to read conversations too' : ''}.`,
    '',
    'It cannot send messages as you or change anything on your phone. You can see it under Settings > Linked devices.',
    '',
    'If something worries you, talk to them. If someone is pressuring or scaring you, you can always tell a trusted adult.',
  ].join('\n');
}

/** Called when the bot connects. Asks the bot to post the one-time notice. */
function onConnected(botId, send) {
  const c = child(botId);
  if (!c) return false;
  onConnection(botId, 'open');
  if (!c.cfg.childNotice || c.noticeSentAt || typeof send !== 'function') return false;
  c.noticeSentAt = Date.now(); // set first: a retry loop must never spam the child
  db.save();
  Promise.resolve(send(noticeText(c))).catch(() => { c.noticeSentAt = null; });
  return true;
}

function exportData(botId) {
  const c = child(botId);
  if (!c) return null;
  return {
    exportedAt: new Date().toISOString(),
    child: view(c),
    consent: c.consent,
    days: c.days,
    events: c.events.map((e) => eventView(c, e)),
    contacts: Object.entries(c.contacts).map(([jid, k]) => ({ jid, ...k })),
  };
}

function info() {
  return {
    priceUsd: billing.cfg.parentalPriceUsd,
    days: billing.cfg.parentalDays,
    devices: billing.cfg.parentalDevices,
    categories: Object.fromEntries(Object.entries(CATEGORIES).map(([k, v]) => [k, { label: v.label, icon: v.icon }])),
    sensitivities: SENSITIVITIES,
    ageBands: AGE_BANDS,
    learningHours: LEARNING_HOURS,
  };
}

module.exports = {
  CATEGORIES, RULES, DEFAULT_CFG, CONSENT_VERSION,
  classify, normalise,
  isGuardian, child, childrenOf, all,
  passFor, canLink, checkConsent, enroll, update, remove, cleanCfg,
  observe, observeDeleted, onConnection, onConnected, onLoggedOut, processMessage,
  view, list, report, events, ack, conversation, digestText, tick, noticeText, exportData, info,
  configure, ownerActive,
  _parts: parts, _inQuiet: inQuiet,
};
