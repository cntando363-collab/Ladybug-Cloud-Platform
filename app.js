/**
 * Ladybug Cloud — Multi-tenant WhatsApp bot hosting
 * Made under Ntandomods
 */
require('dotenv').config();

const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');

const db = require('./lib/store');
const bots = require('./lib/bots');
const installer = require('./lib/installer');
try { console.log('[web-bridge] hook:', installer.ensureWebBridge()); } catch (e) { console.error('[web-bridge] hook failed:', e.message); }
try { console.log('[custom-commands] hook:', installer.ensureCustomCommands()); } catch (e) { console.error('[custom-commands] hook failed:', e.message); }
try { console.log('[session-fix] hook:', installer.ensureSessionFix()); } catch (e) { console.error('[session-fix] hook failed:', e.message); }
const sessiongen = require('./lib/sessiongen');
const parental = require('./lib/parental');
const bizguard = require('./lib/bizguard');
const FileSessionStore = require('./lib/session-store');
const billing = require('./lib/billing');
const plans = require('./lib/plans');
const usage = require('./lib/usage');
const snippets = require('./lib/snippets');
const hub = require('./lib/hub');
const customCommands = require('./lib/customcommands');
const payments = require('./lib/payments');
const mongoSync = require('./lib/mongo-sync');
const envvars = require('./lib/envvars');
const alerts = require('./lib/alerts');
const uptime = require('./lib/uptime');
const apikeys = require('./lib/apikeys');
const webhooks = require('./lib/webhooks');
const sessioninfo = require('./lib/sessioninfo');
const devices = require('./lib/devices');
const compression = require('compression');
const storage = require('./lib/storage');
const activity = require('./lib/activity');
const appsuite = require('./lib/appsuite');
const siteSearch = require('./lib/site-search');
const team = require('./lib/team');
const mailer = require('./lib/mailer');
const authmail = require('./lib/authmail');
const { securityHeaders, rateLimit } = require('./lib/security');

// Bot lifecycle events are already emitted on the shared bus for webhooks; mirror them into
// each owner's activity timeline.
activity.ensureAttached();

const app = express();
const PORT = process.env.PORT || 3000;

const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'Ntando';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'mods';
const FREE_BOT_LIMIT = parseInt(process.env.FREE_BOT_LIMIT || '1', 10);
const PRO_BOT_LIMIT = parseInt(process.env.PRO_BOT_LIMIT || '10', 10);

// ---------------------------------------------------------------- middleware
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(securityHeaders);
app.use(compression());
const jsonSmall = express.json({ limit: '2mb' });
const jsonBig = express.json({ limit: '13mb' }); // photos / files sent from the WhatsApp client (8 MB file = ~11 MB as base64)
app.use((req, res, next) => (/\/web\/(sendmedia|sendvoice|status\/post)$/.test(req.path) ? jsonBig : jsonSmall)(req, res, next));
app.use(express.urlencoded({ extended: true }));
// Login sessions never expire: they are stored on disk (survive restarts and
// redeploys), the signing secret is stable, and the cookie lasts ~10 years and
// is refreshed on every request. Users only get logged out by pressing Logout.
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

function sessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const file = path.join(DATA_DIR, '.session-secret');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing) return existing;
  } catch (e) { /* first boot */ }
  const secret = crypto.randomBytes(32).toString('hex');
  try { fs.writeFileSync(file, secret, { mode: 0o600 }); mongoSync.syncSecret().catch(() => {}); } catch (e) { console.error('[sessions] could not persist secret:', e.message); }
  return secret;
}

const sessionStore = new FileSessionStore(path.join(DATA_DIR, 'sessions'));
app.use(
  session({
    store: sessionStore,
    secret: sessionSecret(),
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production' && process.env.COOKIE_SECURE !== 'false',
      maxAge: 1000 * 60 * 60 * 24 * 365 * 10,
    },
  })
);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 60 * 1024 * 1024 }, // 60MB
});

// ---------------------------------------------------------------- helpers
const uid = () => crypto.randomBytes(9).toString('hex');

function publicUser(u) {
  return {
    id: u.id,
    username: u.username,
    email: u.email,
    plan: u.plan || 'free',
    isAdmin: !!u.isAdmin,
    botLimit: billing.botLimitFor(u),
    createdAt: u.createdAt,
    lastLogin: u.lastLogin || null,
    billingMode: billing.mode(u),
    trialEndsAt: u.trialEndsAt || null,
    subscriptionUntil: u.subscriptionUntil || null,
    coins: billing.totalCoins(u),
    autoClaimUntil: u.autoClaimUntil || null,
    extraSlots: billing.extraSlotCount(u),
    extraSlotsUntil: u.extraSlotsUntil || null,
    envVarsUntil: u.envVarsUntil || null,
    alertsUntil: u.alertsUntil || null,
    uptimeUntil: u.uptimeUntil || null,
    parentalUntil: u.parentalUntil || null,
    bizguardUntil: u.bizguardUntil || null,
    apiUntil: u.apiUntil || null,
  };
}

function requireAuth(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const user = db.findUserById(req.session.userId);
  if (!user) {
    req.session.destroy(() => {});
    return res.status(401).json({ error: 'Session expired' });
  }
  req.user = user;
  next();
}

function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin access required' });
    next();
  });
}

function botView(bot, viewer) {
  const st = bots.status(bot.id);
  const t = viewer ? team.summary(bot, viewer) : null;
  return {
    id: bot.id,
    name: bot.name,
    sessionIdMasked: bot.sessionId
      ? `${bot.sessionId.slice(0, 12)}${'•'.repeat(Math.max(0, Math.min(20, bot.sessionId.length - 12)))}`
      : '',
    hasSession: !!bot.sessionId,
    autoRestart: bot.autoRestart !== false,
    createdAt: bot.createdAt,
    status: st.status,
    running: st.running,
    pid: st.pid,
    startedAt: st.startedAt,
    stoppedAt: st.stoppedAt,
    restarts: st.restarts,
    lastError: st.lastError,
    coinPaidUntil: bot.coinPaidUntil || null,
    suspendedReason: bot.suspendedReason || null,
    envCount: bot.env ? Object.keys(bot.env).length : 0,
    commandCount: (bot.customCommands || []).length,
    resources: st.resources || null,
    team: t,
    owner: bot.userId,
    guardian: !!bot.guardian,
    shared: !!(t && t.isShared),
    role: t ? t.role : null,
  };
}

// ---------------------------------------------------------------- bootstrap admin
(function ensureAdmin() {
  let admin = db.findUserByUsername(ADMIN_USERNAME);
  if (!admin) {
    admin = {
      id: uid(),
      username: ADMIN_USERNAME,
      email: 'admin@ntandomods.local',
      passwordHash: bcrypt.hashSync(ADMIN_PASSWORD, 10),
      isAdmin: true,
      plan: 'pro',
      botLimit: 999,
      createdAt: new Date().toISOString(),
    };
    db.addUser(admin);
    console.log(`[boot] Admin account created: ${ADMIN_USERNAME}`);
  } else if (!admin.isAdmin) {
    db.updateUser(admin.id, { isAdmin: true, plan: 'pro', botLimit: 999 });
  }
})();

// Existing accounts from before billing existed get a fresh trial from now.
(function grandfatherUsers() {
  let n = 0;
  for (const u of db.data.users) {
    if (!u.isAdmin && !u.trialEndsAt) {
      u.trialEndsAt = Date.now() + billing.cfg.trialDays * billing.DAY;
      n++;
    }
    if (typeof u.coins !== 'number') u.coins = 0;
  }
  if (n) { db.save(); console.log(`[billing] granted a ${billing.cfg.trialDays}-day trial to ${n} existing user(s)`); }
})();

// ---------------------------------------------------------------- auth routes
// Brute-force and abuse protection (per client IP)
const authLimiter = rateLimit({ windowMs: 10 * 60_000, max: 30, message: 'Too many sign-in attempts. Try again in a few minutes.' });
const registerLimiter = rateLimit({ windowMs: 60 * 60_000, max: 10, message: 'Too many sign-ups from this network. Try again later.' });
const apiLimiter = rateLimit({ windowMs: 60_000, max: 600, message: 'Too many requests. Slow down and try again shortly.' });
app.use('/api/', apiLimiter);

app.post('/api/auth/register', registerLimiter, (req, res) => {
  const { username, email, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'Username and password are required' });
  if (String(username).length < 3) return res.status(400).json({ error: 'Username must be at least 3 characters' });
  if (String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  const accepted = (req.body || {}).acceptTerms;
  if (!(accepted === true || accepted === '1' || accepted === 'true' || accepted === 'on')) return res.status(400).json({ error: 'Please accept the Terms and Conditions to create an account' });
  if (db.findUserByUsername(username)) return res.status(409).json({ error: 'Username already taken' });
  if (email && db.findUserByEmail(email)) return res.status(409).json({ error: 'Email already registered' });

  // Referral: `ref` is the inviter's username. Self-referral and shared-IP signups earn nothing.
  const regIp = String(req.ip || '');
  let referrer = null;
  const refName = String((req.body && req.body.ref) || '').trim().slice(0, 40);
  if (refName) {
    const r = db.findUserByUsername(refName);
    if (r && !r.isAdmin && r.username.toLowerCase() !== String(username).trim().toLowerCase()) referrer = r;
  }
  const sameIp = !!(referrer && referrer.regIp && regIp && referrer.regIp === regIp);
  const ipWelcomes = db.data.users.filter((u) => u.regIp === regIp && u.referralWelcome).length;
  const welcome = !!referrer && !sameIp && ipWelcomes < 3;

  const user = {
    id: uid(),
    username: String(username).trim(),
    email: email ? String(email).trim() : null,
    passwordHash: bcrypt.hashSync(String(password), 10),
    isAdmin: false,
    plan: 'free',
    botLimit: FREE_BOT_LIMIT,
    createdAt: new Date().toISOString(),
    termsAcceptedAt: new Date().toISOString(),
    termsVersion: '2026-11-05',
    trialEndsAt: Date.now() + billing.cfg.trialDays * billing.DAY,
    coins: 0,
    regIp,
    ...(referrer ? {
      referredBy: referrer.id,
      referralStatus: sameIp ? 'blocked' : 'pending',
      referralNote: sameIp ? 'Same network as the referrer' : '',
      referralWelcome: welcome,
    } : {}),
  };
  if (welcome) billing.grantBonus(user, billing.cfg.refFriendCoins, 'Welcome bonus (invited by ' + referrer.username + ')');
  db.addUser(user);
  req.session.userId = user.id;
  activity.log(user.id, { type: 'account', title: 'Account created', detail: referrer ? 'Signed up with an invite from ' + referrer.username : 'Signed up for Ladybug Cloud.' });
  // Send the confirmation link without blocking the sign-up response.
  if (user.email) {
    authmail.sendVerify(user, regIp)
      .then((r) => { if (!r.ok) console.warn('[mail] verify send failed for', user.username, '-', r.error); })
      .catch(() => {});
  }
  res.json({ ok: true, user: publicUser(user) });
});

app.post('/api/auth/login', authLimiter, (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'Username and password are required' });

  const user = db.findUserByUsername(username);
  if (!user || !bcrypt.compareSync(String(password), user.passwordHash)) {
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  db.updateUser(user.id, { lastLogin: new Date().toISOString() });
  req.session.userId = user.id;
  activity.log(user.id, { type: 'security', title: 'Signed in', detail: 'From ' + String(req.ip || 'an unknown address').replace(/^::ffff:/, '') });
  res.json({ ok: true, user: publicUser(user) });
});

app.post('/api/auth/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/auth/me', (req, res) => {
  if (!req.session.userId) return res.json({ user: null });
  const user = db.findUserById(req.session.userId);
  res.json({ user: user ? publicUser(user) : null });
});

// ---------------------------------------------------------------- email verification
// FREE feature: confirm the address on the account so receipts, alerts and team
// invites can actually be delivered.
const mailLimiter = rateLimit({ windowMs: 15 * 60_000, max: 8, message: 'Too many email requests. Try again in a few minutes.' });

app.post('/api/auth/verify/resend', requireAuth, mailLimiter, async (req, res) => {
  if (!req.user.email) return res.status(400).json({ error: 'Add an email address to your account first.' });
  if (req.user.emailVerifiedAt) return res.json({ ok: true, alreadyVerified: true });
  const r = await authmail.sendVerify(req.user, req.ip);
  if (!r.ok) return res.status(502).json({ error: 'We could not send that email right now. Try again shortly.', detail: r.error || null });
  activity.log(req.user.id, { type: 'security', title: 'Verification email sent', detail: `To ${req.user.email} via ${r.provider}.` });
  res.json({ ok: true, provider: r.provider, expiresAt: r.expiresAt, preview: r.provider === 'outbox' });
});

app.get('/api/auth/verify/:token', (req, res) => {
  const t = authmail.peek(req.params.token, 'verify');
  if (!t) return res.status(404).json({ error: 'This link is not valid. Request a new one.' });
  if (t.invalid === 'used') return res.json({ ok: true, alreadyVerified: true });
  if (t.invalid === 'expired') return res.status(410).json({ error: 'This link has expired. Request a new one.' });
  const u = db.findUserById(t.userId);
  if (!u) return res.status(404).json({ error: 'That account no longer exists.' });
  res.json({ ok: true, email: u.email, username: u.username, expiresAt: t.expiresAt });
});

app.post('/api/auth/verify', mailLimiter, (req, res) => {
  const c = authmail.consume((req.body || {}).token, 'verify');
  if (!c.ok) return res.status(400).json({ error: c.error });
  const u = db.findUserById(c.userId);
  if (!u) return res.status(404).json({ error: 'That account no longer exists.' });
  authmail.burn(c.rec);
  db.updateUser(u.id, { emailVerifiedAt: new Date().toISOString() });
  activity.log(u.id, { type: 'security', title: 'Email verified', detail: u.email });
  res.json({ ok: true, user: publicUser(db.findUserById(u.id)) });
});

// ---------------------------------------------------------------- password reset
// The response is identical whether or not the address exists, so this endpoint
// cannot be used to discover who has an account.
const RESET_ANSWER = { ok: true, message: 'If that address has an account, a reset link is on its way.' };

app.post('/api/auth/forgot', mailLimiter, async (req, res) => {
  const addr = String((req.body || {}).email || '').trim().toLowerCase();
  if (!mailer.validEmail(addr)) return res.status(400).json({ error: 'Enter a valid email address.' });
  const u = db.findUserByEmail(addr);
  if (!u) return res.json(RESET_ANSWER);
  const r = await authmail.sendReset(u, req.ip);
  activity.log(u.id, { type: 'security', title: 'Password reset requested', detail: `Link sent to ${addr} via ${r.provider}.` });
  if (!r.ok) return res.status(502).json({ error: 'We could not send that email right now. Try again shortly.' });
  res.json(RESET_ANSWER);
});

app.get('/api/auth/reset/:token', (req, res) => {
  const t = authmail.peek(req.params.token, 'reset');
  if (!t) return res.status(404).json({ error: 'This link is not valid. Request a new one.' });
  if (t.invalid === 'used') return res.status(410).json({ error: 'This link has already been used. Request a new one.' });
  if (t.invalid === 'expired') return res.status(410).json({ error: 'This link has expired. Request a new one.' });
  const u = db.findUserById(t.userId);
  if (!u) return res.status(404).json({ error: 'That account no longer exists.' });
  res.json({ ok: true, username: u.username, email: u.email, expiresAt: t.expiresAt });
});

