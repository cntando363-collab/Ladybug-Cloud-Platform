/**
 * Hub: business profiles, feature requests and app ratings.
 *
 *  - Business profile: "what are you using Ladybug for?" (one per user, editable any time)
 *  - Feature requests: users post ideas, vote on each other's, admin sets the status
 *  - App rating: one 1-5 star rating per user (updatable) with an optional comment
 *
 * Everything lives in db.hub so it is persisted/backed up with the rest of the data.
 */
const crypto = require('crypto');
const db = require('./store');

const USE_CASES = [
  { id: 'business', label: 'My business / shop', icon: '🏪' },
  { id: 'support', label: 'Customer support', icon: '🎧' },
  { id: 'sales', label: 'Sales & marketing', icon: '📣' },
  { id: 'community', label: 'Groups & community', icon: '👥' },
  { id: 'resell', label: 'Reselling bots / hosting', icon: '💼' },
  { id: 'fun', label: 'Fun & entertainment', icon: '🎮' },
  { id: 'personal', label: 'Personal use', icon: '🙋' },
  { id: 'school', label: 'School / church / organisation', icon: '🏫' },
  { id: 'dev', label: 'Development & testing', icon: '🧑‍💻' },
  { id: 'other', label: 'Something else', icon: '✨' },
];
const BUSINESS_TYPES = ['', 'Retail / online shop', 'Services', 'Food & hospitality', 'Education', 'Church / NGO', 'Media / creator', 'Tech / software', 'Agency / reseller', 'Individual', 'Other'];
const SIZES = ['', 'Just me', '2-5 people', '6-20 people', '21-100 people', '100+ people'];
const AUDIENCE = ['', 'Under 50 chats', '50-500 chats', '500-5,000 chats', '5,000+ chats'];
const GOALS = ['auto-replies', 'broadcasts', 'ai-assistant', 'group-management', 'orders', 'bookings', 'payments', 'music-media', 'moderation', 'analytics', 'team-inbox', 'api'];
const CATEGORIES = ['whatsapp', 'bots', 'ai', 'admin', 'billing', 'android', 'design', 'other'];
const STATUSES = ['new', 'planned', 'in-progress', 'done', 'declined'];

const FEATURE_LIMIT_PER_DAY = Number(process.env.FEATURE_REQUESTS_PER_DAY) || 5;

const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const cleanMulti = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').replace(/[ \t]+/g, ' ').trim().slice(0, max);
const newId = (p) => p + crypto.randomBytes(4).toString('hex');
const pick = (v, list, fallback = '') => (list.includes(v) ? v : fallback);

/* ------------------------------------------------------------ business profile */

function validateProfile(input) {
  const b = input || {};
  const uses = (Array.isArray(b.uses) ? b.uses : []).map((x) => String(x)).filter((x) => USE_CASES.some((u) => u.id === x));
  const unique = [...new Set(uses)].slice(0, USE_CASES.length);
  if (!unique.length) return { error: 'Pick at least one thing you use Ladybug for.' };
  const goals = [...new Set((Array.isArray(b.goals) ? b.goals : []).map(String).filter((g) => GOALS.includes(g)))];
  const country = clean(b.country, 60);
  const website = clean(b.website, 120);
  if (website && !/^(https?:\/\/)?[^\s.]+\.[^\s]{2,}$/i.test(website)) return { error: 'That website does not look right.' };
  return {
    value: {
      uses: unique,
      businessName: clean(b.businessName, 80),
      businessType: pick(b.businessType, BUSINESS_TYPES),
      teamSize: pick(b.teamSize, SIZES),
      audience: pick(b.audience, AUDIENCE),
      country,
      website,
      contactPhone: clean(b.contactPhone, 24).replace(/[^\d+ ()-]/g, ''),
      goals,
      about: cleanMulti(b.about, 500),
    },
  };
}

function getProfile(userId) {
  return db.hub().profiles[userId] || null;
}

function setProfile(userId, input) {
  const v = validateProfile(input);
  if (v.error) return v;
  const h = db.hub();
  const prev = h.profiles[userId];
  const now = Date.now();
  h.profiles[userId] = { ...v.value, createdAt: prev ? prev.createdAt : now, updatedAt: now, skipped: false };
  db.save();
  return { profile: h.profiles[userId] };
}

