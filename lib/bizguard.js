/**
 * Business Guard: read-only monitoring of a COMPANY-OWNED WhatsApp line for its owner.
 *
 * What it is for
 *   - Revenue: customers who wrote and nobody answered, how fast the team replies, quotes that went
 *     quiet and need a follow-up.
 *   - Safety: card numbers, OTPs and passwords being sent, supplier bank-detail fraud, abuse,
 *     legal threats, staff moving customers to a personal number.
 *
 * How it works (same plumbing as Parental Guide, see lib/parental.js)
 *   - The owner links the line from the Business Guard page. Whoever holds the phone types the pairing
 *     code, so it can never be linked without the phone in hand, and it shows under
 *     WhatsApp > Linked devices.
 *   - The linked bot runs in guardian mode (LADYBUG_GUARDIAN=1): it is read-only. It never replies,
 *     never marks anything read, never shows "online", never runs commands.
 *   - The owner must confirm the line is business-owned and that staff who use it have been told. The
 *     line itself receives a one-time notice in its own "Message yourself" chat.
 *   - Nothing is sent to an AI provider: this is plain rule matching and arithmetic on the platform.
 *   - There is deliberately no "read every conversation" mode. The owner sees statistics, the lead board
 *     and flagged snippets (card numbers and codes are masked before they are stored).
 *
 * It is a safety net, not a guarantee: it misses slang, other languages and images, and it will flag
 * harmless things now and then. Monitoring staff is regulated differently in every country, so the
 * owner is responsible for having a lawful basis and for telling their people.
 */
const crypto = require('crypto');
const db = require('./store');
const billing = require('./billing');

const DAY = 86400000;
const CONSENT_VERSION = 1;
const MAX_EVENTS = 600;
const MAX_DAYS = 90;
const MAX_CHATS = 500;
const MAX_KEYWORDS = 30;
const MAX_SNIPPET = 200;
const ALERTS_PER_HOUR = 8;
const SEEN_MAX = 6000;
const FOLLOWUP_MAX_DAYS = 7;

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const uid = () => crypto.randomBytes(6).toString('hex');
const pad = (n) => String(n).padStart(2, '0');

/* ------------------------------------------------------------------ what we look for */

const CATEGORIES = {
  leak: { label: 'Sensitive data shared', icon: '🔐', advice: 'A card number, PIN, OTP or password was sent in chat. Ask the customer or colleague to delete it, never repeat it, and rotate it if it belongs to your business.' },
  fraud: { label: 'Possible fraud or scam', icon: '🚨', advice: 'Requests to change bank details or pay urgently are the classic supplier-fraud pattern. Confirm by phoning a number you already had, never the one in the chat.' },
  abuse: { label: 'Abuse or rude language', icon: '🤬', advice: 'Read the exchange in context. Staff abuse needs a conversation; a rude customer may need a firm, polite template reply.' },
  complaint: { label: 'Complaint or refund demand', icon: '😠', advice: 'Reply fast and personally. An unanswered complaint is what turns into a public review or a chargeback.' },
  legal: { label: 'Legal or consumer-authority threat', icon: '⚖️', advice: 'Do not argue in chat. Keep the thread, involve the owner or your lawyer, and answer in writing once you have the facts.' },
  conduct: { label: 'Off-platform or unusual conduct', icon: '🕵️', advice: 'A team member is moving a customer to a personal number or asking for payment outside the business. Check what the customer was promised.' },
  competitor: { label: 'Competitor or price comparison', icon: '🏁', advice: 'A customer is comparing you. Reply with value, not just price, while they are still deciding.' },
  watch: { label: 'Your keyword', icon: '🔑', advice: 'This matched a word you asked us to watch for.' },
  missed_lead: { label: 'Customer waiting for a reply', icon: '⏰', advice: 'A customer who asked about price, stock or booking has not had an answer within your reply target. Answer now.' },
  unanswered: { label: 'Chat left unanswered', icon: '💤', advice: 'Someone wrote and nobody replied within your reply target.' },
  followup: { label: 'Quote needs a follow-up', icon: '🔔', advice: 'You sent a price and the customer went quiet. A short, friendly follow-up often closes it.' },
  off_hours: { label: 'Messages outside business hours', icon: '🌙', advice: 'The line was busy outside your set hours. Fine for sales, worth a look if it is private chat.' },
  deleted: { label: 'Message deleted', icon: '🗑️', advice: 'A message containing something we flagged was deleted after it was sent. We kept what it said.' },
  device: { label: 'Line status', icon: '📱', advice: 'The linked line stopped reporting. If it was unlinked on the phone, ask why and link it again.' },
};

/**
 * tier: 1 = always, 2 = balanced and strict, 3 = strict only.   dir: 'in' | 'out' | undefined (both)
 * mask: hide the matched digits/words before the snippet is stored.
 */