app.post('/api/auth/reset', mailLimiter, (req, res) => {
  const b = req.body || {};
  const c = authmail.consume(b.token, 'reset');
  if (!c.ok) return res.status(400).json({ error: c.error });
  const pw = String(b.password || '');
  if (pw.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  const u = db.findUserById(c.userId);
  if (!u) return res.status(404).json({ error: 'That account no longer exists.' });
  authmail.burn(c.rec);
  db.updateUser(u.id, {
    passwordHash: bcrypt.hashSync(pw, 10),
    passwordChangedAt: new Date().toISOString(),
    emailVerifiedAt: u.emailVerifiedAt || new Date().toISOString(),
  });
  activity.log(u.id, { type: 'security', title: 'Password reset', detail: 'Reset with an emailed link.' });
  res.json({ ok: true });
});

// ---------------------------------------------------------------- mail console
// Shows how email is configured and, when no provider key is set, the local
// outbox so the whole flow can be exercised without a mail account.
app.get('/api/mail/status', requireAuth, (req, res) => {
  const st = mailer.status();
  res.json({
    ...st,
    verified: !!req.user.emailVerifiedAt,
    email: req.user.email || null,
    templates: Object.keys(mailer.TEMPLATES),
    outboxCount: mailer.outbox(200).length,
    isAdmin: !!req.user.isAdmin,
  });
});

app.get('/api/mail/outbox', requireAuth, (req, res) => {
  const mine = String(req.user.email || '').toLowerCase();
  let list = mailer.outbox(100);
  if (!req.user.isAdmin) list = list.filter((m) => String(m.to || '').toLowerCase() === mine);
  res.json({ messages: list.slice(0, 40), total: list.length });
});

app.get('/api/mail/outbox/:file', requireAuth, (req, res) => {
  const m = mailer.outboxMessage(req.params.file);
  if (!m) return res.status(404).json({ error: 'Message not found' });
  const mine = String(req.user.email || '').toLowerCase();
  if (!req.user.isAdmin && String(m.envelope.to || '').toLowerCase() !== mine) {
    return res.status(403).json({ error: 'That message is not yours' });
  }
  res.json(m);
});

app.post('/api/mail/test', requireAuth, mailLimiter, async (req, res) => {
  const to = String((req.body || {}).to || req.user.email || '').trim();
  if (!mailer.validEmail(to)) return res.status(400).json({ error: 'Enter a valid recipient address.' });
  if (!req.user.isAdmin && to.toLowerCase() !== String(req.user.email || '').toLowerCase()) {
    return res.status(403).json({ error: 'You can only send a test to your own address.' });
  }
  const r = await mailer.send({
    to,
    subject: 'Ladybug Cloud test message',
    html: mailer.layout({
      title: 'Your mail setup works',
      preheader: 'This is a test message from Ladybug Cloud.',
      body: '<p style="margin:0 0 14px;">If you are reading this, Ladybug Cloud can send email for your account.</p><p style="margin:0;color:#94a3b8;font-size:13px;">Sent through ' + mailer.escapeHtml(mailer.provider()) + '.</p>',
      cta: { label: 'Open Ladybug Cloud', url: mailer.cfg.appUrl },
    }),
    text: `Ladybug Cloud test message. Sent through ${mailer.provider()}.`,
    template: 'test',
  });
  res.status(r.ok ? 200 : 502).json(r);
});

// ---------------------------------------------------------------- account settings
// FREE feature: change your own password. Other devices are signed out too.
const pwFails = new Map(); // userId -> { n, first }
app.post('/api/account/password', requireAuth, (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  const rec = pwFails.get(req.user.id);
  if (rec && Date.now() - rec.first > 10 * 60 * 1000) pwFails.delete(req.user.id);
  const cur = pwFails.get(req.user.id);
  if (cur && cur.n >= 5) {
    return res.status(429).json({ error: 'Too many wrong attempts. Try again in a few minutes.' });
  }
  if (!currentPassword || !newPassword) return res.status(400).json({ error: 'Enter your current and new password.' });
  if (!bcrypt.compareSync(String(currentPassword), req.user.passwordHash)) {
    const f = pwFails.get(req.user.id) || { n: 0, first: Date.now() };
    f.n += 1;
    pwFails.set(req.user.id, f);
    return res.status(401).json({ error: 'Your current password is wrong.' });
  }
  const np = String(newPassword);
  if (np.length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters.' });
  if (np.length > 200) return res.status(400).json({ error: 'New password is too long.' });
  if (np === String(currentPassword)) return res.status(400).json({ error: 'Choose a password different from the current one.' });
  pwFails.delete(req.user.id);
  db.updateUser(req.user.id, { passwordHash: bcrypt.hashSync(np, 10) });
  // Sign out every other device that uses this account; keep this one.
  const signedOut = sessionStore.destroyForUser(req.user.id, req.sessionID);
  activity.log(req.user.id, { type: 'security', title: 'Password changed', detail: signedOut ? `${signedOut} other session(s) signed out.` : 'No other sessions were active.' });
  res.json({ ok: true, signedOutOthers: signedOut });
});

// PAID feature "Crash alerts": a webhook that is told when a bot goes down / comes back.
app.get('/api/account/alerts', requireAuth, (req, res) => {
  res.json({ webhook: req.user.alertWebhook || '', ...billing.featureSummary(req.user, 'alerts') });
});

app.put('/api/account/alerts', requireAuth, async (req, res) => {
  if (!billing.featureActive(req.user, 'alerts')) {
    return res.status(402).json({
      error: `Crash alerts is a paid feature ($${billing.cfg.alertsPriceUsd}/month). Buy it on the Pay page to unlock it.`,
    });
  }
  const url = String((req.body && req.body.webhook) || '').trim();
  if (!url) {
    db.updateUser(req.user.id, { alertWebhook: null });
    return res.json({ ok: true, webhook: '' });
  }
  try {
    await alerts.assertSafeUrl(url);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  db.updateUser(req.user.id, { alertWebhook: url.slice(0, 500) });
  activity.log(req.user.id, { type: 'account', title: 'Crash alert webhook saved', detail: 'Alerts will be posted to your endpoint when a bot goes down or comes back.' });
  res.json({ ok: true, webhook: url });
});

const alertTests = new Map(); // userId -> last test time
app.post('/api/account/alerts/test', requireAuth, async (req, res) => {
  if (!billing.featureActive(req.user, 'alerts')) {
    return res.status(402).json({ error: 'Crash alerts is a paid feature. Buy it on the Pay page to unlock it.' });
  }
  if (!req.user.alertWebhook) return res.status(400).json({ error: 'Save a webhook URL first.' });
  if (Date.now() - (alertTests.get(req.user.id) || 0) < 15000) {
    return res.status(429).json({ error: 'Wait a few seconds between test alerts.' });
  }
  alertTests.set(req.user.id, Date.now());
  try {
    await alerts.sendTest(req.user.alertWebhook);
    res.json({ ok: true });
  } catch (e) {
    res.status(502).json({ error: e.message || 'Could not reach the webhook.' });
  }
});

// ---------------------------------------------------------------- API keys (managed from the dashboard)
app.get('/api/account/keys', requireAuth, (req, res) => {
  const limits = billing.apiLimits(req.user);
  res.json({
    keys: apikeys.list(req.user),
    max: limits.maxKeys,
    pass: billing.featureSummary(req.user, 'api'),
    limits,
  });
});

app.post('/api/account/keys', requireAuth, (req, res) => {
  const { name, scope, expiresInDays, allowedIps } = req.body || {};
  const r = apikeys.create(req.user, { name, scope, expiresInDays, allowedIps });
  if (r.error) return res.status(r.code || 400).json({ error: r.error });
  // the full key is returned exactly once
  res.json({ ok: true, key: r.key, record: r.record });
});

app.delete('/api/account/keys/:id', requireAuth, (req, res) => {
  if (!apikeys.revoke(req.user, req.params.id)) return res.status(404).json({ error: 'Key not found' });
  res.json({ ok: true });
});

// Signed event webhooks (API Pass)
app.get('/api/account/webhooks', requireAuth, (req, res) => {
  res.json({ webhooks: webhooks.list(req.user), events: webhooks.BOT_EVENTS, limits: billing.apiLimits(req.user) });
});

app.post('/api/account/webhooks', requireAuth, async (req, res) => {
  const r = await webhooks.create(req.user, req.body || {});
  if (r.error) return res.status(r.code || 400).json({ error: r.error });
  res.json({ ok: true, webhook: r.webhook, secret: r.secret });
});

app.delete('/api/account/webhooks/:id', requireAuth, (req, res) => {
  if (!webhooks.remove(req.user, req.params.id)) return res.status(404).json({ error: 'Webhook not found' });
  res.json({ ok: true });
});

app.post('/api/account/webhooks/:id/test', requireAuth, async (req, res) => {
  const r = await webhooks.sendTest(req.user, req.params.id);
  if (!r) return res.status(404).json({ error: 'Webhook not found' });
  res.json(r);
});

app.post('/api/account/webhooks/:id/:action(enable|disable)', requireAuth, (req, res) => {
  const w = webhooks.setActive(req.user, req.params.id, req.params.action === 'enable');
  if (!w) return res.status(404).json({ error: 'Webhook not found' });
  res.json({ ok: true, webhook: w });
});

// ---------------------------------------------------------------- billing / coins
app.get('/api/billing', requireAuth, (req, res) => {
  res.json({
    ...billing.summary(req.user),
    // Plan limits, the grace window and the upgrade ladder live in lib/plans.js.
    plan: plans.summary(req.user),
    zigPerUsd: payments.get().zigPerUsd,
  });
});

app.post('/api/coins/claim', requireAuth, (req, res) => {
  const r = billing.claim(req.user);
  if (!r.ok) {
    return res.status(429).json({ error: 'You already claimed today. Come back later!', nextClaimAt: r.nextClaimAt });
  }
  try { usage.record(req.user.id, 'claims', 1); } catch (e) { /* ignore */ }
  db.save();
  res.json({ ok: true, ...r, billing: billing.summary(req.user) });
});

// Auto-claim add-on ($2/month): the server claims the daily coins for you.
app.post('/api/billing/autoclaim', requireAuth, (req, res) => {
  const b = billing.summary(req.user);
  if (b.autoClaim.active) {
    return res.status(409).json({ error: 'Auto-claim is already active.', billing: b });
  }
  if (!billing.cfg.autoClaimPaymentUrl) {
    // No checkout configured: record the intent so the admin can see it.
    if (req.user.autoClaimRequestedAt) {
      return res.status(409).json({
        error: 'Your auto-claim request is already pending. The admin will activate it shortly.',
        billing: b,
      });
    }
    req.user.autoClaimRequestedAt = Date.now();
    db.save();
    return res.json({
      ok: true,
      manual: true,
      message:
        `Auto-claim costs $${billing.cfg.autoClaimPriceUsd}/month. ` +
        'Your request has been recorded - the admin will activate it for you.',
      billing: billing.summary(req.user),
    });
  }
  const url = billing.cfg.autoClaimPaymentUrl;
  res.json({
    ok: true,
    url:
      `${url}${url.includes('?') ? '&' : '?'}plan=autoclaim` +
      `&client_reference_id=${encodeURIComponent(req.user.username)}`,
  });
});

// Extra bot slot add-on ($1/month each): stacks on top of the plan limit.
app.post('/api/billing/slots', requireAuth, (req, res) => {
  const b = billing.summary(req.user);
  const want = Math.max(1, Math.min(5, parseInt(req.body && req.body.count, 10) || 1));
  if (!billing.cfg.slotPaymentUrl) {
    // No checkout configured: record the intent so the admin can see it.
    if (req.user.slotRequestedAt) {
      return res.status(409).json({
        error: 'Your slot request is already pending. The admin will activate it shortly.',
        billing: b,
      });
    }
    req.user.slotRequestedAt = Date.now();
    req.user.slotRequestedCount = want;
    db.save();
    return res.json({
      ok: true,
      manual: true,
      message:
        `An extra bot slot costs $${billing.cfg.slotPriceUsd}/month. ` +
        'Your request has been recorded - the admin will activate it for you.',
      billing: billing.summary(req.user),
    });
  }
  const url = billing.cfg.slotPaymentUrl;
  res.json({
    ok: true,
    url:
      `${url}${url.includes('?') ? '&' : '?'}plan=slot&qty=${want}` +
      `&client_reference_id=${encodeURIComponent(req.user.username)}`,
  });
});

// ---------------------------------------------------------------- prices + payment details
// Public: USD and ZiG prices for the pricing page.
app.get('/api/prices', (req, res) => {
  res.json(payments.prices());
});

// ---------------------------------------------------------------- plans, usage & invoices
// Monetization, customer-facing half: what each plan includes, how much of it is
// used this month, and a receipt for every payment ever submitted.
app.get('/api/plans', requireAuth, (req, res) => {
  res.json({ plans: plans.catalog(), current: plans.summary(req.user) });
});

app.get('/api/billing/usage', requireAuth, (req, res) => {
  res.json(usage.view(req.user));
});

app.get('/api/billing/invoices', requireAuth, (req, res) => {
  res.json(usage.invoices(req.user));
});

app.get('/api/billing/invoices/:id', requireAuth, (req, res) => {
  const r = usage.invoice(req.user, String(req.params.id));
  if (!r) return res.status(404).json({ error: 'Invoice not found' });
  res.json(r);
});

// Switch plan. With a checkout URL configured we hand back the link; otherwise we
// record the request and point the user at the normal payment flow.
app.post('/api/billing/plan', requireAuth, (req, res) => {
  const key = String((req.body || {}).key || '');
  const plan = plans.view(key);
  if (!plan || plan.usd <= 0) {
    return res.status(400).json({ error: `Choose a paid plan: ${plans.PAID.join(', ')}.` });
  }
  const cur = plans.summary(req.user);
  if (cur.key === key) return res.status(409).json({ error: `You are already on ${plan.name}.`, plan: cur });
  req.user.planRequestedKey = key;
  req.user.planRequestedAt = Date.now();
  db.save();
  activity.log(req.user.id, { type: 'billing', title: 'Plan change requested', detail: `${plan.name} - $${plan.usd}/month.` });
  const url = billing.cfg.paymentUrl;
  if (url) {
    return res.json({
      ok: true,
      url: `${url}${url.includes('?') ? '&' : '?'}plan=${key}&client_reference_id=${encodeURIComponent(req.user.username)}`,
    });
  }
  res.json({
    ok: true,
    manual: true,
    item: key,
    plan,
    message: `${plan.name} is $${plan.usd}/month. Submit the payment on the Pay page and it switches on as soon as we confirm it.`,
  });
});

// ---------------------------------------------------------------- hub: business profile, feature requests, app rating
app.get('/api/hub/meta', requireAuth, (req, res) => res.json(hub.meta()));

app.get('/api/hub/profile', requireAuth, (req, res) => res.json(hub.profileSummary(req.user.id)));
app.put('/api/hub/profile', requireAuth, (req, res) => {
  const r = hub.setProfile(req.user.id, req.body);
  if (r.error) return res.status(400).json({ error: r.error });
  activity.log(req.user.id, { type: 'account', title: 'Business profile saved', detail: 'You told us what you use Ladybug for.' });
  res.json({ ok: true, ...hub.profileSummary(req.user.id) });
});
app.post('/api/hub/profile/skip', requireAuth, (req, res) => { hub.skipProfile(req.user.id); res.json({ ok: true }); });

app.get('/api/hub/rating', requireAuth, (req, res) => {
  const r = hub.getRating(req.user.id);
  res.json({ rating: r && r.stars ? r : null, snoozedAt: r && !r.stars ? r.snoozedAt || null : null, stats: hub.ratingStats() });
});
app.put('/api/hub/rating', requireAuth, (req, res) => {
  const r = hub.rate(req.user.id, req.body);
  if (r.error) return res.status(400).json({ error: r.error });
  activity.log(req.user.id, { type: 'account', title: `You rated Ladybug ${r.rating.stars}/5`, detail: r.rating.comment || 'Thanks for the feedback.' });
  res.json({ ok: true, rating: r.rating, stats: hub.ratingStats() });
});
app.post('/api/hub/rating/snooze', requireAuth, (req, res) => { hub.snoozeRating(req.user.id); res.json({ ok: true }); });

app.get('/api/hub/features', requireAuth, (req, res) => {
  const q = req.query || {};
  res.json({ features: hub.listFeatures(req.user.id, { status: q.status, category: q.category, mine: q.mine === '1', sort: q.sort }) });
});
app.post('/api/hub/features', requireAuth, (req, res) => {
  const r = hub.createFeature(req.user.id, req.body);
  if (r.error) return res.status(r.code || 400).json({ error: r.error, duplicateId: r.duplicateId });
  activity.log(req.user.id, { type: 'account', title: 'Feature request sent', detail: r.feature.title });
  res.json({ ok: true, feature: r.feature });
});
app.post('/api/hub/features/:id/vote', requireAuth, (req, res) => {
  const r = hub.toggleVote(req.user.id, req.params.id);
  if (r.error) return res.status(r.code || 400).json({ error: r.error });
  res.json({ ok: true, feature: r.feature });
});
app.delete('/api/hub/features/:id', requireAuth, (req, res) => {
  const r = hub.removeFeature(req.user.id, req.params.id, !!req.user.isAdmin);
  if (r.error) return res.status(r.code || 400).json({ error: r.error });
  res.json({ ok: true });
});

app.get('/api/admin/hub', requireAdmin, (req, res) => res.json(hub.adminOverview()));
app.patch('/api/admin/hub/features/:id', requireAdmin, (req, res) => {
  const r = hub.updateFeature(req.params.id, req.body || {});
  if (r.error) return res.status(r.code || 400).json({ error: r.error });
  if (r.raw && r.raw.userId && req.body && req.body.status) {
    activity.log(r.raw.userId, { type: 'account', title: `Your idea is now "${r.raw.status}"`, detail: r.raw.title + (r.raw.adminNote ? ' - ' + r.raw.adminNote : '') });
  }
  res.json({ ok: true, feature: r.feature });
});

// ---------------------------------------------------------------- saved replies (snippets)
// Belong to the account, not a bot: the same answers follow you across numbers.
app.get('/api/snippets', requireAuth, (req, res) => {
  const q = String(req.query.q || '').trim();
  const base = snippets.view2(req.user.id);
  res.json(q ? { ...base, snippets: snippets.search(req.user.id, q), query: q } : base);
});

app.post('/api/snippets', requireAuth, (req, res) => {
  const r = snippets.create(req.user.id, req.body);
  if (r.error) return res.status(r.code || 400).json({ error: r.error });
  activity.log(req.user.id, { type: 'account', title: 'Saved reply created', detail: `/${r.snippet.shortcut}` });
  res.status(201).json({ ok: true, snippet: r.snippet });
});

app.patch('/api/snippets/:id', requireAuth, (req, res) => {
  const r = snippets.update(req.user.id, req.params.id, req.body);
  if (r.error) return res.status(r.code || 400).json({ error: r.error });
  res.json({ ok: true, snippet: r.snippet });
});

app.delete('/api/snippets/:id', requireAuth, (req, res) => {
  if (!snippets.remove(req.user.id, req.params.id)) return res.status(404).json({ error: 'Snippet not found' });
  res.json({ ok: true });
});

// Called when the console inserts a snippet: counts the use and returns the filled text.
app.post('/api/snippets/:id/use', requireAuth, (req, res) => {
  const r = snippets.use(req.user.id, req.params.id, (req.body || {}).context);
  if (!r) return res.status(404).json({ error: 'Snippet not found' });
  res.json({ ok: true, ...r });
});

// Signed-in users: prices plus the admin's bank details to pay into.
app.get('/api/payments', requireAuth, (req, res) => {
  const p = payments.get();
  res.json({
    ...payments.prices(),
    bankName: p.bankName,
    accountName: p.accountName,
    accounts: p.accounts,
    instructions: p.instructions,
    reference: req.user.username,
  });
});

app.get('/api/admin/payments', requireAdmin, (req, res) => {
  res.json({ ...payments.get(), prices: payments.prices() });
});

app.put('/api/admin/payments', requireAdmin, (req, res) => {
  try {
    const p = payments.update(req.body || {});
    res.json({ ok: true, ...p, prices: payments.prices() });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---------------------------------------------------------------- contact admin (messages)
const MSG_MAX = 2000;

function cleanMessage(v) {
  return String(v == null ? '' : v).replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
}

function messageView(m) {
  return { id: m.id, from: m.from, body: m.body, at: m.at };
}

// The signed-in user's own conversation with the admin.
app.get('/api/messages', requireAuth, (req, res) => {
  const msgs = db.messagesForUser(req.user.id);
  const unread = msgs.filter((m) => m.from === 'admin' && !m.readByUser).length;
  if (req.query.markRead === '1' && unread) {
    msgs.forEach((m) => { if (m.from === 'admin') m.readByUser = true; });
    db.save();
  }
  res.json({ messages: msgs.map(messageView), unread: req.query.markRead === '1' ? 0 : unread });
});

app.get('/api/messages/unread', requireAuth, (req, res) => {
  const mine = db.messagesForUser(req.user.id).filter((m) => m.from === 'admin' && !m.readByUser).length;
  const admin = req.user.isAdmin
    ? db.allMessages().filter((m) => m.from === 'user' && !m.readByAdmin).length
    : 0;
  const pendingPayments = req.user.isAdmin ? db.allPayments().filter((x) => x.status === 'pending').length : 0;
  res.json({ unread: mine, adminUnread: admin, pendingPayments });
});

// ---------------------------------------------------------------- activity timeline
// The account-wide audit trail. Every route is scoped to req.user.id, so one account can
// never read another account's feed.
app.get('/api/activity', requireAuth, (req, res) => {
  const r = activity.list(req.user.id, {
    limit: req.query.limit,
    before: req.query.before,
    type: req.query.type,
    q: req.query.q,
  });
  res.json(r);
});

app.post('/api/activity/seen', requireAuth, (req, res) => {
  const ids = req.body && Array.isArray(req.body.ids) ? req.body.ids.slice(0, 500) : null;
  res.json(activity.markSeen(req.user.id, ids));
});

app.post('/api/activity/clear', requireAuth, (req, res) => {
  res.json(activity.clear(req.user.id));
});

app.get('/api/activity/export.csv', requireAuth, (req, res) => {
  const body = activity.csv(req.user.id, { type: req.query.type, q: req.query.q });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="ladybug-activity.csv"');
  res.send(body);
});

// ---------------------------------------------------------------- command palette search
const searchLimit = rateLimit({ windowMs: 60 * 1000, max: 120, message: 'Too many searches - slow down a moment.' });

app.get('/api/search', requireAuth, searchLimit, (req, res) => {
  res.json(siteSearch.search(req.user, req.query.q));
});

app.post('/api/messages', requireAuth, (req, res) => {
  const body = cleanMessage(req.body && req.body.body);
  if (!body) return res.status(400).json({ error: 'Write a message first.' });
  if (body.length > MSG_MAX) return res.status(400).json({ error: `Message is too long (max ${MSG_MAX} characters).` });
  const recent = db.messagesForUser(req.user.id).filter((m) => m.from === 'user' && Date.now() - m.at < 60 * 1000);
  if (recent.length >= 5) return res.status(429).json({ error: 'Slow down - please wait a minute before sending more.' });
  const msg = db.addMessage({
    id: uid(),
    userId: req.user.id,
    from: 'user',
    body,
    at: Date.now(),
    readByAdmin: false,
    readByUser: true,
  });
  res.json({ ok: true, message: messageView(msg) });
});

// Admin inbox: one row per user who has written or been written to.
app.get('/api/admin/messages', requireAdmin, (req, res) => {
  const byUser = new Map();
  for (const m of db.allMessages()) {
    if (!byUser.has(m.userId)) byUser.set(m.userId, []);
    byUser.get(m.userId).push(m);
  }
  const threads = [];
  for (const [userId, msgs] of byUser) {
    const u = db.findUserById(userId);
    if (!u) continue;
    const last = msgs[msgs.length - 1];
    threads.push({
      userId,
      username: u.username,
      email: u.email || '',
      count: msgs.length,
      unread: msgs.filter((m) => m.from === 'user' && !m.readByAdmin).length,
      last: { from: last.from, body: last.body.slice(0, 140), at: last.at },
    });
  }
  threads.sort((a, b) => b.last.at - a.last.at);
  res.json({ threads, unread: threads.reduce((n, t) => n + t.unread, 0) });
});

app.get('/api/admin/messages/:userId', requireAdmin, (req, res) => {
  const u = db.findUserById(req.params.userId);
  if (!u) return res.status(404).json({ error: 'User not found' });
  const msgs = db.messagesForUser(u.id);
  if (msgs.some((m) => m.from === 'user' && !m.readByAdmin)) {
    msgs.forEach((m) => { if (m.from === 'user') m.readByAdmin = true; });
    db.save();
  }
  res.json({ user: publicUser(u), messages: msgs.map(messageView) });
});

app.post('/api/admin/messages/:userId', requireAdmin, (req, res) => {
  const u = db.findUserById(req.params.userId);
  if (!u) return res.status(404).json({ error: 'User not found' });
  const body = cleanMessage(req.body && req.body.body);
  if (!body) return res.status(400).json({ error: 'Write a message first.' });
  if (body.length > MSG_MAX) return res.status(400).json({ error: `Message is too long (max ${MSG_MAX} characters).` });
  // replying implies the user's earlier messages were read
  db.messagesForUser(u.id).forEach((m) => { if (m.from === 'user') m.readByAdmin = true; });
  const msg = db.addMessage({
    id: uid(),
    userId: u.id,
    from: 'admin',
    body,
    at: Date.now(),
    readByAdmin: true,
    readByUser: false,
  });
  res.json({ ok: true, message: messageView(msg) });
});

app.delete('/api/admin/messages/:userId', requireAdmin, (req, res) => {
  db.deleteThread(req.params.userId);
  res.json({ ok: true });
});

// ---------------------------------------------------------------- payment submissions
// A user reports a transfer ("I paid"); the admin approves it in one click and the
// plan is switched on automatically, instead of hand-editing the user row.
const PAY_ITEMS = ['unlimited', 'autoclaim', 'slot', 'envvars', 'alerts', 'uptime', 'parental', 'bizguard', 'api', ...plans.PAID.filter((k) => k !== 'starter'), ...billing.cfg.packs.map((p) => p.key)];

function paymentView(x) {
  const u = db.findUserById(x.userId);
  return {
    id: x.id, userId: x.userId, username: u ? u.username : '(deleted)',
    item: x.item, itemName: x.itemName, qty: x.qty, currency: x.currency, amount: x.amount, amountUsd: x.amountUsd,
    reference: x.reference, status: x.status, createdAt: x.createdAt, decidedAt: x.decidedAt || null, reason: x.reason || '',
  };
}

/** Switch on whatever the user paid for. Returns a short human description. */
function applyPurchase(u, item, qty) {
  const at = Date.now();
  if (item === 'unlimited') {
    const base = u.subscriptionUntil && u.subscriptionUntil > at ? u.subscriptionUntil : at;
    u.subscriptionUntil = base + billing.cfg.subscriptionDays * billing.DAY;
    plans.grantPlan(u, 'starter', billing.cfg.subscriptionDays);
    return `Unlimited for ${billing.cfg.subscriptionDays} days`;
  }
  if (plans.PLANS[item] && item !== 'free') {
    const r = plans.grantPlan(u, item, plans.PLANS[item].days());
    u.planRequestedKey = null;
    u.planRequestedAt = null;
    return `${plans.PLANS[item].name} plan for ${r ? r.days : 0} days`;
  }
  if (item === 'autoclaim') {
    billing.grantAutoClaim(u, billing.cfg.autoClaimDays);
    u.autoClaimRequestedAt = null;
    return `Auto-claim for ${billing.cfg.autoClaimDays} days`;
  }
  if (billing.FEATURES[item]) {
    const days = billing.FEATURES[item].days();
    billing.grantFeature(u, item, days);
    const label = { envvars: 'Custom bot settings', alerts: 'Crash alerts', uptime: 'Uptime history', parental: 'Parental Guide', bizguard: 'Business Guard', api: 'API Pass' }[item];
    return `${label} for ${days} days`;
  }
  if (billing.packByKey(item)) {
    const added = billing.grantPack(u, item, qty);
    return `${added} bought coins added`;
  }
  billing.grantExtraSlots(u, qty, billing.cfg.slotDays);
  u.slotRequestedAt = null;
  u.slotRequestedCount = null;
  return `${qty} extra bot slot${qty > 1 ? 's' : ''} for ${billing.cfg.slotDays} days`;
}

function notifyUser(userId, body) {
  db.addMessage({ id: uid(), userId, from: 'admin', body, at: Date.now(), readByAdmin: true, readByUser: false });
}

app.get('/api/payments/mine', requireAuth, (req, res) => {
  const mine = db.allPayments().filter((x) => x.userId === req.user.id).slice(-10).reverse();
  res.json({ payments: mine.map(paymentView) });
});

app.post('/api/payments/submit', requireAuth, (req, res) => {
  const b = req.body || {};
  const item = String(b.item || '');
  if (!PAY_ITEMS.includes(item)) return res.status(400).json({ error: 'Choose what you paid for.' });
  const qty = item === 'slot' || billing.packByKey(item) ? Math.max(1, Math.min(5, parseInt(b.qty, 10) || 1)) : 1;
  const cfgPay = payments.get();
  const currency = cfgPay.accounts.map((a) => a.currency).find((c) => c.toLowerCase() === String(b.currency || '').toLowerCase());
  if (!currency) return res.status(400).json({ error: 'Choose the currency you paid in.' });
  const reference = String(b.reference || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80);
  if (reference.length < 3) return res.status(400).json({ error: 'Enter the transaction reference or the name/number you paid from.' });
  const pending = db.allPayments().filter((x) => x.userId === req.user.id && x.status === 'pending');
  if (pending.length >= 3) return res.status(429).json({ error: 'You already have 3 payments waiting for approval.' });
  const price = payments.prices().items.find((i) => i.key === item);
  const usd = price.usd * qty;
  const amount = currency.toLowerCase() === 'zig' ? payments.toZig(usd) : usd;
  const rec = db.addPayment({
    id: uid(), userId: req.user.id, item, itemName: price.name, qty, currency, amount, amountUsd: usd,
    reference, status: 'pending', createdAt: Date.now(),
  });
  activity.log(req.user.id, { type: 'billing', title: 'Payment submitted', detail: `${price.name}${qty > 1 ? ' x' + qty : ''} - ${currency} ${amount} (ref ${reference}). Waiting for approval.`, meta: { item, amount, currency } });
  res.json({ ok: true, payment: paymentView(rec) });
});

app.get('/api/admin/payment-requests', requireAdmin, (req, res) => {
  const all = db.allPayments().slice().reverse();
  const pending = all.filter((x) => x.status === 'pending').map(paymentView).reverse(); // oldest first
  res.json({ pending, recent: all.filter((x) => x.status !== 'pending').slice(0, 15).map(paymentView) });
});

app.post('/api/admin/payment-requests/:id/approve', requireAdmin, (req, res) => {
  const x = db.findPayment(req.params.id);
  if (!x) return res.status(404).json({ error: 'Payment not found' });
  if (x.status !== 'pending') return res.status(409).json({ error: `Already ${x.status}.` });
  const u = db.findUserById(x.userId);
  if (!u) return res.status(404).json({ error: 'User no longer exists' });
  const what = applyPurchase(u, x.item, x.qty);
  x.status = 'approved';
  x.decidedAt = Date.now();
  notifyUser(u.id, `Payment confirmed (${x.currency} ${x.amount}, ref ${x.reference}). Activated: ${what}. Thank you!`);
  activity.log(u.id, { type: 'billing', title: 'Payment approved', detail: `${x.itemName || x.item} - ${x.currency} ${x.amount}. Activated: ${what}.`, meta: { item: x.item, amount: x.amount, currency: x.currency } });
  db.save();
  if (u.email) {
    mailer.sendTemplate('receipt', u.email, {
      username: u.username,
      item: `${x.itemName || x.item}${x.qty > 1 ? ' x' + x.qty : ''}`,
      amount: `${x.currency} ${x.amount}`,
      reference: x.reference,
      date: new Date().toISOString().slice(0, 10),
    }).then((r) => { if (!r.ok) console.warn('[mail] receipt send failed for', u.username, '-', r.error); }).catch(() => {});
  }
  res.json({ ok: true, payment: paymentView(x), activated: what });
});

app.post('/api/admin/payment-requests/:id/reject', requireAdmin, (req, res) => {
  const x = db.findPayment(req.params.id);
  if (!x) return res.status(404).json({ error: 'Payment not found' });
  if (x.status !== 'pending') return res.status(409).json({ error: `Already ${x.status}.` });
  const reason = String((req.body && req.body.reason) || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);
  x.status = 'rejected';
  x.decidedAt = Date.now();
  x.reason = reason;
  notifyUser(x.userId, `We could not confirm your payment (${x.currency} ${x.amount}, ref ${x.reference}).${reason ? ' Reason: ' + reason : ''} Reply here if you need help.`);
  activity.log(x.userId, { type: 'billing', title: 'Payment rejected', detail: `${x.itemName || x.item} - ${x.currency} ${x.amount}.${reason ? ' Reason: ' + reason : ''}` });
  db.save();
  res.json({ ok: true, payment: paymentView(x) });
});

// ---------------------------------------------------------------- referrals
const REF_MIN_MS = () => billing.cfg.refMinUptimeMin * 60 * 1000;

function maskName(n) {
  n = String(n || '');
  return n.slice(0, 2) + '*'.repeat(Math.max(2, Math.min(6, n.length - 2)));
}

app.get('/api/referrals', requireAuth, (req, res) => {
  const mine = db.data.users.filter((u) => u.referredBy === req.user.id);
  const monthAgo = Date.now() - 30 * billing.DAY;
  const rewardedMonth = mine.filter((u) => u.referralStatus === 'rewarded' && u.referralRewardedAt > monthAgo).length;
  res.json({
    code: req.user.username,
    referrerCoins: billing.cfg.refReferrerCoins,
    friendCoins: billing.cfg.refFriendCoins,
    minUptimeMin: billing.cfg.refMinUptimeMin,
    cap: billing.cfg.refMonthlyCap,
    rewardedMonth,
    invited: mine.length,
    earned: mine.filter((u) => u.referralStatus === 'rewarded').length * billing.cfg.refReferrerCoins,
    friends: mine.slice(-20).reverse().map((u) => ({
      name: maskName(u.username),
      status: u.referralStatus === 'rewarded' ? 'rewarded' : u.referralStatus === 'blocked' ? 'blocked' : 'waiting',
      at: u.createdAt,
    })),
  });
});

app.get('/api/admin/referrals', requireAdmin, (req, res) => {
  const rows = db.data.users.filter((u) => u.referredBy).map((u) => {
    const r = db.findUserById(u.referredBy);
    return {
      username: u.username, referrer: r ? r.username : '(deleted)', status: u.referralStatus || 'pending',
      note: u.referralNote || '', joined: u.createdAt, rewardedAt: u.referralRewardedAt || null, welcome: !!u.referralWelcome,
    };
  }).reverse();
  res.json({
    referrals: rows,
    rewarded: rows.filter((x) => x.status === 'rewarded').length,
    coinsGiven: rows.filter((x) => x.status === 'rewarded').length * billing.cfg.refReferrerCoins + rows.filter((x) => x.welcome).length * billing.cfg.refFriendCoins,
  });
});

/** Pay the referrer once the invited friend's bot has really been online for a while. */
function referralTick() {
  let changed = false;
  for (const u of db.data.users) {
    if (!u.referredBy || u.referralStatus !== 'pending') continue;
    const ref = db.findUserById(u.referredBy);
    if (!ref) { u.referralStatus = 'blocked'; u.referralNote = 'Referrer deleted'; changed = true; continue; }
    const myBots = db.botsForUser(u.id);
    const qualified = myBots.find((b) => {
      if (!b.sessionId) return false;
      const st = bots.status(b.id);
      return st.running && st.status === 'running' && st.startedAt && Date.now() - st.startedAt >= REF_MIN_MS();
    });
    if (!qualified) continue;
    // same WhatsApp session as one of the referrer's bots = same person
    const refSessions = new Set(db.botsForUser(ref.id).map((b) => b.sessionId).filter(Boolean));
    if (refSessions.has(qualified.sessionId)) { u.referralStatus = 'blocked'; u.referralNote = 'Same WhatsApp session as the referrer'; changed = true; continue; }
    const monthAgo = Date.now() - 30 * billing.DAY;
    const doneMonth = db.data.users.filter((x) => x.referredBy === ref.id && x.referralStatus === 'rewarded' && x.referralRewardedAt > monthAgo).length;
    if (doneMonth >= billing.cfg.refMonthlyCap) continue; // stays pending until the window frees up
    billing.grantBonus(ref, billing.cfg.refReferrerCoins, `Referral reward (${maskName(u.username)})`);
    u.referralStatus = 'rewarded';
    u.referralRewardedAt = Date.now();
    notifyUser(ref.id, `Your friend ${maskName(u.username)} got their bot online. You earned ${billing.cfg.refReferrerCoins} bonus coins. Thanks for spreading the word!`);
    changed = true;
  }
  if (changed) db.save();
}

// ---------------------------------------------------------------- user bots
app.get('/api/bots', requireAuth, (req, res) => {
  const list = team.botsForUser(req.user).map((b) => botView(b, req.user));
  res.json({
    bots: list,
    limit: billing.botLimitFor(req.user),
    sharedCount: list.filter((b) => b.role && b.role !== 'owner').length,
  });
});

/**
 * Shared bot helpers (dashboard + public API). Return { code, body }.
 */
// WhatsApp console accounts: a user can link up to this many numbers from the web client.
const WEB_ACCOUNT_LIMIT = Math.max(1, parseInt(process.env.WEB_ACCOUNT_LIMIT || '12', 10) || 12);
// Set WEB_LINK_RESPECT_BOT_LIMIT=1 to make console links obey the paid bot-slot limit again.
const WEB_RESPECT_BOT_LIMIT = process.env.WEB_LINK_RESPECT_BOT_LIMIT === '1';

function createBotFor(user, { name, sessionId }, opts = {}) {
  // Parental Guide devices are limited by the Parental Guide pass, not by bot slots, and never count against them.
  const owned = db.botsForUser(user.id).filter((b) => opts.guardian || !b.guardian);
  const planLimit = billing.botLimitFor(user);
  const limit = opts.web && !WEB_RESPECT_BOT_LIMIT ? Math.max(planLimit, WEB_ACCOUNT_LIMIT) : planLimit;
  if (!opts.guardian && opts.web && owned.length >= WEB_ACCOUNT_LIMIT) {
    return { code: 403, body: { error: `You can link up to ${WEB_ACCOUNT_LIMIT} WhatsApp accounts. Remove one to link another.`, limit: WEB_ACCOUNT_LIMIT } };
  }
  if (!opts.guardian && owned.length >= limit) {
    return {
      code: 403,
      body: {
        error:
          `Bot limit reached (${limit}). Add an extra slot for $${billing.cfg.slotPriceUsd}/month, ` +
          'upgrade to Unlimited, or contact the admin.',
        limit,
      },
    };
  }
  if (!name || !String(name).trim()) return { code: 400, body: { error: 'Bot name is required' } };
  if (!sessionId || !String(sessionId).trim()) return { code: 400, body: { error: 'Session ID is required' } };

  // One WhatsApp session = one connection. Reusing a session across bots makes
  // WhatsApp answer with "Stream Errored (conflict)" and both bots flap forever.
  const clash = db
    .listBots()
    .find((b) => b.sessionId && b.sessionId === String(sessionId).trim());
  if (clash) {
    return {
      code: 409,
      body: { error: `That session ID is already used by the bot "${clash.name}". Each bot needs its own WhatsApp session.` },
    };
  }

  const bot = {
    id: uid(),
    userId: user.id,
    name: String(name).trim().slice(0, 40),
    sessionId: String(sessionId).trim(),
    autoRestart: true,
    createdAt: new Date().toISOString(),
    status: 'stopped',
    ...(opts.guardian ? { guardian: true, guardianKind: opts.guardianKind === 'business' ? 'business' : 'parent' } : {}),
  };
  db.addBot(bot);
  devices.record(user, { sessionId: bot.sessionId, source: 'bot', botId: bot.id });
  if (opts.guardian) markGuardianDevice(user, bot.sessionId);
  return { code: 200, body: { ok: true, bot: botView(bot) } };
}

function wipeSessionFolder(bot) {
  try { fs.rmSync(bots.sessionDirFor(bot), { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

function deleteBotFor(bot) {
  // keep the linked number so the user can restore it later
  const owner = db.findUserById(bot.userId);
  if (owner && bot.sessionId) devices.record(owner, { sessionId: bot.sessionId, source: 'bot-deleted' });
  bots.stop(bot.id);
  db.deleteBot(bot.id);
  if (bot.guardian) { try { parental.remove(bot.id); } catch (e) { /* ignore */ } try { bizguard.remove(bot.id); } catch (e) { /* ignore */ } if (owner) markGuardianDevice(owner, bot.sessionId); }
  try { require('./lib/customcommands').purge(bot.id); } catch (e) { /* ignore */ }
  try { require('./lib/wa-book').purge(bot.id); } catch (e) { /* ignore */ }
  try { require('./lib/chat-archive').purge(bot.id); } catch (e) { /* ignore */ }
  try { require('./lib/chat-ledger').purge(bot.id); } catch (e) { /* ignore */ }
  return { code: 200, body: { ok: true } };
}

/** Hide session ids and custom env values from log text. */
function logScrubber(bot) {
  const secrets = [bot.sessionId, ...Object.values(bot.env || {})]
    .map((v) => String(v || ''))
    .filter((v) => v.length >= 6);
  return (line) => {
    let out = String(line).replace(/Ladybug![A-Za-z0-9+/=_-]{8,}/g, 'Ladybug![hidden]');
    for (const sec of secrets) out = out.split(sec).join('[hidden]');
    return out;
  };
}

app.post('/api/bots', requireAuth, (req, res) => {
  const r = createBotFor(req.user, req.body || {});
  res.status(r.code).json(r.body);
});

/**
 * Load a bot the caller is allowed to touch.
 *
 * `need` is the lowest team role that may call this route:
 *   'viewer' (default) — reading chats, contacts, media
 *   'agent'            — sending, labelling, notes, follow-ups
 *   'owner'            — settings, session, privacy, delete, team
 * The resolved role is left on `req.botRole` so handlers can branch on it.
 */
function ownBot(req, res, need) {
  const bot = db.findBotById(req.params.id);
  if (!bot) {
    res.status(404).json({ error: 'Bot not found' });
    return null;
  }
  const role = team.roleFor(bot, req.user);
  if (!role) {
    res.status(403).json({ error: 'You do not have access to this bot' });
    return null;
  }
  const want = need || 'viewer';
  if (team.rank(role) < team.rank(want)) {
    res.status(403).json({
      error: want === 'owner'
        ? 'Only the owner can change this bot'
        : 'You have view-only access to this bot',
      role,
      need: want,
    });
    return null;
  }
  req.botRole = role;
  return bot;
}

// ---------------------------------------------------------------- team access
// A bot can be shared with other accounts. `owner` is the creator, `agent` can
// send and work the chats, `viewer` is read-only. Invites are one-time tokens.

app.get('/api/bots/:id/team', requireAuth, (req, res) => {
  const bot = ownBot(req, res);
  if (!bot) return;
  res.json({
    members: team.listMembers(bot),
    invites: team.roleFor(bot, req.user) === 'owner' ? team.listInvites(bot.id) : [],
    summary: team.summary(bot, req.user),
    roles: team.ROLES.map((r) => ({ id: r, label: team.LABEL[r] })),
    max: team.MAX_MEMBERS,
  });
});

app.post('/api/bots/:id/team/invite', requireAuth, async (req, res) => {
  const bot = ownBot(req, res, 'owner');
  if (!bot) return;
  if (bot.guardian) return res.status(403).json({ error: 'A Parental Guide device cannot be shared with other accounts.' });
  const r = team.invite(bot, req.user, req.body || {});
  if (r.code !== 200 || !r.body || !r.body.invite) return res.status(r.code).json(r.body);
  // Email the invite. A mail failure must not fail the invite itself, so the
  // link is always returned and the UI can fall back to copy-and-paste.
  const sent = await authmail.sendInvite({ invite: r.body.invite, bot, inviter: req.user });
  res.status(r.code).json({
    ...r.body,
    emailed: !!sent.ok,
    emailError: sent.ok ? null : sent.error || null,
    mailProvider: sent.provider || null,
  });
});

app.delete('/api/bots/:id/team/invite/:inviteId', requireAuth, (req, res) => {
  const bot = ownBot(req, res, 'owner');
  if (!bot) return;
  const r = team.revokeInvite(bot, req.params.inviteId);
  res.status(r.code).json(r.body);
});

app.patch('/api/bots/:id/team/:userId', requireAuth, (req, res) => {
  const bot = ownBot(req, res, 'owner');
  if (!bot) return;
  const r = team.setRole(bot, req.user, req.params.userId, (req.body || {}).role);
  res.status(r.code).json(r.body);
});

app.delete('/api/bots/:id/team/:userId', requireAuth, (req, res) => {
  const bot = ownBot(req, res, 'owner');
  if (!bot) return;
  const r = team.remove(bot, req.user, req.params.userId);
  res.status(r.code).json(r.body);
});

app.post('/api/bots/:id/team/transfer', requireAuth, (req, res) => {
  const bot = ownBot(req, res, 'owner');
  if (!bot) return;
  const r = team.transfer(bot, req.user, (req.body || {}).userId);
  res.status(r.code).json(r.body);
});

// Leave a bot you were invited to. The owner cannot leave their own bot.
app.post('/api/bots/:id/team/leave', requireAuth, (req, res) => {
  const bot = db.findBotById(req.params.id);
  if (!bot) return res.status(404).json({ error: 'Bot not found' });
  const role = team.roleFor(bot, req.user);
  if (!role) return res.status(403).json({ error: 'You do not have access to this bot' });
  if (bot.userId === req.user.id) return res.status(400).json({ error: 'You own this bot, so you cannot leave it.' });
  const r = team.remove(bot, req.user, req.user.id);
  res.status(r.code).json(r.body);
});

// What is waiting for me: pending invites addressed to my email.
app.get('/api/team/invites', requireAuth, (req, res) => {
  const mine = String(req.user.email || '').trim().toLowerCase();
  if (!mine) return res.json({ invites: [] });
  const t = Date.now();
  const list = (db.data.invites || [])
    .filter((i) => i.email === mine && !i.acceptedAt && !i.revokedAt && i.expiresAt > t)
    .map((i) => {
      const b = db.findBotById(i.botId);
      const owner = b ? db.findUserById(b.userId) : null;
      return {
        id: i.id,
        role: i.role,
        roleLabel: team.LABEL[i.role] || 'Viewer',
        expiresAt: i.expiresAt,
        botId: i.botId,
        botName: b ? b.name : 'Deleted bot',
        ownerName: owner ? owner.username : '',
        link: '/#/join?invite=' + i.token,
      };
    });
  res.json({ invites: list });
});

app.post('/api/team/accept', requireAuth, (req, res) => {
  const r = team.accept(req.user, (req.body || {}).token);
  res.status(r.code).json(r.body);
});

// Preview an invite before signing in, so the join page can say what it is for.
app.get('/api/team/invite/:token', (req, res) => {
  const i = team.findInviteByToken(req.params.token);
  if (!i) return res.status(404).json({ error: 'This invite is invalid or has expired.' });
  const bot = db.findBotById(i.botId);
  if (!bot) return res.status(404).json({ error: 'That bot no longer exists.' });
  const owner = db.findUserById(bot.userId);
  res.json({
    ok: true,
    email: i.email,
    role: i.role,
    roleLabel: team.LABEL[i.role],
    botName: bot.name,
    ownerName: owner ? owner.username : 'the owner',
    expiresAt: i.expiresAt,
  });
});

// Uptime history: everyone sees 24 hours, the paid pass unlocks 30 days.
app.get('/api/bots/:id/uptime', requireAuth, (req, res) => {
  const bot = ownBot(req, res);
  if (!bot) return;
  const owner = db.findUserById(bot.userId);
  const full = billing.featureActive(owner, 'uptime');
  res.json({ ...uptime.report(bot, full), summary: billing.featureSummary(owner, 'uptime') });
});

// Paid feature: custom environment variables per bot ("Custom bot settings").
app.get('/api/bots/:id/env', requireAuth, (req, res) => {
  const bot = ownBot(req, res);
  if (!bot) return;
  const owner = db.findUserById(bot.userId);
  res.json({
    env: bot.env || {},
    active: billing.featureActive(owner, 'envvars'),
    summary: billing.featureSummary(owner, 'envvars'),
    max: envvars.MAX_VARS,
  });
});

function setBotEnvFor(bot, input) {
  const owner = db.findUserById(bot.userId);
  if (!billing.featureActive(owner, 'envvars')) {
    return {
      code: 402,
      body: { error: `Custom bot settings is a paid feature ($${billing.cfg.envPriceUsd}/month). Buy it on the Pay page to unlock it.` },
    };
  }
  const r = envvars.sanitize(input);
  if (!r.ok) return { code: 400, body: { error: r.error } };
  db.updateBot(bot.id, { env: r.env });
  const running = bots.status(bot.id).running;
  return {
    code: 200,
    body: {
      ok: true,
      env: r.env,
      restartNeeded: running,
      message: running ? 'Saved. Restart the bot to apply the new settings.' : 'Saved. They apply the next time the bot starts.',
    },
  };
}

app.put('/api/bots/:id/env', requireAuth, (req, res) => {
  const bot = ownBot(req, res);
  if (!bot) return;
  const r = setBotEnvFor(bot, req.body && req.body.env);
  res.status(r.code).json(r.body);
});

function patchBotFor(bot, body) {
  body = body || {};
  const patch = {};
  if (body.name) patch.name = String(body.name).trim().slice(0, 40);
  if (typeof body.sessionId === 'string' && body.sessionId.trim()) {
    const nextSession = body.sessionId.trim();
    const clash = db
      .listBots()
      .find((b) => b.id !== bot.id && b.sessionId && b.sessionId === nextSession);
    if (clash) {
      return {
        code: 409,
        body: { error: `That session ID is already used by the bot "${clash.name}". Each bot needs its own WhatsApp session.` },
      };
    }
    patch.sessionId = nextSession;
  }
  if (typeof body.autoRestart === 'boolean') patch.autoRestart = body.autoRestart;
  const sessionChanged = patch.sessionId && patch.sessionId !== bot.sessionId;
  if (sessionChanged) {
    // A different WhatsApp account must never inherit the old account's key files.
    if (bots.status(bot.id).running) {
      return { code: 409, body: { error: 'Stop the bot before changing its WhatsApp session.' } };
    }
    wipeSessionFolder(bot);
  }
  db.updateBot(bot.id, patch);
  if (sessionChanged) {
    const owner = db.findUserById(bot.userId);
    if (owner) devices.record(owner, { sessionId: patch.sessionId, source: 'bot', botId: bot.id });
  }
  return { code: 200, body: { ok: true, bot: botView(db.findBotById(bot.id)) } };
}

app.patch('/api/bots/:id', requireAuth, (req, res) => {
  const bot = ownBot(req, res, 'owner');
  if (!bot) return;
  const r = patchBotFor(bot, req.body);
  res.status(r.code).json(r.body);
});

app.delete('/api/bots/:id', requireAuth, (req, res) => {
  const bot = ownBot(req, res, 'owner');
  if (!bot) return;
  const r = deleteBotFor(bot);
  res.status(r.code).json(r.body);
});

/**
 * Shared bot-control helpers. Used by both the dashboard routes (/api/bots/...)
 * and the public API (/api/v1/bots/...). Each returns { code, body }.
 */
function startBotFor(bot, fallbackUser) {
  // Safety net: if another bot is still running on the same session, stop it
  // first. Two sockets on one session always end in a conflict loop.
  const twin = db
    .listBots()
    .find((b) => b.id !== bot.id && b.sessionId && b.sessionId === bot.sessionId);
  if (twin && bots.status(twin.id).running) {
    bots.stop(twin.id);
    db.updateBot(twin.id, { status: 'stopped' });
  }

  const owner = db.findUserById(bot.userId) || fallbackUser;
  const auth = billing.authorize(owner, bot);
  if (!auth.ok) return { code: 402, body: { error: auth.reason, billing: billing.summary(owner) } };
  if (auth.charged) db.save();
  db.updateBot(bot.id, { status: 'running', suspendedReason: null, ...(auth.until ? { coinPaidUntil: auth.until } : {}) });
  const r = bots.start(db.findBotById(bot.id));
  if (!r.ok) return { code: 400, body: { error: r.error } };
  try { usage.record(bot.userId, 'botStarts', 1); } catch (e) { /* ignore */ }
  return { code: 200, body: { ok: true, preparing: !!r.preparing, message: r.message, status: bots.status(bot.id) } };
}

function stopBotFor(bot) {
  db.updateBot(bot.id, { status: 'stopped' });
  bots.stop(bot.id);
  return { code: 200, body: { ok: true, status: bots.status(bot.id) } };
}

function restartBotFor(bot, fallbackUser) {
  const owner = db.findUserById(bot.userId) || fallbackUser;
  const auth = billing.authorize(owner, bot);
  if (!auth.ok) return { code: 402, body: { error: auth.reason, billing: billing.summary(owner) } };
  if (auth.charged) db.save();
  db.updateBot(bot.id, { status: 'running', suspendedReason: null, ...(auth.until ? { coinPaidUntil: auth.until } : {}) });
  bots.restart(db.findBotById(bot.id));
  return { code: 200, body: { ok: true } };
}

app.post('/api/bots/:id/start', requireAuth, (req, res) => {
  const bot = ownBot(req, res);
  if (!bot) return;
  const r = startBotFor(bot, req.user);
  res.status(r.code).json(r.body);
});

app.post('/api/bots/:id/stop', requireAuth, (req, res) => {
  const bot = ownBot(req, res);
  if (!bot) return;
  const r = stopBotFor(bot);
  res.status(r.code).json(r.body);
});

app.post('/api/bots/:id/restart', requireAuth, (req, res) => {
  const bot = ownBot(req, res);
  if (!bot) return;
  const r = restartBotFor(bot, req.user);
  res.status(r.code).json(r.body);
});

app.get('/api/bots/:id/logs', requireAuth, (req, res) => {
  const bot = ownBot(req, res);
  if (!bot) return;
  res.json({ logs: bots.logs(bot.id, parseInt(req.query.limit || '200', 10)), status: bots.status(bot.id) });
});

// Free feature: download the bot's full log buffer as a plain-text file.
// Secrets (session IDs, custom env var values) are scrubbed before sending.
app.get('/api/bots/:id/logs/download', requireAuth, (req, res) => {
  const bot = ownBot(req, res);
  if (!bot) return;
  const scrub = logScrubber(bot);
  const entries = bots.logs(bot.id, 100000);
  const st = bots.status(bot.id);
  const header = [
    `Ladybug Cloud - logs for "${bot.name}"`,
    `Exported: ${new Date().toISOString()}`,
    `Status: ${st && st.status ? st.status : 'unknown'}`,
    `Lines: ${entries.length} (the last 600 lines are kept per bot)`,
    '='.repeat(60),
    '',
  ];
  const body = entries.map(
    (l) => `[${new Date(l.t).toISOString()}] ${l.stream === 'stderr' ? 'ERR' : 'OUT'} ${scrub(l.line)}`
  );
  const safeName = String(bot.name || 'bot').replace(/[^a-z0-9_-]+/gi, '_').slice(0, 40) || 'bot';
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
  res.set({
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Disposition': `attachment; filename="${safeName}-logs-${stamp}.txt"`,
    'Cache-Control': 'no-store',
  });
  res.send(header.concat(body).join('\n') + '\n');
});

app.delete('/api/bots/:id/logs', requireAuth, (req, res) => {
  const bot = ownBot(req, res);
  if (!bot) return;
  bots.clearLogs(bot.id);
  res.json({ ok: true });
});

// ---------------------------------------------------------------- sessions
// In-browser session generator: request a pairing code, then poll for the
// finished `Ladybug!...` session id.
const pairOwners = new Map(); // jobId -> userId (a pairing job is only readable by whoever started it)
function pairingFor(user, job) {
  // Save the finished session as a linked device so it can be restored later.
  if (job && job.status === 'ready' && job.sessionId) {
    const dev = devices.record(user, { sessionId: job.sessionId, source: 'pairing' });
    if (dev) job.device = devices.view(dev);
  }
  return job;
}
app.post('/api/session/pair', requireAuth, (req, res) => {
  try {
    const job = sessiongen.start((req.body || {}).phone);
    pairOwners.set(job.id, req.user.id);
    setTimeout(() => pairOwners.delete(job.id), 30 * 60_000).unref();
    res.json({ ok: true, job });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.get('/api/session/pair/:id', requireAuth, (req, res) => {
  const job = pairOwners.get(req.params.id) === req.user.id ? sessiongen.get(req.params.id) : null;
  if (!job) return res.status(404).json({ error: 'Pairing job not found or expired.' });
  res.json({ job: pairingFor(req.user, job) });
});

app.delete('/api/session/pair/:id', requireAuth, (req, res) => {
  if (pairOwners.get(req.params.id) === req.user.id) sessiongen.cancel(req.params.id);
  res.json({ ok: true });
});

// ---------------------------------------------------------------- web console ("WhatsApp Web" for a bot's number)
const webconsole = require('./lib/webconsole');
app.get('/api/bots/:id/web/chats', requireAuth, (req, res) => { const b = ownBot(req, res); if (b) webconsole.chats(b, req, res); });
app.get('/api/bots/:id/web/messages', requireAuth, (req, res) => { const b = ownBot(req, res); if (b) webconsole.messages(b, req, res); });
app.post('/api/bots/:id/web/send', requireAuth, (req, res) => { const b = ownBot(req, res, 'agent'); if (b) webconsole.send(b, req, res); });
app.post('/api/bots/:id/web/read', requireAuth, (req, res) => { const b = ownBot(req, res, 'agent'); if (b) webconsole.read(b, req, res); });
app.post('/api/bots/:id/web/lookup', requireAuth, (req, res) => { const b = ownBot(req, res, 'agent'); if (b) webconsole.lookup(b, req, res); });
app.get('/api/bots/:id/web/presence', requireAuth, (req, res) => { const b = ownBot(req, res); if (b) webconsole.presence(b, req, res); });
app.post('/api/bots/:id/web/typing', requireAuth, (req, res) => { const b = ownBot(req, res, 'agent'); if (b) webconsole.typing(b, req, res); });
app.get('/api/bots/:id/web/avatar', requireAuth, (req, res) => { const b = ownBot(req, res, 'owner'); if (b) webconsole.avatar(b, req, res); });
app.get('/api/bots/:id/web/profile', requireAuth, (req, res) => { const b = ownBot(req, res, 'owner'); if (b) webconsole.profile(b, req, res); });
app.post('/api/bots/:id/web/profile', requireAuth, (req, res) => { const b = ownBot(req, res, 'owner'); if (b) webconsole.profileSet(b, req, res); });
app.get('/api/bots/:id/web/privacy', requireAuth, (req, res) => { const b = ownBot(req, res, 'owner'); if (b) webconsole.privacy(b, req, res); });
app.post('/api/bots/:id/web/privacy', requireAuth, (req, res) => { const b = ownBot(req, res, 'owner'); if (b) webconsole.privacySet(b, req, res); });
app.get('/api/bots/:id/web/blocklist', requireAuth, (req, res) => { const b = ownBot(req, res, 'owner'); if (b) webconsole.blocklist(b, req, res); });
app.post('/api/bots/:id/web/block', requireAuth, (req, res) => { const b = ownBot(req, res, 'owner'); if (b) webconsole.block(b, req, res); });
app.post('/api/bots/:id/web/disappearing', requireAuth, (req, res) => { const b = ownBot(req, res, 'owner'); if (b) webconsole.disappearing(b, req, res); });
app.post('/api/bots/:id/web/sendvoice', requireAuth, (req, res) => { const b = ownBot(req, res, 'agent'); if (b) webconsole.sendVoice(b, req, res); });
app.get('/api/bots/:id/web/export', requireAuth, (req, res) => { const b = ownBot(req, res, 'owner'); if (b) webconsole.exportData(b, req, res); });
app.get('/api/bots/:id/web/history-status', requireAuth, (req, res) => { const b = ownBot(req, res); if (b) webconsole.historyStatus(b, req, res); });
app.get('/api/bots/:id/web/history-search', requireAuth, (req, res) => { const b = ownBot(req, res); if (b) webconsole.historySearch(b, req, res); });
app.get('/api/bots/:id/web/search', requireAuth, (req, res) => { const b = ownBot(req, res); if (b) webconsole.search(b, req, res); });
// Advanced: anti-delete archive, conversation analytics, inline translation
app.get('/api/bots/:id/web/deleted', requireAuth, (req, res) => { const b = ownBot(req, res); if (b) webconsole.deleted(b, req, res); });
app.post('/api/bots/:id/web/deleted/clear', requireAuth, (req, res) => { const b = ownBot(req, res, 'owner'); if (b) webconsole.deletedClear(b, req, res); });
app.get('/api/bots/:id/web/analytics', requireAuth, (req, res) => { const b = ownBot(req, res); if (b) webconsole.analytics(b, req, res); });
app.post('/api/bots/:id/web/translate', requireAuth, (req, res) => { const b = ownBot(req, res, 'agent'); if (b) webconsole.translate(b, req, res); });
// Chat Digest (local summary) and the private notes / follow-up book
app.get('/api/bots/:id/web/digest', requireAuth, (req, res) => { const b = ownBot(req, res); if (b) webconsole.digest(b, req, res); });
app.get('/api/bots/:id/web/notes', requireAuth, (req, res) => { const b = ownBot(req, res, 'agent'); if (b) webconsole.notes(b, req, res); });
app.post('/api/bots/:id/web/notes', requireAuth, (req, res) => { const b = ownBot(req, res, 'agent'); if (b) webconsole.noteSave(b, req, res); });
app.post('/api/bots/:id/web/notes/delete', requireAuth, (req, res) => { const b = ownBot(req, res, 'agent'); if (b) webconsole.noteDelete(b, req, res); });
app.post('/api/bots/:id/web/followups', requireAuth, (req, res) => { const b = ownBot(req, res, 'agent'); if (b) webconsole.followupAdd(b, req, res); });
app.put('/api/bots/:id/web/followups/:followupId', requireAuth, (req, res) => { const b = ownBot(req, res, 'agent'); if (b) webconsole.followupUpdate(b, req, res); });
app.delete('/api/bots/:id/web/followups/:followupId', requireAuth, (req, res) => { const b = ownBot(req, res, 'agent'); if (b) webconsole.followupDelete(b, req, res); });
// status (stories), gallery, contacts, labels
const ownWeb = (fn) => (req, res) => { const b = ownBot(req, res); if (b) webconsole[fn](b, req, res); };
app.get('/api/bots/:id/web/status', requireAuth, ownWeb('statusList'));
app.get('/api/bots/:id/web/status/media', requireAuth, ownWeb('statusMedia'));
app.post('/api/bots/:id/web/status/seen', requireAuth, ownWeb('statusSeen'));
app.post('/api/bots/:id/web/status/post', requireAuth, ownWeb('statusPost'));
app.post('/api/bots/:id/web/status/delete', requireAuth, ownWeb('statusDelete'));
app.get('/api/bots/:id/web/channels', requireAuth, ownWeb('channels'));
app.get('/api/bots/:id/web/channels/posts', requireAuth, ownWeb('channelPosts'));
app.post('/api/bots/:id/web/channels/add', requireAuth, ownWeb('channelAdd'));
app.post('/api/bots/:id/web/channels/unfollow', requireAuth, ownWeb('channelUnfollow'));
app.post('/api/bots/:id/web/channels/mute', requireAuth, ownWeb('channelMute'));
app.post('/api/bots/:id/web/channels/create', requireAuth, ownWeb('channelCreate'));
app.post('/api/bots/:id/web/channels/post', requireAuth, ownWeb('channelPost'));
app.get('/api/bots/:id/web/gallery', requireAuth, ownWeb('gallery'));
app.get('/api/bots/:id/web/contacts', requireAuth, ownWeb('contacts'));
app.post('/api/bots/:id/web/contacts', requireAuth, ownWeb('contactAdd'));
app.post('/api/bots/:id/web/contacts/remove', requireAuth, ownWeb('contactRemove'));
app.get('/api/bots/:id/web/automation', requireAuth, ownWeb('automation'));
app.post('/api/bots/:id/web/automation', requireAuth, ownWeb('automationSet'));
// AI assistant: the provider key belongs to the account, so it is set once here, not per bot.
const waAi = require('./lib/wa-ai');
app.get('/api/ai/settings', requireAuth, (req, res) => res.json(waAi.settings(req.user.id)));
app.get('/api/ai/personas', requireAuth, (req, res) => res.json({ personas: require('./lib/wa-personas').listPublic(), default: require('./lib/wa-personas').DEFAULT_ID }));
app.post('/api/ai/settings', requireAuth, async (req, res) => {
  try { res.json(await waAi.save(req.user.id, req.body)); }
  catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});
app.post('/api/bots/:id/web/ai', requireAuth, ownWeb('ai'));
app.get('/api/bots/:id/web/ai/people', requireAuth, ownWeb('aiPeople'));
app.post('/api/bots/:id/web/ai/people/clear', requireAuth, ownWeb('aiPeopleClear'));
// Built-in brain: works with no key, answered from the owner's business profile.
app.get('/api/bots/:id/web/brain', requireAuth, ownWeb('brain'));
app.post('/api/bots/:id/web/brain/test', requireAuth, ownWeb('brainTest'));
app.post('/api/bots/:id/web/brain/gaps/clear', requireAuth, ownWeb('brainGapsClear'));
// Answers the brain learned by watching the owner reply to customers by hand
app.post('/api/bots/:id/web/brain/learned/approve', requireAuth, ownWeb('brainLearnedApprove'));
app.post('/api/bots/:id/web/brain/learned/status', requireAuth, ownWeb('brainLearnedStatus'));
app.post('/api/bots/:id/web/brain/learned/clear', requireAuth, ownWeb('brainLearnedClear'));
// Human takeover: pause the bot in one chat (or all of them), and resume it again
app.get('/api/bots/:id/web/paused', requireAuth, ownWeb('paused'));
app.post('/api/bots/:id/web/pause', requireAuth, (req, res) => { const b = ownBot(req, res, 'agent'); if (b) webconsole.pauseSet(b, req, res); });
// Star ratings from the .rate command
app.get('/api/bots/:id/web/ratings', requireAuth, ownWeb('ratings'));
app.post('/api/bots/:id/web/ratings/handle', requireAuth, (req, res) => { const b = ownBot(req, res, 'agent'); if (b) webconsole.ratingHandle(b, req, res); });
app.get('/api/bots/:id/web/labels', requireAuth, ownWeb('labels'));
app.post('/api/bots/:id/web/labels', requireAuth, ownWeb('labelCreate'));
app.post('/api/bots/:id/web/labels/assign', requireAuth, ownWeb('labelAssign'));
app.put('/api/bots/:id/web/labels/:labelId', requireAuth, ownWeb('labelUpdate'));
app.delete('/api/bots/:id/web/labels/:labelId', requireAuth, ownWeb('labelDelete'));
app.get('/api/bots/:id/web/media', requireAuth, (req, res) => { const b = ownBot(req, res); if (b) webconsole.media(b, req, res); });
app.post('/api/bots/:id/web/sendmedia', requireAuth, (req, res) => { const b = ownBot(req, res, 'agent'); if (b) webconsole.sendMedia(b, req, res); });
app.post('/api/bots/:id/web/sendpoll', requireAuth, (req, res) => { const b = ownBot(req, res, 'agent'); if (b) webconsole.rich('sendPoll', ['jid', 'name', 'options', 'multi'])(b, req, res); });
app.post('/api/bots/:id/web/sendlocation', requireAuth, (req, res) => { const b = ownBot(req, res, 'agent'); if (b) webconsole.rich('sendLocation', ['jid', 'lat', 'lng', 'name'])(b, req, res); });
app.post('/api/bots/:id/web/sendcontact', requireAuth, (req, res) => { const b = ownBot(req, res, 'agent'); if (b) webconsole.rich('sendContact', ['jid', 'name', 'phone'])(b, req, res); });
const scheduled = require('./lib/scheduled');
scheduled.start();
app.get('/api/bots/:id/web/scheduled', requireAuth, (req, res) => { const b = ownBot(req, res, 'agent'); if (b) res.json({ items: scheduled.list(b.id, req.query.jid ? String(req.query.jid) : undefined) }); });
app.post('/api/bots/:id/web/scheduled', requireAuth, (req, res) => { const b = ownBot(req, res, 'agent'); if (!b) return; try { res.json(scheduled.create(b, req.user, req.body)); } catch (e) { res.status(e.status || 400).json({ error: e.message }); } });
app.delete('/api/bots/:id/web/scheduled/:jobId', requireAuth, (req, res) => { const b = ownBot(req, res, 'agent'); if (!b) return; try { res.json(scheduled.cancel(b, req.params.jobId)); } catch (e) { res.status(e.status || 400).json({ error: e.message }); } });
app.post('/api/bots/:id/web/delete', requireAuth, (req, res) => { const b = ownBot(req, res, 'owner'); if (b) webconsole.deleteMsg(b, req, res); });
app.post('/api/bots/:id/web/edit', requireAuth, (req, res) => { const b = ownBot(req, res, 'owner'); if (b) webconsole.editMsg(b, req, res); });
app.get('/api/bots/:id/web/group', requireAuth, (req, res) => { const b = ownBot(req, res); if (b) webconsole.group(b, req, res); });
// group management (write)
app.post('/api/bots/:id/web/group/create', requireAuth, ownWeb('groupCreate'));
app.post('/api/bots/:id/web/group/participants', requireAuth, ownWeb('groupParticipants'));
app.post('/api/bots/:id/web/group/subject', requireAuth, ownWeb('groupSubject'));
app.post('/api/bots/:id/web/group/desc', requireAuth, ownWeb('groupDesc'));
app.post('/api/bots/:id/web/group/setting', requireAuth, ownWeb('groupSetting'));
app.post('/api/bots/:id/web/group/leave', requireAuth, ownWeb('groupLeave'));
app.post('/api/bots/:id/web/group/invite', requireAuth, ownWeb('groupInvite'));
app.post('/api/bots/:id/web/group/invite/revoke', requireAuth, ownWeb('groupInviteRevoke'));
app.post('/api/bots/:id/web/group/join', requireAuth, ownWeb('groupJoin'));
app.post('/api/bots/:id/web/clear', requireAuth, ownWeb('clearChat'));
// Response Radar - who owes whom a reply (not a WhatsApp feature)
app.get('/api/bots/:id/web/radar', requireAuth, ownWeb('radar'));
app.get('/api/bots/:id/web/info', requireAuth, (req, res) => { const b = ownBot(req, res); if (b) webconsole.info(b, req, res); });
app.get('/api/bots/:id/web/stream', requireAuth, (req, res) => { const b = ownBot(req, res); if (b) webconsole.stream(b, req, res, req.user.id); });

// ---------------------------------------------------------------- installed-app command center
// One cheap, pollable call for the installed app: fleet health, things that need attention,
// plan meters and the unread count. /api/app/ping is a tiny no-auth latency probe.
app.get('/api/app/overview', requireAuth, (req, res) => {
  const list = team.botsForUser(req.user).map((b) => botView(b, req.user));
  let usageView = null;
  try { usageView = usage.view(req.user); } catch (e) { /* meters are optional */ }
  let billingView = null;
  try { billingView = billing.summary(req.user); } catch (e) { /* optional */ }
  let unseen = 0;
  try { unseen = activity.unseen(req.user.id); } catch (e) { /* optional */ }
  res.set('Cache-Control', 'no-store');
  res.json(appsuite.buildOverview({ bots: list, unseen, usage: usageView, billing: billingView }));
});

app.get('/api/app/ping', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, t: Date.now() });
});

// ---------------------------------------------------------------- bulk bot actions
// One click to start / stop / restart several bots. Each bot is still checked on
// its own, so a batch can partly succeed (WhatsApp-safety guardrails apply).
app.post('/api/bots/bulk', requireAuth, (req, res) => {
  const body = req.body || {};
  const action = String(body.action || '');
  if (!['start', 'stop', 'restart'].includes(action)) {
    return res.status(400).json({ error: 'action must be "start", "stop" or "restart".' });
  }
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(String))] : [];
  if (!ids.length || ids.length > 25) return res.status(400).json({ error: 'ids must be 1-25 bot ids.' });
  const results = ids.map((id) => {
    const bot = db.findBotById(id);
    if (!bot || bot.userId !== req.user.id) return { id, ok: false, status: 404, error: 'Bot not found' };
    const r = action === 'start' ? startBotFor(bot, req.user) : action === 'stop' ? stopBotFor(bot) : restartBotFor(bot, req.user);
    return { id, name: bot.name, ok: r.code < 300, status: r.code, ...(r.code >= 300 ? { error: r.body.error } : {}) };
  });
  const succeeded = results.filter((r) => r.ok).length;
  activity.log(req.user.id, {
    type: 'bot',
    title: `Bulk ${action}`,
    detail: `${succeeded}/${results.length} bots ${action === 'stop' ? 'stopped' : action === 'start' ? 'started' : 'restarted'}.`,
  });
  res.status(succeeded === results.length ? 200 : 207).json({ action, results, succeeded, failed: results.length - succeeded });
});

// ---------------------------------------------------------------- custom command builder
// The same commands the public API manages, wired to the dashboard so owners can
// build them without an API key. Needs the API Pass, like the API routes.
function commandMeta(user) {
  const limits = billing.apiLimits(user);
  return {
    types: customCommands.TYPES,
    access: customCommands.ACCESS,
    scope: customCommands.SCOPES,
    maxPerBot: customCommands.limitFor(limits),
    placeholders: ['{name}', '{sender}', '{args}', '{arg1}..{arg9}', '{command}', '{group}', '{botname}', '{prefix}', '{date}', '{time}'],
  };
}

app.get('/api/bots/:id/commands', requireAuth, (req, res) => {
  const b = ownBot(req, res);
  if (!b) return;
  const list = customCommands.list(b);
  res.json({ commands: list, total: list.length, meta: commandMeta(req.user), bot: { id: b.id, name: b.name } });
});

app.post('/api/bots/:id/commands', requireAuth, (req, res) => {
  const b = ownBot(req, res);
  if (!b) return;
  const r = customCommands.create(db, b, billing.apiLimits(req.user), req.body);
  if (r.error) return res.status(r.code || 400).json({ error: r.error });
  try { customCommands.sync(db.findBotById(b.id), true); } catch (e) { /* bot offline: synced on next start */ }
  activity.log(req.user.id, { type: 'bot', title: 'Custom command created', detail: `/${r.command.name} on ${b.name}` });
  res.status(201).json({
    ok: true,
    command: r.command,
    ...(r.secret ? { secret: r.secret, note: 'Store the secret now. It signs every request to your webhook and is not shown again.' } : {}),
  });
});

app.patch('/api/bots/:id/commands/:cid', requireAuth, (req, res) => {
  const b = ownBot(req, res);
  if (!b) return;
  const r = customCommands.update(db, b, String(req.params.cid), req.body);
  if (r.error) return res.status(r.code || 400).json({ error: r.error });
  try { customCommands.sync(db.findBotById(b.id), true); } catch (e) { /* ignore */ }
  res.json({ ok: true, command: r.command });
});

app.delete('/api/bots/:id/commands/:cid', requireAuth, (req, res) => {
  const b = ownBot(req, res);
  if (!b) return;
  if (!customCommands.remove(db, b, String(req.params.cid))) return res.status(404).json({ error: 'Command not found' });
  try { customCommands.sync(db.findBotById(b.id), true); } catch (e) { /* ignore */ }
  res.json({ ok: true });
});

app.post('/api/bots/:id/commands/:cid/:action(enable|disable)', requireAuth, (req, res) => {
  const b = ownBot(req, res);
  if (!b) return;
  const r = customCommands.update(db, b, String(req.params.cid), { enabled: req.params.action === 'enable' });
  if (r.error) return res.status(r.code || 400).json({ error: r.error });
  try { customCommands.sync(db.findBotById(b.id), true); } catch (e) { /* ignore */ }
  res.json({ ok: true, command: r.command });
});

app.post('/api/bots/:id/commands/:cid/rotate-secret', requireAuth, (req, res) => {
  const b = ownBot(req, res);
  if (!b) return;
  const r = customCommands.rotateSecret(db, b, String(req.params.cid));
  if (r.error) return res.status(r.code || 400).json({ error: r.error });
  try { customCommands.sync(db.findBotById(b.id), true); } catch (e) { /* ignore */ }
  res.json({ ok: true, secret: r.secret, note: 'The old secret stops working immediately. Update your endpoint.' });
});

// ---------------------------------------------------------------- linked devices (restore)
/** Attach a saved device to an existing bot (botId) or to a brand new bot (name). Returns { code, body }. */
function restoreDeviceFor(user, dev, { botId, name, force } = {}, opts = {}) {
  if (dev.guardian && !opts.guardian) {
    return { code: 409, body: { error: 'This number was linked as a Parental Guide device. Link it again from the Parental Guide page.', code: 'device_guardian' } };
  }
  if (dev.status === 'logged_out' && !force) {
    return { code: 409, body: { error: 'WhatsApp logged this device out, so its saved session no longer works. Pair the number again to link it.', code: 'device_logged_out' } };
  }
  let r;
  if (botId) {
    const bot = db.findBotById(botId);
    if (!bot || bot.userId !== user.id) return { code: 404, body: { error: 'Bot not found' } };
    if (bot.sessionId === dev.sessionId) return { code: 200, body: { ok: true, bot: botView(bot), note: 'That bot already uses this device.' } };
    r = patchBotFor(bot, { sessionId: dev.sessionId });
  } else {
    r = createBotFor(user, { name: name || dev.label || `Bot ${dev.number}`, sessionId: dev.sessionId }, opts);
  }
  if (r.code === 200) devices.touch(user, dev.id, r.body.bot && r.body.bot.id);
  return r;
}

app.get('/api/devices', requireAuth, (req, res) => {
  const devs = devices.list(req.user);
  const inUse = new Map(db.botsForUser(req.user.id).map((b) => [b.sessionId, b]));
  res.json({
    devices: devs.map((d) => {
      const full = devices.find(req.user, d.id);
      const b = inUse.get(full.sessionId);
      return { ...d, inUseBy: b ? { id: b.id, name: b.name } : null };
    }),
    max: devices.MAX_DEVICES,
  });
});

app.post('/api/devices/:id/restore', requireAuth, (req, res) => {
  const dev = devices.find(req.user, req.params.id);
  if (!dev) return res.status(404).json({ error: 'Device not found' });
  const r = restoreDeviceFor(req.user, dev, req.body || {});
  res.status(r.code).json(r.body);
});

app.patch('/api/devices/:id', requireAuth, (req, res) => {
  const d = devices.rename(req.user, req.params.id, (req.body || {}).label);
  if (!d) return res.status(404).json({ error: 'Device not found' });
  res.json({ ok: true, device: devices.view(d) });
});

app.delete('/api/devices/:id', requireAuth, (req, res) => {
  if (!devices.remove(req.user, req.params.id)) return res.status(404).json({ error: 'Device not found' });
  res.json({ ok: true });
});

// ---------------------------------------------------------------- WhatsApp console accounts (link up to 12 numbers)
function accountView(b) {
  const info = b.sessionId ? sessioninfo.decode(b.sessionId) : null;
  const v = botView(b);
  return {
    id: b.id,
    name: b.name,
    number: info && info.number ? info.number : null,
    waName: info && info.name ? info.name : null,
    status: v.status,
    running: v.running,
    suspendedReason: v.suspendedReason || null,
    createdAt: b.createdAt,
  };
}

app.get('/api/web/accounts', requireAuth, (req, res) => {
  const mine = db.botsForUser(req.user.id).filter((b) => !b.guardian);
  const used = new Set(db.botsForUser(req.user.id).map((b) => b.sessionId));
  const saved = (req.user.linkedDevices || [])
    .filter((d) => d.status !== 'logged_out' && !d.guardian && !used.has(d.sessionId))
    .map((d) => devices.view(d));
  res.json({ accounts: mine.map(accountView), saved, max: WEB_ACCOUNT_LIMIT });
});

// Finish a pairing job started with POST /api/session/pair: create the bot, start it, return the account.
app.post('/api/web/accounts/link', requireAuth, (req, res) => {
  const b = req.body || {};
  const job = pairOwners.get(String(b.jobId)) === req.user.id ? sessiongen.get(String(b.jobId)) : null;
  if (!job) return res.status(404).json({ error: 'Pairing job not found or expired. Start again.' });
  if (job.status !== 'ready' || !job.sessionId) return res.status(409).json({ error: 'WhatsApp has not confirmed the link yet.' });
  const existing = db.listBots().find((x) => x.sessionId === job.sessionId);
  if (existing && existing.userId === req.user.id) {
    return res.json({ ok: true, account: accountView(existing), note: 'This number was already linked.' });
  }
  const info = sessioninfo.decode(job.sessionId);
  const name = String(b.name || (info && info.name) || (info && info.number && '+' + info.number) || 'WhatsApp').trim().slice(0, 40);
  const r = createBotFor(req.user, { name, sessionId: job.sessionId }, { web: true });
  if (r.code !== 200) return res.status(r.code).json(r.body);
  const bot = db.findBotById(r.body.bot.id);
  const s = startBotFor(bot, req.user);
  sessiongen.cancel(job.id);
  res.json({ ok: true, account: accountView(db.findBotById(bot.id)), start: s.code === 200 ? 'started' : (s.body && s.body.error) || 'not started' });
});

// Bring a previously linked number back without pairing again.
app.post('/api/web/accounts/restore', requireAuth, (req, res) => {
  const dev = devices.find(req.user, String((req.body || {}).deviceId || ''));
  if (!dev) return res.status(404).json({ error: 'Saved device not found' });
  const r = restoreDeviceFor(req.user, dev, { name: (req.body || {}).name }, { web: true });
  if (r.code !== 200) return res.status(r.code).json(r.body);
  const bot = db.findBotById(r.body.bot.id);
  const s = startBotFor(bot, req.user);
  res.json({ ok: true, account: accountView(db.findBotById(bot.id)), start: s.code === 200 ? 'started' : (s.body && s.body.error) || 'not started' });
});

// One-off backfill: every existing bot's number becomes a restorable linked device.
try {
  for (const b of db.listBots()) {
    const u = db.findUserById(b.userId);
    if (u && b.sessionId) devices.record(u, { sessionId: b.sessionId, source: 'bot', botId: b.id });
  }
} catch (e) { console.error('[devices] backfill failed:', e.message); }

// WhatsApp logged the number out: flag every saved copy so nobody tries to restore a dead session.
require('./lib/events').bus.on('bot', (e) => {
  if (e && e.type === 'logged_out') {
    try { parental.onLoggedOut(e.botId); } catch (err) { /* monitor is best effort */ }
    try { bizguard.onLoggedOut(e.botId); } catch (err) { /* monitor is best effort */ }
    const b = db.findBotById(e.botId);
    if (b) devices.markLoggedOut(b.sessionId);
  }
});

// ---------------------------------------------------------------- Parental Guide
// A parent links their child's own WhatsApp number (the child types the pairing code on their phone).
// The bot runs read-only; lib/parental.js turns what it sees into alerts and summaries. See PARENTAL_GUIDE.md.
function markGuardianDevice(user, sessionId) {
  try {
    const info = sessionId ? sessioninfo.decode(sessionId) : null;
    const dev = info && (user.linkedDevices || []).find((d) => d.number === info.number);
    if (dev && !dev.guardian) { dev.guardian = true; db.save(); }
  } catch (e) { /* device registry is a convenience */ }
}

parental.configure({
  notify: (userId, body) => notifyUser(userId, body),
  email: async (userId, subject, text) => {
    const u = db.findUserById(userId);
    if (!u || !u.email || !u.emailVerifiedAt) return { ok: false };
    return require('./lib/mailer').send({ to: u.email, subject, text });
  },
  activity: (userId, entry) => { try { activity.log(userId, entry); } catch (e) { /* optional */ } },
});
setInterval(() => { try { parental.tick(); } catch (e) { console.error('[parental]', e.message); } }, 60 * 1000).unref();

const guardianBot = (req, res) => {
  const bot = db.findBotById(req.params.id);
  if (!bot || !bot.guardian || bot.userId !== req.user.id || !parental.child(bot.id)) {
    res.status(404).json({ error: 'Child device not found' });
    return null;
  }
  return bot;
};
const pgErr = (res, e) => res.status(e && e.status ? e.status : 400).json({ error: e && e.message ? e.message : 'Request failed' });

app.get('/api/parental', requireAuth, (req, res) => {
  const why = parental.canLink(req.user);
  res.json({
    info: parental.info(),
    pass: parental.passFor(req.user),
    canLink: !why,
    reason: why,
    needPass: !billing.featureActive(req.user, 'parental'),
    children: parental.list(req.user.id),
  });
});

// Parental Guide pairing uses its own code (default TRUSTBOT) and its own job table, so a child's number is never
// visible to the normal link routes and never lands in the saved-devices list before the guardian has confirmed.
const PARENTAL_PAIRING_CODE = String(process.env.PARENTAL_PAIRING_CODE || 'TRUSTBOT').trim().toUpperCase();
const guardianPairs = new Map(); // jobId -> userId
app.post('/api/parental/pair', requireAuth, (req, res) => {
  const why = parental.canLink(req.user);
  if (why) return res.status(402).json({ error: why, needPass: !billing.featureActive(req.user, 'parental') });
  try {
    const job = sessiongen.start((req.body || {}).phone, { pairingCode: /^[A-Z0-9]{8}$/.test(PARENTAL_PAIRING_CODE) ? PARENTAL_PAIRING_CODE : 'random' });
    guardianPairs.set(job.id, req.user.id);
    setTimeout(() => guardianPairs.delete(job.id), 30 * 60_000).unref();
    res.json({ ok: true, job });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});
app.get('/api/parental/pair/:id', requireAuth, (req, res) => {
  const job = guardianPairs.get(req.params.id) === req.user.id ? sessiongen.get(req.params.id) : null;
  if (!job) return res.status(404).json({ error: 'Pairing job not found or expired.' });
  res.json({ job });
});
app.delete('/api/parental/pair/:id', requireAuth, (req, res) => {
  if (guardianPairs.get(req.params.id) === req.user.id) { sessiongen.cancel(req.params.id); guardianPairs.delete(req.params.id); }
  res.json({ ok: true });
});

// Finish a Parental Guide pairing job (POST /api/parental/pair) as a guarded child device.
app.post('/api/parental/link', requireAuth, (req, res) => {
  const b = req.body || {};
  const why = parental.canLink(req.user);
  if (why) return res.status(402).json({ error: why, needPass: !billing.featureActive(req.user, 'parental') });
  try { parental.checkConsent(b); } catch (e) { return pgErr(res, e); }
  const job = guardianPairs.get(String(b.jobId)) === req.user.id ? sessiongen.get(String(b.jobId)) : null;
  if (!job) return res.status(404).json({ error: 'Pairing job not found or expired. Start again.' });
  if (job.status !== 'ready' || !job.sessionId) return res.status(409).json({ error: 'WhatsApp has not confirmed the link yet.' });
  const info = sessioninfo.decode(job.sessionId);
  const name = String(b.childName || (info && info.name) || 'My child').replace(/[<>]/g, '').trim().slice(0, 40) || 'My child';
  const r = createBotFor(req.user, { name, sessionId: job.sessionId }, { guardian: true });
  if (r.code !== 200) return res.status(r.code).json(r.body);
  const bot = db.findBotById(r.body.bot.id);
  try {
    parental.enroll(req.user, bot, { ...b, childName: name }, { ip: req.ip });
  } catch (e) {
    deleteBotFor(bot);
    return pgErr(res, e);
  }
  const s = startBotFor(bot, req.user);
  sessiongen.cancel(job.id);
  guardianPairs.delete(job.id);
  try { activity.log(req.user.id, { type: 'security', title: 'Parental Guide device linked', detail: name }); } catch (e) { /* optional */ }
  res.json({ ok: true, child: parental.view(parental.child(bot.id)), start: s.code === 200 ? 'started' : (s.body && s.body.error) || 'not started' });
});

app.get('/api/parental/children/:id', requireAuth, (req, res) => {
  const bot = guardianBot(req, res);
  if (!bot) return;
  const c = parental.child(bot.id);
  const days = Math.min(60, Math.max(1, parseInt(req.query.days, 10) || 7));
  res.json({
    child: parental.view(c),
    report: parental.report(bot.id, { days }),
    events: parental.events(bot.id, { limit: 30 }),
    bot: { running: bots.status(bot.id).running, status: bots.status(bot.id).status, suspendedReason: bot.suspendedReason || null },
    categories: parental.info().categories,
  });
});

app.get('/api/parental/children/:id/events', requireAuth, (req, res) => {
  const bot = guardianBot(req, res);
  if (!bot) return;
  res.json({ events: parental.events(bot.id, { limit: req.query.limit, minSev: parseInt(req.query.minSev, 10) || 0, cat: String(req.query.cat || ''), unacked: req.query.unacked === '1' }) });
});

app.post('/api/parental/children/:id/ack', requireAuth, (req, res) => {
  const bot = guardianBot(req, res);
  if (!bot) return;
  try { res.json({ ok: true, acknowledged: parental.ack(bot.id, String((req.body || {}).id || 'all')), child: parental.view(parental.child(bot.id)) }); } catch (e) { pgErr(res, e); }
});

app.put('/api/parental/children/:id/settings', requireAuth, (req, res) => {
  const bot = guardianBot(req, res);
  if (!bot) return;
  try {
    const c = parental.update(bot.id, req.body || {});
    if ((req.body || {}).childName) db.updateBot(bot.id, { name: c.cfg.childName });
    res.json({ ok: true, child: parental.view(c) });
  } catch (e) { pgErr(res, e); }
});

app.get('/api/parental/children/:id/conversations', requireAuth, (req, res) => {
  const bot = guardianBot(req, res);
  if (!bot) return;
  try { res.json(parental.conversation(bot.id, String(req.query.jid || ''), { limit: parseInt(req.query.limit, 10) || 60, before: parseInt(req.query.before, 10) || 0 })); } catch (e) { pgErr(res, e); }
});

app.get('/api/parental/children/:id/export', requireAuth, (req, res) => {
  const bot = guardianBot(req, res);
  if (!bot) return;
  res.setHeader('Content-Disposition', `attachment; filename="parental-guide-${bot.id}.json"`);
  res.json(parental.exportData(bot.id));
});

app.post('/api/parental/children/:id/reconnect', requireAuth, (req, res) => {
  const bot = guardianBot(req, res);
  if (!bot) return;
  const r = bots.status(bot.id).running ? restartBotFor(bot, req.user) : startBotFor(bot, req.user);
  res.status(r.code).json(r.body);
});

// Stop monitoring: the bot is deleted and everything collected for this child (events, statistics, chat history) is erased.
app.delete('/api/parental/children/:id', requireAuth, (req, res) => {
  const bot = guardianBot(req, res);
  if (!bot) return;
  const name = bot.name;
  deleteBotFor(bot);
  try { activity.log(req.user.id, { type: 'security', title: 'Parental Guide device removed', detail: name }); } catch (e) { /* optional */ }
  res.json({ ok: true });
});

// ---------------------------------------------------------------- Business Guard
// An owner links a COMPANY-OWNED WhatsApp line (whoever holds the phone types the pairing code). The bot runs
// read-only; lib/bizguard.js turns what it sees into response-time stats, a lead board and safety alerts.
// Linking needs the owner to confirm the line is the business's and that staff know. See BUSINESS_GUARD.md.
bizguard.configure({
  notify: (userId, body) => notifyUser(userId, body),
  email: async (userId, subject, text) => {
    const u = db.findUserById(userId);
    if (!u || !u.email || !u.emailVerifiedAt) return { ok: false };
    return require('./lib/mailer').send({ to: u.email, subject, text });
  },
  activity: (userId, entry) => { try { activity.log(userId, entry); } catch (e) { /* optional */ } },
});
setInterval(() => { try { bizguard.tick(); } catch (e) { console.error('[bizguard]', e.message); } }, 60 * 1000).unref();

const bizLine = (req, res) => {
  const bot = db.findBotById(req.params.id);
  if (!bot || !bot.guardian || bot.guardianKind !== 'business' || bot.userId !== req.user.id || !bizguard.line(bot.id)) {
    res.status(404).json({ error: 'Business line not found' });
    return null;
  }
  return bot;
};

app.get('/api/bizguard', requireAuth, (req, res) => {
  const why = bizguard.canLink(req.user);
  res.json({
    info: bizguard.info(),
    pass: bizguard.passFor(req.user),
    canLink: !why,
    reason: why,
    needPass: !billing.featureActive(req.user, 'bizguard'),
    lines: bizguard.list(req.user.id),
  });
});

// Business lines pair with their own code (default BIZGUARD) and their own job table, so a line is never visible to the
// normal link routes and never lands in the saved-devices list before the owner has confirmed.
const BIZ_PAIRING_CODE = String(process.env.BIZGUARD_PAIRING_CODE || 'BIZGUARD').trim().toUpperCase();
const bizPairs = new Map(); // jobId -> userId
app.post('/api/bizguard/pair', requireAuth, (req, res) => {
  const why = bizguard.canLink(req.user);
  if (why) return res.status(402).json({ error: why, needPass: !billing.featureActive(req.user, 'bizguard') });
  try {
    const job = sessiongen.start((req.body || {}).phone, { pairingCode: /^[A-Z0-9]{8}$/.test(BIZ_PAIRING_CODE) ? BIZ_PAIRING_CODE : 'random' });
    bizPairs.set(job.id, req.user.id);
    setTimeout(() => bizPairs.delete(job.id), 30 * 60_000).unref();
    res.json({ ok: true, job });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});
app.get('/api/bizguard/pair/:id', requireAuth, (req, res) => {
  const job = bizPairs.get(req.params.id) === req.user.id ? sessiongen.get(req.params.id) : null;
  if (!job) return res.status(404).json({ error: 'Pairing job not found or expired.' });
  res.json({ job });
});
app.delete('/api/bizguard/pair/:id', requireAuth, (req, res) => {
  if (bizPairs.get(req.params.id) === req.user.id) { sessiongen.cancel(req.params.id); bizPairs.delete(req.params.id); }
  res.json({ ok: true });
});

app.post('/api/bizguard/link', requireAuth, (req, res) => {
  const b = req.body || {};
  const why = bizguard.canLink(req.user);
  if (why) return res.status(402).json({ error: why, needPass: !billing.featureActive(req.user, 'bizguard') });
  try { bizguard.checkConsent(b); } catch (e) { return pgErr(res, e); }
  const job = bizPairs.get(String(b.jobId)) === req.user.id ? sessiongen.get(String(b.jobId)) : null;
  if (!job) return res.status(404).json({ error: 'Pairing job not found or expired. Start again.' });
  if (job.status !== 'ready' || !job.sessionId) return res.status(409).json({ error: 'WhatsApp has not confirmed the link yet.' });
  const info = sessioninfo.decode(job.sessionId);
  const name = String(b.lineName || (info && info.name) || 'Business line').replace(/[<>]/g, '').trim().slice(0, 40) || 'Business line';
  const r = createBotFor(req.user, { name, sessionId: job.sessionId }, { guardian: true, guardianKind: 'business' });
  if (r.code !== 200) return res.status(r.code).json(r.body);
  const bot = db.findBotById(r.body.bot.id);
  try {
    bizguard.enroll(req.user, bot, { ...b, lineName: name }, { ip: req.ip });
  } catch (e) {
    deleteBotFor(bot);
    return pgErr(res, e);
  }
  const s = startBotFor(bot, req.user);
  sessiongen.cancel(job.id);
  bizPairs.delete(job.id);
  try { activity.log(req.user.id, { type: 'security', title: 'Business Guard line linked', detail: name }); } catch (e) { /* optional */ }
  res.json({ ok: true, line: bizguard.view(bizguard.line(bot.id)), start: s.code === 200 ? 'started' : (s.body && s.body.error) || 'not started' });
});

app.get('/api/bizguard/lines/:id', requireAuth, (req, res) => {
  const bot = bizLine(req, res);
  if (!bot) return;
  const days = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 7));
  res.json({
    line: bizguard.view(bizguard.line(bot.id)),
    report: bizguard.report(bot.id, { days }),
    events: bizguard.events(bot.id, { limit: 30 }),
    bot: { running: bots.status(bot.id).running, status: bots.status(bot.id).status, suspendedReason: bot.suspendedReason || null },
    categories: bizguard.info().categories,
  });
});

app.get('/api/bizguard/lines/:id/events', requireAuth, (req, res) => {
  const bot = bizLine(req, res);
  if (!bot) return;
  res.json({ events: bizguard.events(bot.id, { limit: req.query.limit, minSev: parseInt(req.query.minSev, 10) || 0, cat: String(req.query.cat || ''), unacked: req.query.unacked === '1' }) });
});

app.post('/api/bizguard/lines/:id/ack', requireAuth, (req, res) => {
  const bot = bizLine(req, res);
  if (!bot) return;
  try { res.json({ ok: true, acknowledged: bizguard.ack(bot.id, String((req.body || {}).id || 'all')), line: bizguard.view(bizguard.line(bot.id)) }); } catch (e) { pgErr(res, e); }
});

app.put('/api/bizguard/lines/:id/settings', requireAuth, (req, res) => {
  const bot = bizLine(req, res);
  if (!bot) return;
  try {
    const c = bizguard.update(bot.id, req.body || {});
    if ((req.body || {}).lineName) db.updateBot(bot.id, { name: c.cfg.lineName });
    res.json({ ok: true, line: bizguard.view(c) });
  } catch (e) { pgErr(res, e); }
});

app.get('/api/bizguard/lines/:id/digest', requireAuth, (req, res) => {
  const bot = bizLine(req, res);
  if (!bot) return;
  res.json({ text: bizguard.digestText(bizguard.line(bot.id), req.query.kind === 'weekly' ? 'weekly' : 'daily') });
});

app.get('/api/bizguard/lines/:id/export', requireAuth, (req, res) => {
  const bot = bizLine(req, res);
  if (!bot) return;
  res.setHeader('Content-Disposition', `attachment; filename="business-guard-${bot.id}.json"`);
  res.json(bizguard.exportData(bot.id));
});

app.post('/api/bizguard/lines/:id/reconnect', requireAuth, (req, res) => {
  const bot = bizLine(req, res);
  if (!bot) return;
  const r = bots.status(bot.id).running ? restartBotFor(bot, req.user) : startBotFor(bot, req.user);
  res.status(r.code).json(r.body);
});

// Stop monitoring: the bot is deleted and everything collected for this line is erased.
app.delete('/api/bizguard/lines/:id', requireAuth, (req, res) => {
  const bot = bizLine(req, res);
  if (!bot) return;
  const name = bot.name;
  deleteBotFor(bot);
  try { activity.log(req.user.id, { type: 'security', title: 'Business Guard line removed', detail: name }); } catch (e) { /* optional */ }
  res.json({ ok: true });
});

// ---------------------------------------------------------------- public status
app.get('/api/status', (req, res) => {
  const allBots = db.listBots();
  const users = db.data.users || [];
  const running = allBots.filter((b) => bots.status(b.id).running).length;
  const installed = bots.botCodeInstalled();
  res.json({
    ok: true,
    platform: 'Ladybug Cloud',
    brand: 'Ntandomods',
    uptime: Math.round(process.uptime()),
    installed,
    stats: {
      users: users.length,
      bots: allBots.length,
      running,
      stopped: allBots.length - running,
    },
    bots: allBots
      .map((b) => {
        const st = bots.status(b.id);
        return {
          id: b.id,
          name: b.name,
          status: st.status,
          running: st.running,
          startedAt: st.startedAt,
          uptime: st.startedAt ? Math.round((Date.now() - st.startedAt) / 1000) : 0,
        };
      })
      .sort((a, b) => Number(b.running) - Number(a.running))
      .slice(0, 50),
    generatedAt: new Date().toISOString(),
  });
});

// ---------------------------------------------------------------- admin
app.get('/api/admin/stats', requireAdmin, (req, res) => {
  const data = db.data;
  const mem = process.memoryUsage();
  res.json({
    users: data.users.length,
    admins: data.users.filter((u) => u.isAdmin).length,
    bots: data.bots.length,
    running: bots.runningCount(),
    installed: installer.getState().installed,
    uptime: process.uptime(),
    memory: { rss: Math.round(mem.rss / 1048576), heap: Math.round(mem.heapUsed / 1048576) },
    loadavg: os.loadavg().map((n) => Math.round(n * 100) / 100),
    platform: `${os.type()} ${os.release()}`,
    node: process.version,
    cpus: os.cpus().length,
    backup: mongoSync.status(),
  });
});

app.get('/api/admin/users', requireAdmin, (req, res) => {
  const users = db.data.users.map((u) => ({
    ...publicUser(u),
    botCount: db.botsForUser(u.id).length,
  }));
  res.json({ users });
});

app.patch('/api/admin/users/:id', requireAdmin, (req, res) => {
  const u = db.findUserById(req.params.id);
  if (!u) return res.status(404).json({ error: 'User not found' });
  const patch = {};
  if (req.body.plan) {
    patch.plan = req.body.plan;
    patch.botLimit = req.body.plan === 'pro' ? PRO_BOT_LIMIT : FREE_BOT_LIMIT;
  }
  if (typeof req.body.botLimit === 'number') patch.botLimit = req.body.botLimit;
  if (typeof req.body.isAdmin === 'boolean') patch.isAdmin = req.body.isAdmin;
  if (typeof req.body.grantSubscriptionDays === 'number') {
    const days = req.body.grantSubscriptionDays;
    const base = u.subscriptionUntil && u.subscriptionUntil > Date.now() ? u.subscriptionUntil : Date.now();
    patch.subscriptionUntil = days <= 0 ? null : base + days * billing.DAY;
  }
  if (typeof req.body.grantCoins === 'number') {
    u.coins = Math.max(0, (u.coins || 0) + Math.round(req.body.grantCoins));
    patch.coins = u.coins;
  }
  if (typeof req.body.grantAutoClaimDays === 'number') {
    const days = req.body.grantAutoClaimDays;
    patch.autoClaimUntil = days <= 0 ? null : billing.grantAutoClaim(u, days);
    patch.autoClaimRequestedAt = null;
  }
  if (typeof req.body.grantSlotDays === 'number') {
    const days = req.body.grantSlotDays;
    const count = Math.max(1, Math.min(10, Math.round(req.body.grantSlots || 1)));
    if (days <= 0) {
      billing.grantExtraSlots(u, 0, 0);
      patch.extraSlots = 0;
      patch.extraSlotsUntil = null;
    } else {
      const r = billing.grantExtraSlots(u, count, days);
      patch.extraSlots = r.slots;
      patch.extraSlotsUntil = r.until;
    }
    patch.slotRequestedAt = null;
    patch.slotRequestedCount = null;
  }
  if (billing.FEATURES[req.body.grantFeature] && typeof req.body.grantFeatureDays === 'number') {
    const field = billing.FEATURES[req.body.grantFeature].field;
    patch[field] = billing.grantFeature(u, req.body.grantFeature, req.body.grantFeatureDays);
  }
  if (req.body.grantPlan && plans.PLANS[req.body.grantPlan]) {
    const days = typeof req.body.grantPlanDays === 'number' ? req.body.grantPlanDays : plans.PLANS[req.body.grantPlan].days();
    const r = plans.grantPlan(u, req.body.grantPlan, days);
    patch.planKey = u.planKey;
    patch.planUntil = u.planUntil;
    patch.subscriptionUntil = u.subscriptionUntil;
    patch.botLimit = u.botLimit;
    patch.planRequestedKey = null;
    patch.planRequestedAt = null;
    if (!r) { patch.planKey = null; patch.planUntil = null; }
  }
  if (typeof req.body.extendTrialDays === 'number') {
    const base = u.trialEndsAt && u.trialEndsAt > Date.now() ? u.trialEndsAt : Date.now();
    patch.trialEndsAt = base + req.body.extendTrialDays * billing.DAY;
  }
  if (req.body.password) patch.passwordHash = bcrypt.hashSync(String(req.body.password), 10);
  db.updateUser(u.id, patch);
  res.json({ ok: true, user: publicUser(db.findUserById(u.id)) });
});

app.delete('/api/admin/users/:id', requireAdmin, (req, res) => {
  const u = db.findUserById(req.params.id);
  if (!u) return res.status(404).json({ error: 'User not found' });
  if (u.id === req.user.id) return res.status(400).json({ error: 'You cannot delete your own admin account' });
  for (const b of db.botsForUser(u.id)) bots.stop(b.id);
  db.deleteUser(u.id);
  try { storage.removeAll(u.id); } catch (e) { console.error('[storage] cleanup failed:', e.message); }
  res.json({ ok: true });
});

app.get('/api/admin/bots', requireAdmin, (req, res) => {
  const list = db.data.bots.map((b) => {
    const owner = db.findUserById(b.userId);
    const st = bots.status(b.id);
    const info = sessioninfo.decode(b.sessionId);
    // the number the bot itself reported on connect wins; fall back to the one inside the session
    const number = st.wa.number || (info && info.number) || null;
    return {
      ...botView(b),
      owner: owner ? owner.username : 'deleted',
      waNumber: number,
      waName: info ? info.name : null,
      waState: st.wa.state,
      waSince: st.wa.since,
      lastLogAt: st.lastLogAt,
    };
  });
  res.json({ bots: list });
});

app.post('/api/admin/bots/:id/stop', requireAdmin, (req, res) => {
  const bot = db.findBotById(req.params.id);
  if (!bot) return res.status(404).json({ error: 'Bot not found' });
  db.updateBot(bot.id, { status: 'stopped' });
  bots.stop(bot.id);
  res.json({ ok: true });
});

app.delete('/api/admin/bots/:id', requireAdmin, (req, res) => {
  const bot = db.findBotById(req.params.id);
  if (!bot) return res.status(404).json({ error: 'Bot not found' });
  bots.stop(bot.id);
  db.deleteBot(bot.id);
  res.json({ ok: true });
});

// --- bot code installer ---
app.get('/api/admin/installer', requireAdmin, (req, res) => {
  res.json(installer.getState());
});

app.post('/api/admin/installer/github', requireAdmin, async (req, res) => {
  try {
    const url = req.body && req.body.url ? String(req.body.url) : undefined;
    const r = await installer.installFromGitHub(url);
    res.json({ ok: true, ...r, state: installer.getState() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/admin/installer/upload', requireAdmin, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const r = await installer.installFromBuffer(req.file.buffer, req.file.originalname);
    res.json({ ok: true, ...r, state: installer.getState() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/admin/installer/deps', requireAdmin, (req, res) => {
  const r = installer.installDependencies();
  if (!r.ok) return res.status(400).json({ error: r.error });
  res.json({ ok: true });
});


// ---------------------------------------------------------------- Ladybug Drive (file storage)
const driveUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, storage.TMP),
    filename: (req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`),
  }),
  limits: { fileSize: storage.MAX_FILE_MB * 1024 * 1024, files: 20 },
});
const driveLimiter = rateLimit({ windowMs: 60_000, max: 120, key: (req) => req.session.userId || req.ip });

function driveSummary(user) {
  const used = storage.userUsed(user.id);
  const quota = storage.userQuotaBytes(user);
  const plat = storage.platform();
  return {
    usedBytes: used,
    quotaBytes: Math.min(quota, plat.capacityBytes),
    maxFileMB: storage.MAX_FILE_MB,
    platform: user.isAdmin ? plat : { capacityBytes: plat.capacityBytes, usedBytes: plat.usedBytes, freeBytes: plat.freeBytes, limited: plat.limited, persistent: plat.persistent },
  };
}

app.get('/api/storage', requireAuth, driveLimiter, (req, res) => {
  try {
    const listing = storage.list(req.user.id, req.query.path);
    res.json({ ...listing, ...driveSummary(req.user), breakdown: storage.breakdown(req.user.id) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/storage/upload', requireAuth, driveLimiter, (req, res) => {
  driveUpload.array('files', 20)(req, res, (err) => {
    const files = req.files || [];
    const discard = () => files.forEach((f) => fs.rm(f.path, { force: true }, () => {}));
    if (err) { discard(); return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? `File too large (max ${storage.MAX_FILE_MB} MB each).` : err.message }); }
    if (!files.length) return res.status(400).json({ error: 'No files received' });
    const saved = [];
    try {
      for (const f of files) {
        saved.push(storage.accept(req.user, req.query.path, f.path, f.originalname, f.size));
      }
    } catch (e) {
      discard();
      return res.status(400).json({ error: e.message, saved });
    }
    res.json({ ok: true, saved, ...driveSummary(req.user) });
  });
});

app.post('/api/storage/folder', requireAuth, driveLimiter, (req, res) => {
  try { storage.mkdir(req.user.id, req.body.path, req.body.name); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/storage/rename', requireAuth, driveLimiter, (req, res) => {
  try { storage.rename(req.user.id, req.body.path, req.body.name); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.delete('/api/storage', requireAuth, driveLimiter, (req, res) => {
  try { storage.remove(req.user.id, req.query.path); res.json({ ok: true, ...driveSummary(req.user) }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/storage/download', requireAuth, driveLimiter, (req, res) => {
  try {
    const { full } = storage.resolveIn(req.user.id, req.query.path);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return res.status(404).json({ error: 'File not found' });
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.download(full, path.basename(full));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/admin/storage', requireAdmin, (req, res) => {
  const users = db.data.users || [];
  res.json({
    platform: storage.platform(),
    userQuotaGB: storage.USER_GB,
    maxFileMB: storage.MAX_FILE_MB,
    users: users.map((u) => ({ id: u.id, username: u.username, usedBytes: storage.userUsed(u.id) }))
      .filter((u) => u.usedBytes > 0).sort((a, b) => b.usedBytes - a.usedBytes).slice(0, 50),
  });
});

require('./lib/public-api')({
  app, db, bots, billing, publicUser, botView, apikeys, webhooks, uptime, envvars, sessiongen,
  startBotFor, stopBotFor, restartBotFor, createBotFor, deleteBotFor, patchBotFor, setBotEnvFor, logScrubber,
  devices, restoreDeviceFor, pairingFor,
});

// ---------------------------------------------------------------- static
app.get('/healthz', (req, res) => {
  const mem = process.memoryUsage();
  const allBots = db.listBots();
  res.json({
    ok: true,
    uptime: Math.round(process.uptime()),
    node: process.version,
    memoryMB: Math.round(mem.rss / 1048576),
    load: os.loadavg().map((n) => Math.round(n * 100) / 100),
    botsRunning: allBots.filter((b) => bots.status(b.id).running).length,
    botsTotal: allBots.length,
    botCodeInstalled: bots.botCodeInstalled(),
  });
});

// Android app (APK). Served with the right MIME type and as a download, never cached by the service worker.
app.get(['/download/android', '/downloads/ladybug-cloud.apk'], (req, res) => {
  const f = path.join(__dirname, 'public', 'downloads', 'ladybug-cloud.apk');
  if (!fs.existsSync(f)) return res.status(404).json({ error: 'App not available yet' });
  res.setHeader('Content-Type', 'application/vnd.android.package-archive');
  res.setHeader('Content-Disposition', 'attachment; filename="LadybugCloud.apk"');
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(f);
});
app.get('/downloads/version.json', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'public', 'downloads', 'version.json'));
});

// ---------------------------------------------------------------- disk cleaner
const diskCleaner = require('./lib/disk-cleaner').create();
diskCleaner.start();
app.get('/api/admin/disk', requireAdmin, (req, res) => res.json(diskCleaner.status()));
app.post('/api/admin/disk/clean', requireAdmin, (req, res) => {
  try { res.json(diskCleaner.clean({ force: true })); } catch (e) { res.status(500).json({ error: e.message }); }
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ---------------------------------------------------------------- boot
const server = app.listen(PORT, () => {
  console.log(`\n🐞 Ladybug Cloud running on port ${PORT}`);
  console.log(`   Admin: ${ADMIN_USERNAME}`);
  console.log(`   Bot code installed: ${installer.getState().installed ? 'yes' : 'no'}`);
});

// Resume bots that were running before a restart. On ephemeral filesystems the
// bot's node_modules may be gone, so make sure they exist first.
// A short delay lets an overlapping old instance (zero-downtime redeploys) shut
// its sockets down first - WhatsApp rejects two connections on one session.
const BOOT_RESUME_DELAY_MS = Math.max(3, parseInt(process.env.BOOT_RESUME_DELAY_SEC || '20', 10)) * 1000;
setTimeout(async () => {
  const pending = db.data.bots.filter((b) => b.status === 'running' && b.sessionId);
  if (!pending.length) return;
  console.log(`[boot] ${pending.length} bot(s) were running before the restart - resuming`);

  if (installer.getState().installed && !installer.depsInstalled()) {
    console.log('[boot] Bot dependencies missing - installing before resume...');
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await installer.ensureDependencies((line) => console.log(`[deps] ${line}`));
        console.log('[boot] Dependencies ready.');
        break;
      } catch (e) {
        console.error(`[boot] Dependency install failed (attempt ${attempt}/3): ${e.message}`);
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }

  for (const bot of pending) {
    console.log(`[boot] Resuming bot "${bot.name}"`);
    try { bots.start(bot); } catch (e) { console.error(`[boot] could not start "${bot.name}": ${e.message}`); }
    await new Promise((r) => setTimeout(r, 1500)); // stagger so the host is not hit all at once
  }
}, BOOT_RESUME_DELAY_MS);

// Watchdog: every minute make sure every bot that SHOULD be running IS running.
// Covers crash loops that exhausted auto-restart, failed resumes and WhatsApp
// conflicts during redeploys. Bots the user stopped (status 'stopped') are left alone.
function botWatchdog() {
  try {
    for (const bot of db.listBots()) {
      if (bot.status !== 'running' || !bot.sessionId) continue;
      bots.markHealthy(bot.id);
      const owner = db.findUserById(bot.userId);
      if (!owner) continue;
      // never revive a bot its owner can no longer pay for - billingTick stops those
      const paid = bot.guardian ? billing.featureActive(owner, bot.guardianKind === 'business' ? 'bizguard' : 'parental') : (billing.runsFree(owner) || (bot.coinPaidUntil && bot.coinPaidUntil > Date.now()) ||
        billing.totalCoins(owner) >= billing.cfg.botCoinCost);
      if (!paid) continue;
      if (bots.revive(bot)) console.log(`[watchdog] restarted "${bot.name}" (${owner.username})`);
    }
  } catch (e) {
    console.error(`[watchdog] pass failed: ${e.message}`);
  }
}
setTimeout(() => setInterval(botWatchdog, 60 * 1000).unref(), BOOT_RESUME_DELAY_MS + 30 * 1000).unref();

// Keep-alive: Render's free plan puts the service to sleep after ~15 minutes without
// inbound traffic, which takes every bot offline. Pinging our own public URL counts as
// traffic. Only active when Render provides the public URL (or KEEP_ALIVE_URL is set).
const KEEP_ALIVE_URL = process.env.KEEP_ALIVE_URL || process.env.RENDER_EXTERNAL_URL || '';
if (KEEP_ALIVE_URL && process.env.KEEP_ALIVE !== 'false') {
  const pingUrl = KEEP_ALIVE_URL.replace(/\/+$/, '') + '/healthz';
  setInterval(() => {
    fetch(pingUrl, { signal: AbortSignal.timeout(15000) }).catch((e) => console.error(`[keep-alive] ping failed: ${e.message}`));
  }, 10 * 60 * 1000).unref();
  console.log(`[keep-alive] pinging ${pingUrl} every 10 minutes`);
}

// Every minute: renew coin-funded bots, stop the ones that can no longer pay,
// and top up anyone paying for auto-claim.
function billingTick() {
  try {
    const claimed = billing.runAutoClaims(db.data.users);
    if (claimed.length) {
      db.save();
      for (const c of claimed) {
        console.log(`[auto-claim] +${c.added} coins for ${c.user.username} (balance ${c.coins})`);
      }
    }
  } catch (e) {
    console.error(`[auto-claim] pass failed: ${e.message}`);
  }

  for (const bot of db.listBots()) {
    if (bot.status !== 'running' && !bots.status(bot.id).running) continue;
    const owner = db.findUserById(bot.userId);
    if (!owner) continue;
    const auth = billing.authorize(owner, bot);
    if (auth.ok) {
      if (auth.charged) {
        db.updateBot(bot.id, { coinPaidUntil: auth.until });
        db.save();
        console.log(`[billing] renewed "${bot.name}" for ${owner.username}`);
      }
      continue;
    }
    console.log(`[billing] stopping "${bot.name}" (${owner.username}): ${bot.guardian ? (bot.guardianKind === 'business' ? 'Business Guard' : 'Parental Guide') + ' pass ended' : 'out of coins'}`);
    bots.stop(bot.id);
    db.updateBot(bot.id, { status: 'stopped', suspendedReason: bot.guardian ? auth.reason : 'Out of coins - claim daily coins, buy a coin pack or subscribe, then press Start.' });
  }
}
setInterval(billingTick, 60 * 1000).unref();
setInterval(() => { try { referralTick(); } catch (e) { console.error('[referral]', e.message); } }, 60 * 1000).unref();
setTimeout(billingTick, 5000).unref();
setInterval(() => {
  try { uptime.tick(db.listBots(), (id) => bots.status(id).running, db); } catch (e) { console.error('[uptime]', e.message); }
  try { uptime.recordResources(db.listBots(), (id) => bots.status(id).resources); } catch (e) { console.error('[resources]', e.message); }
}, 60 * 1000).unref();

// Sample CPU/memory of running bots every 15s
setInterval(() => { try { bots.sampleResources(); } catch (e) { console.error('[metrics]', e.message); } }, 15 * 1000).unref();

// Loud warning when the built-in default admin credentials are still in use
if (!process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD === 'mods') {
  console.warn('\n[security] ADMIN_PASSWORD is not set (default "mods" in use). Set ADMIN_PASSWORD and ADMIN_USERNAME in your environment before going public.\n');
}

async function shutdown() {
  console.log('\n[shutdown] stopping bots...');
  bots.stopAll();
  db.flush();
  // Give the bots a moment to flush their history on SIGTERM, then push the newest
  // snapshot to MongoDB before the client closes, so a redeploy cannot lose messages.
  await new Promise((r) => setTimeout(r, 1500));
  try {
    const n = await require('./lib/chat-archive').flushAll(db.listBots().map((b) => b.id));
    if (n) console.log(`[shutdown] mirrored message history for ${n} bot(s)`);
  } catch (e) { /* best effort */ }
  try { await Promise.race([require('./lib/chat-ledger').flushAll(), new Promise((r) => setTimeout(r, 2500))]); } catch (e) { /* best effort */ }
  mongoSync.close().finally(() => server.close(() => process.exit(0)));
  setTimeout(() => process.exit(0), 5000);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