/** "Ask me later": remembered so the onboarding card does not nag on every visit. */
function skipProfile(userId) {
  const h = db.hub();
  const prev = h.profiles[userId];
  if (prev && !prev.skipped) return prev;
  h.profiles[userId] = prev || { uses: [], skipped: true, createdAt: Date.now(), updatedAt: Date.now(), skippedAt: Date.now() };
  h.profiles[userId].skippedAt = Date.now();
  db.save();
  return h.profiles[userId];
}

function profileSummary(userId) {
  const p = getProfile(userId);
  return { done: !!(p && !p.skipped && (p.uses || []).length), skipped: !!(p && p.skipped), profile: p && !p.skipped ? p : null };
}

/* ------------------------------------------------------------ app rating */

function rate(userId, input) {
  const stars = Math.round(Number(input && input.stars));
  if (!(stars >= 1 && stars <= 5)) return { error: 'Choose 1 to 5 stars.' };
  const h = db.hub();
  const prev = h.ratings[userId];
  const now = Date.now();
  h.ratings[userId] = {
    stars,
    comment: cleanMulti(input && input.comment, 600),
    platform: pick(input && input.platform, ['android', 'web', 'installed'], 'web'),
    createdAt: prev ? prev.createdAt : now,
    updatedAt: now,
  };
  db.save();
  return { rating: h.ratings[userId] };
}

function getRating(userId) {
  return db.hub().ratings[userId] || null;
}

/** Remember the user dismissed the rating prompt so it comes back only after a while. */
function snoozeRating(userId) {
  const h = db.hub();
  const r = h.ratings[userId];
  if (r && r.stars) return r;
  h.ratings[userId] = { stars: 0, snoozedAt: Date.now(), createdAt: Date.now(), updatedAt: Date.now() };
  db.save();
  return h.ratings[userId];
}

function ratingStats() {
  const rows = Object.entries(db.hub().ratings).filter(([, r]) => r.stars > 0);
  const dist = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let sum = 0;
  for (const [, r] of rows) { dist[r.stars]++; sum += r.stars; }
  return { count: rows.length, average: rows.length ? Math.round((sum / rows.length) * 10) / 10 : 0, distribution: dist };
}

/* ------------------------------------------------------------ feature requests */

function featureView(f, viewerId) {
  const author = db.findUserById(f.userId);
  return {
    id: f.id,
    title: f.title,
    body: f.body,
    category: f.category,
    status: f.status,
    adminNote: f.adminNote || '',
    votes: (f.votes || []).length,
    voted: !!viewerId && (f.votes || []).includes(viewerId),
    mine: !!viewerId && f.userId === viewerId,
    author: author ? author.username : 'deleted user',
    createdAt: f.createdAt,
    updatedAt: f.updatedAt,
  };
}

function listFeatures(viewerId, { status, category, mine, sort } = {}) {
  let rows = db.hub().features.slice();
  if (status && STATUSES.includes(status)) rows = rows.filter((f) => f.status === status);
  if (category && CATEGORIES.includes(category)) rows = rows.filter((f) => f.category === category);
  if (mine) rows = rows.filter((f) => f.userId === viewerId);
  rows.sort(sort === 'new'
    ? (a, b) => b.createdAt - a.createdAt
    : (a, b) => (b.votes || []).length - (a.votes || []).length || b.createdAt - a.createdAt);
  return rows.map((f) => featureView(f, viewerId));
}

function createFeature(userId, input) {
  const title = clean(input && input.title, 100);
  const body = cleanMulti(input && input.body, 1200);
  if (title.length < 4) return { error: 'Give your idea a short title (at least 4 characters).' };
  if (body.length < 10) return { error: 'Tell us a little more: what should it do and why does it help?' };
  const h = db.hub();
  const dayAgo = Date.now() - 24 * 3600 * 1000;
  if (h.features.filter((f) => f.userId === userId && f.createdAt > dayAgo).length >= FEATURE_LIMIT_PER_DAY) {
    return { error: `You can post ${FEATURE_LIMIT_PER_DAY} ideas a day. Vote on an existing one or try again tomorrow.`, code: 429 };
  }
  const dup = h.features.find((f) => f.title.toLowerCase() === title.toLowerCase());
  if (dup) return { error: 'Someone already posted that idea. Give it your vote instead.', duplicateId: dup.id, code: 409 };
  const now = Date.now();
  const f = { id: newId('FR-'), userId, title, body, category: pick(input && input.category, CATEGORIES, 'other'), status: 'new', adminNote: '', votes: [userId], createdAt: now, updatedAt: now };
  h.features.push(f);
  db.save();
  return { feature: featureView(f, userId), raw: f };
}