const RULES = [
  // ---- data leaks
  { id: 'lk-1', cat: 'leak', sev: 3, tier: 1, mask: true, re: /\b(my |the |your )?(pin|otp|cvv|cvc|one[- ]time (pin|code|password)|verification code|security code)( is|:| =)? ?\d{3,8}\b/i },
  { id: 'lk-2', cat: 'leak', sev: 3, tier: 1, mask: true, re: /\b(my |the |your )?password( is|:| =) ?\S{4,}/i },
  { id: 'lk-3', cat: 'leak', sev: 3, tier: 1, mask: true, re: /\b(?:\d[ -]?){13,19}\b/ , luhn: true },
  { id: 'lk-4', cat: 'leak', sev: 2, tier: 2, mask: true, re: /\b(iban|swift|sort code|routing number|account (number|no)\.?)( is|:| =)? ?[A-Za-z0-9 -]{6,}/i },
  { id: 'lk-5', cat: 'leak', sev: 3, tier: 1, mask: true, re: /\b(seed phrase|recovery phrase|private key)\b/i },
  // ---- fraud
  { id: 'fr-1', cat: 'fraud', sev: 3, tier: 1, dir: 'in', re: /\b(we have|we'?ve|i have|our|my) (changed|updated|new) (our |my )?(bank|banking|account|payment) (details|account|number)\b/i },
  { id: 'fr-2', cat: 'fraud', sev: 3, tier: 1, dir: 'in', re: /\b(change|update|use|send (the )?payment to) (the |our |my )?(new )?(bank|banking|account) (details|account|number)\b/i },
  { id: 'fr-3', cat: 'fraud', sev: 2, tier: 1, dir: 'in', re: /\b(urgent(ly)?|immediately|asap) (payment|transfer|wire|pay)\b|\b(pay|send) (a )?(small |processing |clearance |release |customs )?fee (to (release|receive|unlock|claim))\b/i },
  { id: 'fr-4', cat: 'fraud', sev: 2, tier: 1, dir: 'in', re: /\b(gift cards?|itunes card|google play card|steam card|airtime voucher|send (me )?(airtime|data bundle))\b/i },
  { id: 'fr-5', cat: 'fraud', sev: 2, tier: 2, dir: 'in', re: /\b(guaranteed returns?|double your (money|investment)|crypto (investment|trading) (opportunity|platform)|forex (signals?|trading) (group|opportunity))\b/i },
  { id: 'fr-6', cat: 'fraud', sev: 2, tier: 1, dir: 'in', re: /\b(overpaid|sent too much|paid too much|sent (it )?by mistake)\b/i, onlyIf: /\b(send|refund|return|back)\b/i },
  // ---- abuse
  { id: 'ab-1', cat: 'abuse', sev: 2, tier: 1, dir: 'out', re: /\b(idiot|stupid|moron|useless|shut up|piss off|f+u+c+k( you| off)?|bastard|bitch|asshole|dumb)\b/i },
  { id: 'ab-2', cat: 'abuse', sev: 1, tier: 2, dir: 'in', re: /\b(idiot|stupid|moron|useless|shut up|piss off|f+u+c+k( you| off)?|bastard|bitch|asshole|scammers?|thieves|liars?)\b/i },
  { id: 'ab-3', cat: 'abuse', sev: 2, tier: 1, dir: 'in', re: /\b(i('| a)?ll|we('| wi)?ll|going to) (kill|hurt|burn|destroy|find) (you|your (shop|store|business))\b/i },
  // ---- complaints and refunds
  { id: 'cp-1', cat: 'complaint', sev: 2, tier: 1, dir: 'in', re: /\b(refund|money back|chargeback|charge back|dispute (the )?(payment|charge)|cancel my order|want to cancel)\b/i },
  { id: 'cp-2', cat: 'complaint', sev: 2, tier: 1, dir: 'in', re: /\b(never (arrived|received|got)|(not|never|hasn'?t|haven'?t) (been )?(delivered|arrived)|still waiting|where is my (order|parcel|package|delivery)|wrong (item|size|product|order)|damaged|broken|faulty|defective|not as described|doesn'?t work|does not work)\b/i },
  { id: 'cp-3', cat: 'complaint', sev: 2, tier: 1, dir: 'in', re: /\b(terrible|worst|awful|disgusting|unacceptable|ripped off|rip[- ]?off|fed up|very disappointed|disappointed with)\b/i },
  { id: 'cp-4', cat: 'complaint', sev: 2, tier: 1, dir: 'in', re: /\b(bad|negative|1[- ]star|one[- ]star) review|\b(post|leave|write) (a )?(bad |negative )?review\b|\b(tell|warn) (everyone|everybody|all my friends)\b/i },
  // ---- legal
  { id: 'lg-1', cat: 'legal', sev: 3, tier: 1, dir: 'in', re: /\b(lawyer|attorney|solicitor|sue you|legal action|take you to court|small claims|consumer (protection|commission|council|court|authority)|trading standards|ombudsman|report (you )?to the police|fraud(ulent)? report)\b/i },
  // ---- conduct (staff)
  { id: 'cd-1', cat: 'conduct', sev: 2, tier: 1, dir: 'out', re: /\b(my|his|her) (personal|private) (number|whatsapp|account|line)\b|\b(whatsapp|message|text|call) me (privately|on my (personal|private|other))\b/i },
  { id: 'cd-2', cat: 'conduct', sev: 3, tier: 1, dir: 'out', re: /\b(pay|send|transfer|deposit)( it| the money| payment| cash)? (directly )?(to|into) (my|me)( personal| private)?( account| number| ecocash| mpesa| m-pesa| cashapp| paypal| venmo)?\b/i, onlyIf: /\b(my|me)\b/i },
  { id: 'cd-3', cat: 'conduct', sev: 3, tier: 1, dir: 'out', re: /\b(cash only|no receipt|without (a |an )?(receipt|invoice)|off the books|don'?t tell (the )?(boss|manager|owner)|between (you and me|us))\b/i },
  { id: 'cd-4', cat: 'conduct', sev: 2, tier: 2, dir: 'out', re: /\b(discount|cheaper|special price) (if|for|just for) (you|me) (don'?t|do not)\b|\bi can get it cheaper (outside|elsewhere|directly)\b/i },
  // ---- competitors and price shopping
  { id: 'cm-1', cat: 'competitor', sev: 1, tier: 2, dir: 'in', re: /\b(cheaper (at|elsewhere|from|on)|better (price|deal) (at|from|elsewhere)|(found|saw) (it|this|them|one) (for|at|cheaper)|price match|beat (their|that|the) price|other (shop|store|supplier|company) (has|is|charges|sells))\b/i },
];

const SENSITIVITIES = ['relaxed', 'balanced', 'strict'];
const tierOk = (rule, sens) => rule.tier <= (sens === 'relaxed' ? 1 : sens === 'strict' ? 3 : 2);

/** Lead and quote vocabulary. Not alerts: these drive the lead board and the response-time clock. */
const LEAD_RE = /\b(how much|price|prices|pricing|cost|quote|quotation|estimate|in stock|available|availability|do you (have|sell|deliver|ship|offer|do)|can you (deliver|ship|supply|make|do)|deliver(y)? (to|fee|cost|time)|delivery|order|buy|purchase|book(ing)?|appointment|reserve|reservation|interested|catalog(ue)?|price ?list|sizes?|colou?rs?|opening hours|where are you|location|invoice|proforma|wholesale|bulk|discount)\b/i;
const PRICE_RE = /(\$|usd|zig|zwl|zar|r ?\d|\bkes\b|\bngn\b|\bgbp\b|\beur\b|£|€)\s?\d[\d,.]*|\b\d[\d,.]*\s?(usd|zig|zwl|zar|dollars?|rand|bucks)\b|\b(total|price|cost|it'?s|that'?s|comes to|is) (is |will be |would be )?\$?\d[\d,.]{1,}\b/i;

const luhnOk = (digits) => {
  let sum = 0; let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) { n *= 2; if (n > 9) n -= 9; }
    sum += n; alt = !alt;
  }
  return sum % 10 === 0;
};

/** Hide the secret part before anything is stored: codes, passwords, card and account numbers. */
function maskSecrets(text) {
  return String(text || '')
    .replace(/\b((?:\d[ -]?){12,18})(\d{4})\b/g, (m, a, b) => '•••• ' + b)
    .replace(/\b(pin|otp|cvv|cvc|code|password|passcode|iban|account (?:number|no\.?)|swift|routing number|sort code)(\s*(?:is|:|=)?\s*)([A-Za-z0-9-]{3,})/gi, (m, k, sep) => `${k}${sep}••••`);
}

function normalise(text) {
  return String(text == null ? '' : text).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[\u200b-\u200f\u2060\ufeff]/g, '').replace(/\s+/g, ' ').trim();
}

/** Run the rules on one message. Returns [{cat, sev, rule, match, masked}], worst first. */
function classify(text, { dir = 'in', sensitivity = 'balanced', keywords = [] } = {}) {
  const t = normalise(text);
  if (!t) return [];
  const hits = new Map();
  const add = (h) => { const prev = hits.get(h.cat); if (!prev || h.sev > prev.sev) hits.set(h.cat, h); };
  for (const r of RULES) {
    if (r.dir && r.dir !== dir) continue;
    if (!tierOk(r, sensitivity)) continue;
    const m = r.re.exec(t);
    if (!m) continue;
    if (r.luhn) { const d = m[0].replace(/\D/g, ''); if (d.length < 13 || !luhnOk(d)) continue; }
    if (r.onlyIf && !r.onlyIf.test(t)) continue;
    add({ cat: r.cat, sev: r.sev, rule: r.id, match: m[0], masked: !!r.mask });
  }
  const low = t.toLowerCase();
  for (const w of keywords || []) {
    const k = String(w || '').toLowerCase().trim();
    if (k.length >= 2 && low.includes(k)) add({ cat: 'watch', sev: 2, rule: 'kw', match: k, masked: false });
  }
  return [...hits.values()].sort((a, b) => b.sev - a.sev);
}

/** Does this message look like a customer asking to buy, book or price something? */
const looksLikeLead = (text) => LEAD_RE.test(normalise(text));
/** Does this outbound message contain a price or quote? */
const looksLikeQuote = (text) => PRICE_RE.test(normalise(text));

/* ------------------------------------------------------------------ storage */

function root() {
  const d = db.data;
  if (!d.bizguard || typeof d.bizguard !== 'object') d.bizguard = { lines: {} };
  if (!d.bizguard.lines) d.bizguard.lines = {};
  return d.bizguard;
}
const line = (botId) => root().lines[botId] || null;
const linesOf = (userId) => Object.values(root().lines).filter((c) => c.userId === userId);
const all = () => Object.values(root().lines);
const isGuardian = (botId) => !!line(botId);

const DEFAULT_CFG = {
  lineName: '',
  businessName: '',
  sensitivity: 'balanced',
  tzOffsetMin: 0,
  openHour: 8, // business hours, in the line's local time
  closeHour: 18,
  workDays: [1, 2, 3, 4, 5], // 0 = Sunday
  slaMinutes: 30, // reply target during business hours
  followUpHours: 24, // quote with no answer after this long goes on the follow-up list
  minSeverity: 2,
  digest: 'daily', // daily | weekly | off
  digestHour: 18,
  email: false,
  keywords: [], // competitors, product names, anything you want a heads-up about
  ignore: [], // numbers that are never customers (the owner, suppliers, family)
  snippets: true,
  staffNotice: true, // one message to the line's own "Message yourself" chat saying Business Guard is on
};

const hourOk = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 && n <= 23 ? n : d; };
const digitsOf = (v) => String(v == null ? '' : v).replace(/[^0-9]/g, '');

function cleanCfg(input, cur) {
  const i = input || {};
  const out = { ...cur };
  if (i.lineName !== undefined) out.lineName = clean(i.lineName, 40);
  if (i.businessName !== undefined) out.businessName = clean(i.businessName, 60);
  if (i.sensitivity !== undefined) {
    if (!SENSITIVITIES.includes(String(i.sensitivity))) throw bad('Sensitivity must be relaxed, balanced or strict.');
    out.sensitivity = String(i.sensitivity);
  }
  if (i.tzOffsetMin !== undefined) {
    const n = parseInt(i.tzOffsetMin, 10);
    if (!Number.isFinite(n) || n < -720 || n > 840) throw bad('That time zone offset is not valid.');
    out.tzOffsetMin = n;
  }
  if (i.openHour !== undefined) out.openHour = hourOk(i.openHour, cur.openHour);
  if (i.closeHour !== undefined) out.closeHour = hourOk(i.closeHour, cur.closeHour);
  if (i.workDays !== undefined) {
    const days = [...new Set((Array.isArray(i.workDays) ? i.workDays : String(i.workDays).split(/[\s,;]+/)).map((d) => parseInt(d, 10)).filter((d) => d >= 0 && d <= 6))].sort();
    if (!days.length) throw bad('Pick at least one working day.');
    out.workDays = days;
  }
  if (i.slaMinutes !== undefined) {
    const n = parseInt(i.slaMinutes, 10);
    if (!Number.isFinite(n) || n < 5 || n > 1440) throw bad('Reply target must be between 5 minutes and 24 hours.');
    out.slaMinutes = n;
  }
  if (i.followUpHours !== undefined) {
    const n = parseInt(i.followUpHours, 10);
    if (!Number.isFinite(n) || n < 1 || n > 24 * FOLLOWUP_MAX_DAYS) throw bad('Follow-up time must be between 1 hour and 7 days.');
    out.followUpHours = n;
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
  if (i.staffNotice !== undefined) out.staffNotice = !!i.staffNotice;
  if (i.ignore !== undefined) {
    const list = Array.isArray(i.ignore) ? i.ignore : String(i.ignore).split(/[\n,;]+/);
    const nums = [...new Set(list.map(digitsOf).filter((n) => n.length >= 7 && n.length <= 15))];
    if (nums.length > 60) throw bad('You can ignore up to 60 numbers.');
    out.ignore = nums;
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
  return { ...billing.featureSummary(user, 'bizguard'), lines: billing.cfg.bizguardLines };
}

function canLink(user) {
  if (!billing.featureActive(user, 'bizguard')) {
    return `Business Guard is $${billing.cfg.bizguardPriceUsd} per ${billing.cfg.bizguardDays} days. Get the pass first, then link your business line.`;
  }
  if (!user.isAdmin && linesOf(user.id).length >= billing.cfg.bizguardLines) {
    return `One Business Guard pass covers up to ${billing.cfg.bizguardLines} lines. Remove one to add another.`;
  }
  return null;
}

/** The owner must confirm they may monitor this line and that its users know. Throws a friendly 400. */
function checkConsent(b) {
  if (!b || b.isOwner !== true) throw bad('Confirm that this line belongs to your business and that you are authorised to monitor it.');
  if (b.staffInformed !== true) throw bad('Confirm that the people who use this line have been told it is monitored. Business Guard is for transparent monitoring only.');
  if (!clean(b.businessName, 60)) throw bad('Enter your business name.');
  return { businessName: clean(b.businessName, 60) };
}

function enroll(user, bot, body, meta = {}) {
  const b = body || {};
  const { businessName } = checkConsent(b);
  const now = Date.now();
  const cfg = cleanCfg({ ...b.settings, lineName: b.lineName || bot.name, businessName, tzOffsetMin: b.tzOffsetMin }, { ...DEFAULT_CFG });
  const rec = {
    botId: bot.id,
    userId: user.id,
    createdAt: now,
    activatedAt: now,
    cfg,
    consent: { at: now, version: CONSENT_VERSION, ip: clean(meta.ip, 60), businessName, authoriser: clean(b.authoriserName, 60), staffInformed: true },
    noticeSentAt: null,
    lastSeenAt: null,
    connected: null,
    chats: {},
    days: {},
    events: [],
    alertHist: [],
    lastDigestKey: null,
  };
  root().lines[bot.id] = rec;
  db.save();
  return rec;
}

function update(botId, patch) {
  const c = line(botId);
  if (!c) throw bad('That line was not found.', 404);
  c.cfg = cleanCfg(patch, c.cfg);
  db.save();
  return c;
}

function remove(botId) {
  const had = !!line(botId);
  delete root().lines[botId];
  seen.delete(botId);
  if (had) db.save();
  return had;
}

const hooks = {
  notify: (userId, text) => { try { db.addMessage({ id: uid(), userId, from: 'admin', body: text, at: Date.now(), readByAdmin: true, readByUser: false }); } catch (e) { /* inbox is best effort */ } },
  email: async () => ({ ok: false }),
  activity: () => {},
};
function configure(h) { Object.assign(hooks, h || {}); }

/* ------------------------------------------------------------------ time helpers (the line's clock) */

function parts(tsMs, offMin) {
  const d = new Date(tsMs + (offMin || 0) * 60000);
  return { day: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`, hour: d.getUTCHours(), dow: d.getUTCDay(), min: d.getUTCMinutes() };
}

function isOpen(tsMs, cfg) {
  const p = parts(tsMs, cfg.tzOffsetMin);
  if (!cfg.workDays.includes(p.dow)) return false;
  if (cfg.openHour === cfg.closeHour) return true; // 24h
  return cfg.openHour < cfg.closeHour ? p.hour >= cfg.openHour && p.hour < cfg.closeHour : p.hour >= cfg.openHour || p.hour < cfg.closeHour;
}

/** The moment the reply clock starts: now if the shop is open, otherwise the next opening hour. */
function clockStart(tsMs, cfg) {
  if (isOpen(tsMs, cfg)) return tsMs;
  const p = parts(tsMs, cfg.tzOffsetMin);
  let t = tsMs - p.min * 60000 - (tsMs % 60000); // start of this hour
  for (let i = 0; i < 24 * 8; i += 1) {
    t += 3600000;
    if (isOpen(t, cfg)) return t;
  }
  return tsMs;
}

/** Minutes of waiting, counting only business hours between two moments (capped at 3 days of scanning). */
function openMinutesBetween(from, to, cfg) {
  if (to <= from) return 0;
  const start = clockStart(from, cfg);
  if (to <= start) return 0;
  if (cfg.openHour === cfg.closeHour && cfg.workDays.length === 7) return Math.round((to - start) / 60000);
  let mins = 0;
  const end = Math.min(to, start + 3 * DAY);
  for (let t = start; t < end; t += 60000 * 5) if (isOpen(t, cfg)) mins += Math.min(5, (end - t) / 60000);
  return Math.round(mins);
}

const blankDay = () => ({ sent: 0, recv: 0, media: 0, voice: 0, offHours: 0, flags: 0, newChats: 0, leads: 0, replies: 0, replyMs: 0, fast: 0, missed: 0, quotes: 0, hours: new Array(24).fill(0), chats: {} });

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
const who = (c) => c.cfg.lineName || c.cfg.businessName || 'Your business line';

function snippetOf(text, hit, max = MAX_SNIPPET) {
  let t = clean(text, 4096);
  if (hit && hit.masked) t = maskSecrets(t);
  if (t.length <= max) return t;
  const m = hit && hit.match ? t.toLowerCase().indexOf(String(hit.match).toLowerCase()) : -1;
  const i = Math.max(0, m);
  const start = Math.max(0, Math.min(i - 50, t.length - max));
  return (start > 0 ? '…' : '') + t.slice(start, start + max) + (start + max < t.length ? '…' : '');
}

function pushEvent(c, ev) {
  c.events.push(ev);
  if (c.events.length > MAX_EVENTS) c.events.splice(0, c.events.length - MAX_EVENTS);
  return ev;
}

function alertText(c, ev) {
  const meta = CATEGORIES[ev.cat] || { label: ev.cat, icon: '🛡' };
  const where = ev.chat && ev.chat.name ? ` (${ev.chat.isGroup ? 'group' : 'chat'}: ${ev.chat.name})` : '';
  const lines = [`🏢 Business Guard, ${who(c)}: ${meta.icon} ${meta.label} (${sevName(ev.sev)})`];
  if (ev.kind === 'flag') lines.push(`${ev.dir === 'out' ? 'Your team wrote' : 'A customer wrote'}${where}${ev.snippet ? `: "${ev.snippet}"` : '.'}`);
  else lines.push(`${ev.detail || ''}${where}`.trim());
  if (meta.advice) lines.push(`Next step: ${meta.advice}`);
  return lines.join('\n');
}

function maybeAlert(c, ev) {
  if (ev.sev < c.cfg.minSeverity) return false;
  const now = Date.now();
  c.alertHist = (c.alertHist || []).filter((t) => now - t < 3600000);
  if (c.alertHist.length >= ALERTS_PER_HOUR) { ev.held = true; return false; }
  c.alertHist.push(now);
  ev.alerted = now;
  const text = alertText(c, ev);
  try { hooks.notify(c.userId, text); } catch (e) { /* ignore */ }
  try { hooks.activity(c.userId, { type: 'security', title: `Business Guard alert: ${(CATEGORIES[ev.cat] || {}).label || ev.cat}`, detail: who(c) }); } catch (e) { /* ignore */ }
  if (c.cfg.email) { try { Promise.resolve(hooks.email(c.userId, `Business Guard alert for ${who(c)}`, text)).catch(() => {}); } catch (e) { /* ignore */ } }
  return true;
}

/** Same category in the same chat within 10 minutes folds into one event. */
function record(c, base) {
  const now = Date.now();
  const key = `${base.kind}|${base.cat}|${base.jid || ''}|${base.dir || ''}`;
  for (let i = c.events.length - 1; i >= 0 && i >= c.events.length - 30; i -= 1) {
    const e = c.events[i];
    if (e.key === key && now - e.ts < 600000 && base.kind !== 'device' && base.kind !== 'sla') {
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

const seen = new Map();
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

function trimChats(c) {
  const keys = Object.keys(c.chats);
  if (keys.length <= MAX_CHATS) return;
  keys.sort((a, b) => (c.chats[a].last || 0) - (c.chats[b].last || 0));
  for (const k of keys.slice(0, keys.length - MAX_CHATS)) if (!c.chats[k].openSince) delete c.chats[k];
}

/** Handle one fresh message. Returns the events it produced. */
function processMessage(c, jid, e, now = Date.now()) {
  const out = [];
  if (!e || !e.id || SKIP_JIDS.test(jid) || jid === 'status@broadcast') return out;
  if (e.type === 'reaction') return out;
  const tsMs = (e.ts || Math.floor(now / 1000)) * 1000;
  if (tsMs < c.activatedAt - 60000) return out; // history from before monitoring was switched on
  if (!markSeen(c.botId, e.id)) return out;
  const mine = !!e.fromMe;
  const dir = mine ? 'out' : 'in';
  const group = isGroupJid(jid);
  const ignored = !group && c.cfg.ignore.includes(numOf(jid));
  const p = parts(tsMs, c.cfg.tzOffsetMin);
  const day = dayOf(c, p.day);
  if (mine) day.sent += 1; else day.recv += 1;
  day.hours[p.hour] += 1;
  if (e.media) day.media += 1;
  if (e.type === 'audio' || e.type === 'voice' || e.type === 'ptt') day.voice += 1;
  if (!ignored) {
    day.chats[jid] = (day.chats[jid] || 0) + 1;
    if (Object.keys(day.chats).length > 100) day.chats = Object.fromEntries(Object.entries(day.chats).sort((a, b) => b[1] - a[1]).slice(0, 80));
  }
  c.lastSeenAt = now;
  if (!isOpen(tsMs, c.cfg)) {
    day.offHours += 1;
    const nk = p.day;
    c.off = c.off && c.off.day === nk ? c.off : { day: nk, n: 0, told: false };
    c.off.n += 1;
    if (c.off.n >= 12 && !c.off.told) {
      c.off.told = true;
      const r = record(c, { kind: 'off_hours', cat: 'off_hours', sev: 1, jid: '', dir: null, chat: null, detail: `${c.off.n}+ messages on ${who(c)} outside business hours (${pad(c.cfg.openHour)}:00 to ${pad(c.cfg.closeHour)}:00).` });
      if (r.fresh) out.push(r.ev);
    }
  }

  // ---- the chat's state: this is what the response clock and the lead board run on
  let ch = c.chats[jid];
  const isNew = !ch;
  if (!ch) ch = c.chats[jid] = { first: tsMs, last: tsMs, n: 0, group, name: null, lead: false, openSince: null, openLead: false, alerted: false, priceAt: null, followed: false };
  ch.n += 1; ch.last = tsMs;
  if (!mine && e.senderName && !group) ch.name = clean(e.senderName, 40);
  const chat = { jid, name: ch.name || (group ? 'Group chat' : '+' + numOf(jid)), isGroup: group };
  if (isNew && !group && !ignored && !mine) day.newChats += 1;

  if (!group && !ignored) {
    if (mine) {
      if (ch.openSince) {
        const wait = openMinutesBetween(ch.openSince, tsMs, c.cfg);
        day.replies += 1; day.replyMs += wait * 60000;
        if (wait <= c.cfg.slaMinutes) day.fast += 1;
        ch.openSince = null; ch.openLead = false; ch.alerted = false;
      }
      if (looksLikeQuote(e.text)) { ch.priceAt = tsMs; ch.followed = false; day.quotes += 1; }
    } else {
      if (!ch.openSince) { ch.openSince = tsMs; ch.alerted = false; }
      const isLead = looksLikeLead(e.text);
      if (isLead) { ch.openLead = true; if (!ch.lead) { ch.lead = true; ch.leadAt = tsMs; day.leads += 1; } }
      ch.priceAt = null; // the customer answered the quote
      ch.followed = false;
    }
  }

  // ---- what was said
  const hits = classify(e.text, { dir, sensitivity: c.cfg.sensitivity, keywords: c.cfg.keywords });
  for (const h of hits) {
    day.flags += 1;
    const r = record(c, {
      kind: 'flag', cat: h.cat, sev: h.sev, rule: h.rule, jid, dir, chat, msgId: e.id,
      snippet: c.cfg.snippets ? snippetOf(e.text, h) : '',
      mediaType: e.type !== 'text' ? e.type : undefined,
    });
    if (r.fresh) out.push(r.ev);
  }
  // staff and customers pasting secrets in a chat the owner cannot see is worth knowing even when snippets are off
  for (const ev of out) maybeAlert(c, ev);
  return out;
}

/** The bot's ledger batch: [{o:'m', j, e}, ...]. Called for every batch of every guarded line. */
function observe(botId, ops, opts = {}) {
  const c = line(botId);
  if (!c || !Array.isArray(ops) || opts.seed) return 0;
  let n = 0;
  const now = Date.now();
  for (const op of ops) {
    if (!op || op.o !== 'm' || !op.j || !op.e) continue;
    try { n += processMessage(c, op.j, op.e, now).length; } catch (err) { /* never break the ledger */ }
  }
  if (n) scheduleSave();
  return n;
}

/** "Delete for everyone": the bot keeps what the message said, so we can still look at it. */
function observeDeleted(botId, item) {
  const c = line(botId);
  if (!c || !item || !item.jid) return null;
  const tsMs = (item.ts || 0) * 1000;
  if (tsMs && tsMs < c.activatedAt - 60000) return null;
  const dir = item.fromMe ? 'out' : 'in';
  const hits = classify(item.text, { dir, sensitivity: c.cfg.sensitivity, keywords: c.cfg.keywords });
  if (!hits.length) return null;
  const worst = hits[0];
  const chat = { jid: item.jid, name: item.chatName || '+' + numOf(item.jid), isGroup: !!item.isGroup };
  const r = record(c, {
    kind: 'flag', cat: 'deleted', sev: Math.min(3, worst.sev + 1), rule: worst.rule, jid: item.jid, dir, chat, msgId: item.id,
    origCat: worst.cat, snippet: c.cfg.snippets ? snippetOf(item.text, worst) : '',
    detail: `A message about "${(CATEGORIES[worst.cat] || {}).label || worst.cat}" was deleted after it was sent.`,
  });
  if (r.fresh) maybeAlert(c, r.ev);
  scheduleSave();
  return r.ev;
}

function onConnection(botId, state) {
  const c = line(botId);
  if (!c) return;
  const now = Date.now();
  const was = c.connected;
  c.connected = state === 'open';
  if (c.connected) { c.lastConnectedAt = now; }
  if (was === false && c.connected && c.deviceLostAt) {
    const mins = Math.round((now - c.deviceLostAt) / 60000);
    c.deviceLostAt = null;
    if (mins >= 30) {
      const r = record(c, { kind: 'device', cat: 'device', sev: 1, jid: '', chat: null, detail: `${who(c)} is back online after ${mins >= 120 ? Math.round(mins / 60) + ' hours' : mins + ' minutes'}. Messages in that gap were not monitored.` });
      maybeAlert(c, r.ev);
    }
  }
  if (!c.connected && !c.deviceLostAt) c.deviceLostAt = now;
  scheduleSave();
}

function onLoggedOut(botId) {
  const c = line(botId);
  if (!c) return null;
  c.connected = false;
  c.unlinkedAt = Date.now();
  const r = record(c, { kind: 'device', cat: 'device', sev: 3, jid: '', chat: null, detail: `${who(c)} was unlinked from Business Guard. It was removed under Linked devices on the phone, or the account logged out. Monitoring has stopped until you link it again.` });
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

const chatName = (c, jid) => { const k = c.chats[jid]; return (k && k.name) || (isGroupJid(jid) ? 'Group chat' : '+' + numOf(jid)); };

/** Customers who wrote and have not had a reply yet, longest wait first. */
function openChats(c, now = Date.now()) {
  return Object.entries(c.chats)
    .filter(([, k]) => k.openSince && !k.group)
    .map(([jid, k]) => {
      const waitMin = openMinutesBetween(k.openSince, now, c.cfg);
      return { jid, name: chatName(c, jid), number: numOf(jid), since: k.openSince, waitMin, lead: !!k.openLead, overdue: waitMin >= c.cfg.slaMinutes };
    })
    .sort((a, b) => (b.lead - a.lead) || b.waitMin - a.waitMin)
    .slice(0, 30);
}

/** Quotes that got no answer yet, oldest first. */
function followUps(c, now = Date.now()) {
  return Object.entries(c.chats)
    .filter(([, k]) => k.priceAt && !k.openSince && !k.group && now - k.priceAt < FOLLOWUP_MAX_DAYS * DAY)
    .map(([jid, k]) => ({ jid, name: chatName(c, jid), number: numOf(jid), quotedAt: k.priceAt, hoursAgo: Math.floor((now - k.priceAt) / 3600000), due: now - k.priceAt >= c.cfg.followUpHours * 3600000 }))
    .sort((a, b) => a.quotedAt - b.quotedAt)
    .slice(0, 30);
}

function riskOf(c, now = Date.now()) {
  const recent = c.events.filter((e) => !e.ack && now - e.lastTs < 7 * DAY);
  const open = openChats(c, now);
  if (recent.some((e) => e.sev >= 3) || open.filter((o) => o.lead && o.overdue).length >= 3) return 'high';
  if (recent.some((e) => e.sev >= 2) || open.some((o) => o.overdue)) return 'medium';
  return 'low';
}

function statusOf(c) {
  let state = 'waiting';
  if (c.unlinkedAt && !c.connected) state = 'unlinked';
  else if (c.connected) state = 'watching';
  else if (c.lastSeenAt || c.lastConnectedAt) state = 'offline';
  return { state, lastSeenAt: c.lastSeenAt || null, lastConnectedAt: c.lastConnectedAt || null, unlinkedAt: c.unlinkedAt || null };
}

function view(c, now = Date.now()) {
  const today = c.days[parts(now, c.cfg.tzOffsetMin).day] || null;
  const open = openChats(c, now);
  return {
    botId: c.botId,
    name: who(c),
    businessName: c.cfg.businessName,
    cfg: c.cfg,
    createdAt: c.createdAt,
    status: statusOf(c),
    risk: riskOf(c, now),
    unacked: c.events.filter((e) => !e.ack && e.sev >= 2).length,
    today: today
      ? { sent: today.sent, recv: today.recv, flags: today.flags, leads: today.leads, missed: today.missed }
      : { sent: 0, recv: 0, flags: 0, leads: 0, missed: 0 },
    open: { count: open.length, overdue: open.filter((o) => o.overdue).length, leads: open.filter((o) => o.lead).length },
    consent: { at: c.consent.at, authoriser: c.consent.authoriser, businessName: c.consent.businessName },
  };
}

function list(userId) { return linesOf(userId).map((c) => view(c)); }

function report(botId, { days = 7, now = Date.now() } = {}) {
  const c = line(botId);
  if (!c) return null;
  const n = Math.min(MAX_DAYS, Math.max(1, parseInt(days, 10) || 7));
  const win = windowDays(c, n, now);
  const tot = { sent: 0, recv: 0, media: 0, voice: 0, offHours: 0, flags: 0, newChats: 0, leads: 0, replies: 0, fast: 0, missed: 0, quotes: 0, activeDays: 0 };
  let replyMs = 0;
  const hours = new Array(24).fill(0);
  const chatTotals = {};
  const series = win.map(({ day, d }) => {
    if (d) {
      for (const k of Object.keys(tot)) if (k !== 'activeDays' && typeof d[k] === 'number') tot[k] += d[k];
      replyMs += d.replyMs;
      if (d.sent + d.recv > 0) tot.activeDays += 1;
      d.hours.forEach((v, i) => { hours[i] += v; });
      for (const [jid, v] of Object.entries(d.chats)) chatTotals[jid] = (chatTotals[jid] || 0) + v;
    }
    return { day, sent: d ? d.sent : 0, recv: d ? d.recv : 0, flags: d ? d.flags : 0, missed: d ? d.missed : 0 };
  });
  const since = now - n * DAY;
  const top = Object.entries(chatTotals).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([jid, count]) => ({
    jid, name: chatName(c, jid), number: isGroupJid(jid) ? null : numOf(jid), isGroup: isGroupJid(jid), count, lead: !!(c.chats[jid] && c.chats[jid].lead),
  }));
  const byCat = {};
  for (const e of c.events.filter((x) => x.lastTs >= since)) byCat[e.cat] = (byCat[e.cat] || 0) + (e.count || 1);
  const peak = hours.indexOf(Math.max(...hours));
  const avgReplyMin = tot.replies ? Math.round(replyMs / tot.replies / 60000) : null;
  return {
    botId, days: n, name: who(c), totals: tot, series, hours, peakHour: Math.max(...hours) > 0 ? peak : null,
    top, byCategory: byCat,
    response: { avgReplyMin, withinTargetPct: tot.replies ? Math.round((tot.fast / tot.replies) * 100) : null, targetMin: c.cfg.slaMinutes, replies: tot.replies },
    leadBoard: { open: openChats(c, now), followUps: followUps(c, now) },
    risk: riskOf(c, now), status: statusOf(c), unacked: c.events.filter((e) => !e.ack && e.sev >= 2).length,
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
  const c = line(botId);
  if (!c) return null;
  let l = c.events.slice().reverse();
  if (minSev) l = l.filter((e) => e.sev >= minSev);
  if (cat) l = l.filter((e) => e.cat === cat);
  if (unacked) l = l.filter((e) => !e.ack);
  return l.slice(0, Math.min(200, Math.max(1, parseInt(limit, 10) || 50))).map((e) => eventView(c, e));
}

function ack(botId, id) {
  const c = line(botId);
  if (!c) throw bad('That line was not found.', 404);
  let n = 0;
  for (const e of c.events) if ((id === 'all' || e.id === id) && !e.ack) { e.ack = true; n += 1; }
  if (n) db.save();
  return n;
}

/* ------------------------------------------------------------------ digests, SLA sweeps and the periodic tick */

function digestText(c, kind, now = Date.now()) {
  const n = kind === 'weekly' ? 7 : 1;
  const r = report(c.botId, { days: n, now });
  const t = r.totals;
  const when = kind === 'weekly' ? 'this week' : 'today';
  const lines = [`🏢 Business Guard ${kind === 'weekly' ? 'weekly' : 'daily'} summary, ${who(c)}`];
  if (t.sent + t.recv === 0) lines.push(`No WhatsApp messages ${when}.`);
  else lines.push(`${t.recv} received, ${t.sent} sent ${when}; ${t.newChats} new customer chat${t.newChats === 1 ? '' : 's'}.`);
  if (r.response.replies) lines.push(`Replies: ${r.response.replies}, average first reply ${r.response.avgReplyMin} min, ${r.response.withinTargetPct}% within your ${r.response.targetMin}-minute target.`);
  if (t.leads) lines.push(`Sales enquiries: ${t.leads}${t.missed ? `, of which ${t.missed} waited longer than your target` : ', all answered in time'}.`);
  else if (t.missed) lines.push(`${t.missed} chat${t.missed === 1 ? '' : 's'} waited longer than your target.`);
  const open = r.leadBoard.open.filter((o) => o.overdue);
  if (open.length) lines.push(`Still waiting for a reply: ${open.slice(0, 5).map((o) => `${o.name} (${o.waitMin} min${o.lead ? ', sales' : ''})`).join('; ')}.`);
  const fu = r.leadBoard.followUps.filter((f) => f.due);
  if (fu.length) lines.push(`Quotes to follow up: ${fu.slice(0, 5).map((f) => `${f.name} (${f.hoursAgo}h)`).join('; ')}.`);
  const flagged = Object.entries(r.byCategory).filter(([k]) => !['missed_lead', 'unanswered', 'followup', 'off_hours', 'device'].includes(k))
    .map(([k, v]) => `${(CATEGORIES[k] || {}).label || k}: ${v}`);
  lines.push(flagged.length ? `Flagged: ${flagged.join('; ')}.` : 'Nothing was flagged.');
  const st = statusOf(c);
  if (st.state === 'unlinked') lines.push('⚠️ The line is unlinked. Monitoring is not running.');
  else if (st.state === 'offline') lines.push('⚠️ The line is offline right now.');
  return lines.join('\n');
}

function ownerActive(userId) {
  const u = db.findUserById(userId);
  return !!(u && billing.featureActive(u, 'bizguard'));
}

/** Overdue replies and quotes that went quiet. Runs from tick(). */
function sweep(c, now = Date.now()) {
  const out = [];
  for (const [jid, k] of Object.entries(c.chats)) {
    if (k.group) continue;
    const chat = { jid, name: chatName(c, jid), isGroup: false };
    if (k.openSince && !k.alerted) {
      const wait = openMinutesBetween(k.openSince, now, c.cfg);
      if (wait >= c.cfg.slaMinutes) {
        k.alerted = true;
        const day = dayOf(c, parts(now, c.cfg.tzOffsetMin).day);
        day.missed += 1;
        const cat = k.openLead ? 'missed_lead' : 'unanswered';
        const r = record(c, { kind: 'sla', cat, sev: k.openLead ? 2 : 1, jid, dir: 'in', chat, detail: `${chat.name} has been waiting ${wait} minutes${k.openLead ? ' after asking about a price, stock or a booking' : ''}. Your target is ${c.cfg.slaMinutes} minutes.` });
        out.push(r.ev); maybeAlert(c, r.ev);
      }
    }
    if (k.priceAt && !k.openSince && !k.followed && now - k.priceAt >= c.cfg.followUpHours * 3600000 && now - k.priceAt < FOLLOWUP_MAX_DAYS * DAY) {
      k.followed = true;
      const r = record(c, { kind: 'sla', cat: 'followup', sev: 1, jid, dir: 'out', chat, detail: `You sent ${chat.name} a price ${Math.floor((now - k.priceAt) / 3600000)} hours ago and they have not answered.` });
      out.push(r.ev); maybeAlert(c, r.ev);
    }
  }
  return out;
}

/** Once a minute (from app.js): overdue sweeps and due digests. */
function tick(now = Date.now()) {
  const sent = [];
  let dirty = false;
  for (const c of all()) {
    if (!ownerActive(c.userId)) continue;
    if (c.connected && sweep(c, now).length) dirty = true;
    if (c.cfg.digest === 'off') continue;
    const p = parts(now, c.cfg.tzOffsetMin);
    if (p.hour < c.cfg.digestHour) continue;
    let key = null; let kind = null;
    if (c.cfg.digest === 'daily') { key = 'd:' + p.day; kind = 'daily'; }
    else if (p.dow === 1) { key = 'w:' + p.day; kind = 'weekly'; }
    if (!key || c.lastDigestKey === key) continue;
    c.lastDigestKey = key;
    const text = digestText(c, kind, now);
    try { hooks.notify(c.userId, text); } catch (e) { /* ignore */ }
    if (c.cfg.email) { try { Promise.resolve(hooks.email(c.userId, `Business Guard ${kind} summary for ${who(c)}`, text)).catch(() => {}); } catch (e) { /* ignore */ } }
    sent.push({ botId: c.botId, kind });
    dirty = true;
  }
  if (dirty) db.save();
  return sent;
}

/** What the line itself is told. Sent once, to the line's own "Message yourself" chat. */
function noticeText(c) {
  return [
    '🏢 *Business Guard is active on this WhatsApp line.*',
    '',
    `${c.cfg.businessName || 'The business owner'} has linked this company line to Ladybug Cloud Business Guard. It records activity statistics, how quickly customers get answers, and safety flags such as shared card numbers or passwords, abuse and possible fraud.`,
    '',
    'It cannot send messages or change anything on this phone. You can see it under Settings > Linked devices.',
    '',
    'If you have questions about what is monitored, ask your manager. Do not use this line for private conversations.',
  ].join('\n');
}

function onConnected(botId, send) {
  const c = line(botId);
  if (!c) return false;
  onConnection(botId, 'open');
  if (!c.cfg.staffNotice || c.noticeSentAt || typeof send !== 'function') return false;
  c.noticeSentAt = Date.now(); // set first: a retry loop must never spam the line
  db.save();
  Promise.resolve(send(noticeText(c))).catch(() => { c.noticeSentAt = null; });
  return true;
}

function exportData(botId) {
  const c = line(botId);
  if (!c) return null;
  return {
    exportedAt: new Date().toISOString(),
    line: view(c),
    consent: c.consent,
    days: c.days,
    events: c.events.map((e) => eventView(c, e)),
    chats: Object.entries(c.chats).map(([jid, k]) => ({ jid, name: k.name, first: k.first, last: k.last, messages: k.n, lead: !!k.lead })),
  };
}

function info() {
  return {
    priceUsd: billing.cfg.bizguardPriceUsd,
    days: billing.cfg.bizguardDays,
    lines: billing.cfg.bizguardLines,
    categories: Object.fromEntries(Object.entries(CATEGORIES).map(([k, v]) => [k, { label: v.label, icon: v.icon }])),
    sensitivities: SENSITIVITIES,
  };
}

module.exports = {
  CATEGORIES, RULES, DEFAULT_CFG, CONSENT_VERSION,
  classify, normalise, maskSecrets, looksLikeLead, looksLikeQuote,
  isGuardian, line, linesOf, all,
  passFor, canLink, checkConsent, enroll, update, remove, cleanCfg,
  observe, observeDeleted, onConnection, onConnected, onLoggedOut, processMessage,
  view, list, report, events, ack, digestText, tick, sweep, noticeText, exportData, info, openChats, followUps,
  configure, ownerActive,
  _parts: parts, _isOpen: isOpen, _openMinutesBetween: openMinutesBetween,
};
