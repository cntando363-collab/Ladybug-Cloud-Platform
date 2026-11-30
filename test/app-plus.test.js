/**
 * Tests for the installed-app extras:
 *   lib/appsuite.js        overview, health scores, attention list, alert diff
 *   public/js/appplus.js   prefs, PIN hashing and lockout, client-side diff, formatting
 *   wiring                 index.html, service worker, CSS, manifest, endpoints
 *
 * Run: node test/app-plus.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const suite = require('../lib/appsuite');
const plus = require('../public/js/appplus.js');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0;
const queue = [];
const ok = (name, fn) => queue.push([name, fn]);

const NOW = 1_800_000_000_000;
const H = 3600 * 1000;
const bot = (o = {}) => Object.assign({
  id: 'b1', name: 'Alpha', status: 'running', running: true, startedAt: NOW - 5 * H, restarts: 0,
  lastError: null, hasSession: true, coinPaidUntil: NOW + 10 * 24 * H, suspendedReason: null, resources: { memMB: 120, cpu: 2 }, role: 'owner',
}, o);

console.log('\nApp suite (server)');
ok('a clean running bot scores 100 and is "great"', () => {
  const h = suite.healthOf(bot(), NOW);
  assert.strictEqual(h.score, 100); assert.strictEqual(h.label, 'great');
});
ok('restarts, errors and expiring coins lower the score', () => {
  const h = suite.healthOf(bot({ restarts: 3, lastError: 'x', coinPaidUntil: NOW + H }), NOW);
  assert.strictEqual(h.score, 100 - 18 - 15 - 10);
  assert.ok(h.flags.includes('restarts') && h.flags.includes('error') && h.flags.includes('expiring'));
});
ok('restart penalty is capped at 30', () => {
  assert.strictEqual(suite.healthOf(bot({ restarts: 50 }), NOW).score, 70);
});
ok('crashed is 0, stopped is idle (null), suspended is idle with a flag', () => {
  assert.strictEqual(suite.healthOf(bot({ status: 'crashed', running: false }), NOW).score, 0);
  const idle = suite.healthOf(bot({ status: 'stopped', running: false }), NOW);
  assert.strictEqual(idle.score, null); assert.strictEqual(idle.label, 'idle');
  const sus = suite.healthOf(bot({ status: 'stopped', running: false, suspendedReason: 'No coins' }), NOW);
  assert.strictEqual(sus.label, 'suspended');
});
ok('health never goes below 0 or above 100', () => {
  const s = suite.healthOf(bot({ restarts: 99, lastError: 'e', hasSession: false, coinPaidUntil: NOW + 1, resources: { memMB: 5000 } }), NOW).score;
  assert.ok(s >= 0 && s <= 100);
});
ok('null / missing bot does not throw', () => {
  assert.strictEqual(suite.healthOf(null).score, 0);
  const o = suite.buildOverview({});
  assert.strictEqual(o.totals.total, 0); assert.strictEqual(o.totals.health, null); assert.deepStrictEqual(o.attention, []);
});
ok('overview totals, uptime and averages', () => {
  const o = suite.buildOverview({
    bots: [bot(), bot({ id: 'b2', name: 'Beta', status: 'stopped', running: false }), bot({ id: 'b3', name: 'Gamma', status: 'crashed', running: false, lastError: 'boom' })],
    unseen: 4, now: NOW,
  });
  assert.deepStrictEqual([o.totals.total, o.totals.running, o.totals.stopped, o.totals.crashed], [3, 1, 1, 1]);
  assert.strictEqual(o.totals.health, 50); // (100 + 0) / 2, the idle bot is not averaged in
  assert.strictEqual(o.bots[0].uptimeMs, 5 * H);
  assert.strictEqual(o.bots[1].uptimeMs, 0);
  assert.strictEqual(o.unseen, 4);
});
ok('attention list: crash, suspension, loop, expiry, no session, limits, sorted by severity', () => {
  const o = suite.buildOverview({
    bots: [
      bot({ id: 'a', name: 'A', status: 'crashed', running: false, lastError: 'ECONNRESET' }),
      bot({ id: 'b', name: 'B', status: 'stopped', running: false, suspendedReason: 'Out of coins' }),
      bot({ id: 'c', name: 'C', restarts: 4 }),
      bot({ id: 'd', name: 'D', coinPaidUntil: NOW + 5 * H }),
      bot({ id: 'e', name: 'E', hasSession: false }),
    ],
    usage: { plan: { key: 'free', name: 'Free' }, meters: { messages: { used: 100, cap: 100, pct: 100, over: true, warn: true }, ai: { used: 85, cap: 100, pct: 85, over: false, warn: true } } },
    now: NOW,
  });
  const kinds = o.attention.map((a) => a.kind);
  for (const k of ['crashed', 'suspended', 'restart-loop', 'expiring', 'no-session', 'limit', 'limit-soon']) assert.ok(kinds.includes(k), 'missing ' + k + ' in ' + kinds);
  const rank = { high: 0, medium: 1, low: 2 };
  for (let i = 1; i < o.attention.length; i++) assert.ok(rank[o.attention[i - 1].severity] <= rank[o.attention[i].severity], 'not sorted');
  assert.strictEqual(o.plan.name, 'Free');
});
ok('a healthy account has an empty attention list', () => {
  assert.deepStrictEqual(suite.buildOverview({ bots: [bot()], now: NOW }).attention, []);
});
ok('overview is JSON-safe and does not leak bot secrets', () => {
  const o = suite.buildOverview({ bots: [Object.assign(bot(), { sessionId: 'SECRET', env: { K: 'V' } })], now: NOW });
  const s = JSON.stringify(o);
  assert.ok(!s.includes('SECRET') && !s.includes('"env"'));
});

console.log('\nAlert diff');
const ovOf = (...b) => suite.buildOverview({ bots: b, now: NOW });
ok('no alerts on the first poll', () => {
  assert.deepStrictEqual(suite.diffOverviews(null, ovOf(bot())), []);
  assert.deepStrictEqual(plus.diffOverviews(null, ovOf(bot())), []);
});
ok('crash, offline, recovery are detected', () => {
  const up = ovOf(bot());
  const crashed = ovOf(bot({ status: 'crashed', running: false }));
  const stopped = ovOf(bot({ status: 'stopped', running: false }));
  assert.strictEqual(suite.diffOverviews(up, crashed)[0].type, 'bot-crashed');
  assert.strictEqual(suite.diffOverviews(up, stopped)[0].type, 'bot-down');
  assert.strictEqual(suite.diffOverviews(stopped, up)[0].type, 'bot-up');
  assert.deepStrictEqual(suite.diffOverviews(up, up), []);
});
ok('a bot that was already crashed does not alert again', () => {
  const c = ovOf(bot({ status: 'crashed', running: false }));
  assert.deepStrictEqual(suite.diffOverviews(c, c), []);
});
ok('a brand-new high severity item alerts once, but not on top of a crash alert', () => {
  const a = suite.buildOverview({ bots: [bot()], now: NOW });
  const b = suite.buildOverview({ bots: [bot()], usage: { meters: { messages: { used: 9, cap: 9, over: true, warn: true } } }, now: NOW });
  const d = suite.diffOverviews(a, b);
  assert.strictEqual(d.length, 1); assert.strictEqual(d[0].type, 'new-attention');
  assert.deepStrictEqual(suite.diffOverviews(b, b), []);
  const crash = suite.diffOverviews(ovOf(bot()), ovOf(bot({ status: 'crashed', running: false })));
  assert.strictEqual(crash.length, 1);
});
ok('server and client diff agree on a spread of transitions', () => {
  const states = [bot(), bot({ status: 'crashed', running: false }), bot({ status: 'stopped', running: false }), bot({ status: 'starting', running: false }), bot({ id: 'b9' })];
  for (const x of states) for (const y of states) {
    assert.deepStrictEqual(plus.diffOverviews(ovOf(x), ovOf(y)), suite.diffOverviews(ovOf(x), ovOf(y)));
  }
});

console.log('\nApp Plus (client helpers)');
ok('sanitizePrefs fills defaults and rejects junk', () => {
  const p = plus.sanitizePrefs({ theme: 'neon', accent: 'x', textScale: 9999, lockAfter: 7, haptics: 'yes' });
  assert.strictEqual(p.theme, 'dark'); assert.strictEqual(p.accent, 'blue'); assert.strictEqual(p.textScale, 130);
  assert.strictEqual(p.lockAfter, 1); assert.strictEqual(p.haptics, true);
  assert.deepStrictEqual(plus.sanitizePrefs(null), plus.sanitizePrefs(undefined));
  assert.strictEqual(plus.sanitizePrefs({ textScale: 'abc' }).textScale, 100);
  assert.strictEqual(plus.sanitizePrefs({ textScale: 1 }).textScale, 85);
});
ok('a lock without a PIN is switched off so nobody gets locked out', () => {
  const p = plus.sanitizePrefs({ lock: true, credId: 'abcdefghij' });
  assert.strictEqual(p.lock, false); assert.strictEqual(p.credId, '');
});
ok('a well-formed PIN hash keeps the lock on', () => {
  const p = plus.sanitizePrefs({ lock: true, pinHash: 'a'.repeat(64), pinSalt: 'b'.repeat(32), credId: 'abcdefghij' });
  assert.strictEqual(p.lock, true); assert.strictEqual(p.credId, 'abcdefghij');
  assert.strictEqual(plus.sanitizePrefs({ lock: true, pinHash: 'zz', pinSalt: 'b'.repeat(32) }).lock, false);
});
ok('PIN rules: 4 to 8 digits only', () => {
  for (const g of ['1234', '12345678', '0000']) assert.ok(plus.validPin(g), g);
  for (const b of ['123', '123456789', 'abcd', '12 34', '', '12.4']) assert.ok(!plus.validPin(b), b);
});
ok('lockout ladder grows and then holds at an hour', () => {
  assert.deepStrictEqual([0, 1, 4].map(plus.lockoutSeconds), [0, 0, 0]);
  assert.deepStrictEqual([5, 6, 7, 8, 9, 10, 99].map(plus.lockoutSeconds), [30, 60, 300, 900, 3600, 3600, 3600]);
});
ok('sameHash compares exactly', () => {
  assert.ok(plus.sameHash('abc', 'abc')); assert.ok(!plus.sameHash('abc', 'abd')); assert.ok(!plus.sameHash('abc', 'abcd')); assert.ok(!plus.sameHash(null, 'a'));
});
ok('formatting helpers', () => {
  assert.strictEqual(plus.fmtDuration(10_000), 'just now'); assert.strictEqual(plus.fmtDuration(5 * 60_000), '5m');
  assert.strictEqual(plus.fmtDuration(3 * H + 20 * 60_000), '3h 20m'); assert.strictEqual(plus.fmtDuration(50 * H), '2d 2h');
  assert.strictEqual(plus.fmtBytes(0), '0 B'); assert.strictEqual(plus.fmtBytes(1536), '1.5 KB'); assert.strictEqual(plus.fmtBytes(5 * 1048576), '5.0 MB');
  assert.strictEqual(plus.median([9, 1, 5]), 5); assert.strictEqual(plus.median([]), 0);
  assert.deepStrictEqual([null, 90, 70, 10].map(plus.healthTone), ['idle', 'good', 'ok', 'bad']);
});
ok('fleetTone follows the worst problem', () => {
  assert.strictEqual(plus.fleetTone(null), 'idle');
  assert.strictEqual(plus.fleetTone(ovOf(bot())), 'good');
  assert.strictEqual(plus.fleetTone(ovOf(bot({ status: 'crashed', running: false }))), 'bad');
  assert.strictEqual(plus.fleetTone(ovOf(bot({ restarts: 4 }))), 'ok');
  assert.strictEqual(plus.fleetTone(ovOf(bot({ status: 'stopped', running: false }))), 'idle');
});

console.log('\nApp Plus (wiring)');
ok('app.js exposes the overview and ping endpoints, auth only on the overview', () => {
  const a = read('app.js');
  assert.ok(/app\.get\('\/api\/app\/overview', requireAuth/.test(a));
  assert.ok(/app\.get\('\/api\/app\/ping', \(req, res\)/.test(a));
  assert.ok(/require\('\.\/lib\/appsuite'\)/.test(a));
});
ok('appplus.js is loaded after appmode.js and precached', () => {
  const idx = read('public/index.html');
  assert.ok(idx.indexOf('/js/appmode.js') < idx.indexOf('/js/appplus.js'));
  assert.ok(/'\/js\/appplus\.js'/.test(read('public/sw.js')));
});
ok('the service worker cache version was bumped and handles notification taps', () => {
  const sw = read('public/sw.js');
  assert.ok(/VERSION = 'ladybug-v(2[3-9]|[3-9]\d)'/.test(sw));
  assert.ok(/notificationclick/.test(sw));
});
ok('the sheet gets its App exclusives group and every action has a handler', () => {
  const src = read('public/js/appplus.js');
  const acts = [...src.matchAll(/act: '([a-z]+)'/g)].map((m) => m[1]);
  assert.deepStrictEqual(acts.sort(), ['hub', 'lab', 'lock']);
  for (const a of acts) assert.ok(new RegExp('A\\.actions\\.' + a + ' =').test(src), 'no handler for ' + a);
  const mode = read('public/js/appmode.js');
  assert.ok(/LBAPP\.actions\[a\]/.test(mode) && /it\.act/.test(mode));
  assert.ok(/LadybugCloudApp/.test(mode.split('function detect')[1].split('var ON')[0]));
});
ok('appplus only runs in app mode and never touches the website', () => {
  const src = read('public/js/appplus.js');
  assert.ok(/!window\.LBAPP \|\| !window\.LBAPP\.on/.test(src));
});
ok('every CSS hook used by appplus.js exists in style.css', () => {
  const css = read('public/css/style.css');
  for (const sel of ['.plus-lock', '.plus-hero', '.plus-ring', '.plus-bot', '.plus-att', '.plus-row', '.plus-key', '.plus-banner', '.plus-pull', '.plus-diag', '.plus-swatch', '.plus-dot']) {
    assert.ok(css.includes(sel), 'missing ' + sel);
  }
  assert.ok(/data-theme="amoled"/.test(css) && /data-privacy="1"/.test(css) && /data-saver="1"/.test(css));
});
ok('the manifest declares app shortcuts that point at real routes', () => {
  const m = JSON.parse(read('public/manifest.webmanifest'));
  assert.ok(m.shortcuts.length >= 3);
  const appjs = read('public/js/app.js');
  for (const s of m.shortcuts) {
    const route = /#(\/[a-z]+)/.exec(s.url)[1];
    assert.ok(new RegExp("'" + route + "':\\s*render").test(appjs), 'no route ' + route);
  }
});

(async () => {
  // PIN hashing needs async, run it first-class
  queue.push(['PIN hash is deterministic per salt, differs across salts and PINs, and is 64 hex chars', async () => {
    const s1 = plus.randomHex(16), s2 = plus.randomHex(16);
    assert.ok(/^[0-9a-f]{32}$/.test(s1) && s1 !== s2);
    const a = await plus.hashPin('1234', s1), b = await plus.hashPin('1234', s1), c = await plus.hashPin('1234', s2), d = await plus.hashPin('1235', s1);
    assert.ok(/^[0-9a-f]{64}$/.test(a));
    assert.strictEqual(a, b); assert.notStrictEqual(a, c); assert.notStrictEqual(a, d);
    assert.ok(plus.sameHash(a, b) && !plus.sameHash(a, d));
  }]);
  let failed = 0;
  for (const [name, fn] of queue) {
    try { await fn(); pass++; console.log('  \u2713 ' + name); } catch (e) { failed++; console.log('  \u2717 ' + name + '\n      ' + e.message); }
  }
  console.log(`\n${pass} passed, ${failed} failed`);
  if (failed) process.exit(1);
})();