function toggleVote(userId, id) {
  const f = db.hub().features.find((x) => x.id === id);
  if (!f) return { error: 'Idea not found', code: 404 };
  f.votes = f.votes || [];
  const i = f.votes.indexOf(userId);
  if (i >= 0) f.votes.splice(i, 1); else f.votes.push(userId);
  db.save();
  return { feature: featureView(f, userId) };
}

function updateFeature(id, patch) {
  const f = db.hub().features.find((x) => x.id === id);
  if (!f) return { error: 'Idea not found', code: 404 };
  if (patch.status !== undefined) {
    if (!STATUSES.includes(patch.status)) return { error: 'Unknown status' };
    f.status = patch.status;
  }
  if (patch.adminNote !== undefined) f.adminNote = clean(patch.adminNote, 300);
  f.updatedAt = Date.now();
  db.save();
  return { feature: featureView(f, null), raw: f };
}

function removeFeature(userId, id, isAdmin) {
  const h = db.hub();
  const i = h.features.findIndex((x) => x.id === id);
  if (i < 0) return { error: 'Idea not found', code: 404 };
  if (!isAdmin && h.features[i].userId !== userId) return { error: 'You can only remove your own ideas.', code: 403 };
  h.features.splice(i, 1);
  db.save();
  return { ok: true };
}

/* ------------------------------------------------------------ admin overview */

function adminOverview() {
  const h = db.hub();
  const users = db.data.users || [];
  const byId = Object.fromEntries(users.map((u) => [u.id, u]));
  const profiles = Object.entries(h.profiles).filter(([, p]) => !p.skipped && (p.uses || []).length);
  const useCount = {};
  const typeCount = {};
  for (const [, p] of profiles) {
    for (const u of p.uses) useCount[u] = (useCount[u] || 0) + 1;
    if (p.businessType) typeCount[p.businessType] = (typeCount[p.businessType] || 0) + 1;
  }
  const rows = profiles.map(([uid, p]) => ({
    userId: uid,
    username: byId[uid] ? byId[uid].username : 'deleted user',
    email: byId[uid] ? byId[uid].email || '' : '',
    ...p,
  })).sort((a, b) => b.updatedAt - a.updatedAt);
  const ratings = Object.entries(h.ratings).filter(([, r]) => r.stars > 0).map(([uid, r]) => ({
    userId: uid, username: byId[uid] ? byId[uid].username : 'deleted user', ...r,
  })).sort((a, b) => b.updatedAt - a.updatedAt);
  const features = h.features.slice().sort((a, b) => (b.votes || []).length - (a.votes || []).length || b.createdAt - a.createdAt).map((f) => featureView(f, null));
  const statusCount = {};
  for (const f of features) statusCount[f.status] = (statusCount[f.status] || 0) + 1;
  return {
    profiles: rows,
    profileStats: { done: rows.length, totalUsers: users.length, useCount, typeCount },
    ratings,
    ratingStats: ratingStats(),
    features,
    featureStats: { total: features.length, byStatus: statusCount },
  };
}

function meta() {
  return { useCases: USE_CASES, businessTypes: BUSINESS_TYPES.filter(Boolean), sizes: SIZES.filter(Boolean), audiences: AUDIENCE.filter(Boolean), goals: GOALS, categories: CATEGORIES, statuses: STATUSES };
}

module.exports = {
  USE_CASES, BUSINESS_TYPES, SIZES, AUDIENCE, GOALS, CATEGORIES, STATUSES,
  validateProfile, getProfile, setProfile, skipProfile, profileSummary,
  rate, getRating, snoozeRating, ratingStats,
  listFeatures, createFeature, toggleVote, updateFeature, removeFeature,
  adminOverview, meta,
};
