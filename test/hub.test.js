/**
 * Hub: business profile, feature requests, app rating, plus the wiring that exposes them
 * (routes, admin tabs, mobile console sheet).
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lb-hub-'));
const db = require('../lib/store');
const hub = require('../lib/hub');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log('  \u2713 ' + name); };

db.addUser({ id: 'u1', username: 'alice', email: 'a@x.com' });
db.addUser({ id: 'u2', username: 'bob', email: 'b@x.com' });

console.log('\nBusiness profile');
ok('needs at least one use', () => assert.ok(hub.setProfile('u1', { uses: [] }).error));
ok('rejects unknown uses', () => assert.ok(hub.setProfile('u1', { uses: ['hack'] }).error));
ok('saves a profile and cleans input', () => {
  const r = hub.setProfile('u1', { uses: ['business', 'support', 'business'], goals: ['broadcasts', 'nope'], businessName: '  Tendai  Fashion ', businessType: 'Services', website: 'tendai.co.zw', about: 'x'.repeat(900) });
  assert.ok(!r.error, r.error);
  assert.deepStrictEqual(r.profile.uses, ['business', 'support']);
  assert.deepStrictEqual(r.profile.goals, ['broadcasts']);
  assert.strictEqual(r.profile.businessName, 'Tendai Fashion');
  assert.strictEqual(r.profile.about.length, 500);
});
ok('rejects a bad website', () => assert.ok(hub.setProfile('u1', { uses: ['fun'], website: 'not a site' }).error));
ok('summary reports done', () => assert.strictEqual(hub.profileSummary('u1').done, true));
ok('skip is remembered and not counted as done', () => {
  hub.skipProfile('u2');
  const s = hub.profileSummary('u2');
  assert.strictEqual(s.done, false);
  assert.strictEqual(s.skipped, true);
});
ok('filling the profile after skipping clears the skip', () => {
  hub.setProfile('u2', { uses: ['fun'] });
  assert.deepStrictEqual([hub.profileSummary('u2').done, hub.profileSummary('u2').skipped], [true, false]);
});

console.log('\nApp rating');
ok('stars must be 1-5', () => { assert.ok(hub.rate('u1', { stars: 0 }).error); assert.ok(hub.rate('u1', { stars: 6 }).error); });
ok('saves and updates one rating per user', () => {
  hub.rate('u1', { stars: 4, comment: 'good', platform: 'android' });
  hub.rate('u1', { stars: 5, comment: 'great' });
  hub.rate('u2', { stars: 3 });
  const st = hub.ratingStats();
  assert.strictEqual(st.count, 2);
  assert.strictEqual(st.average, 4);
  assert.strictEqual(st.distribution[5], 1);
});
ok('snoozing never overwrites a real rating', () => { hub.snoozeRating('u1'); assert.strictEqual(hub.getRating('u1').stars, 5); });
ok('a snooze alone does not count as a rating', () => {
  db.addUser({ id: 'u3', username: 'cy', email: 'c@x.com' });
  hub.snoozeRating('u3');
  assert.strictEqual(hub.ratingStats().count, 2);
});

console.log('\nFeature requests');
let fid;
ok('needs a title and detail', () => {
  assert.ok(hub.createFeature('u1', { title: 'ab', body: 'long enough body here' }).error);
  assert.ok(hub.createFeature('u1', { title: 'Scheduled sends', body: 'short' }).error);
});
ok('creates a request with the author voting for it', () => {
  const r = hub.createFeature('u1', { title: 'Scheduled sends', body: 'Send a message later to many customers', category: 'whatsapp' });
  assert.ok(!r.error, r.error);
  fid = r.feature.id;
  assert.strictEqual(r.feature.votes, 1);
  assert.strictEqual(r.feature.status, 'new');
});
ok('duplicate titles point at the original', () => {
  const r = hub.createFeature('u2', { title: 'scheduled SENDS', body: 'Same idea again, different words' });
  assert.strictEqual(r.code, 409);
  assert.strictEqual(r.duplicateId, fid);
});
ok('voting toggles', () => {
  assert.strictEqual(hub.toggleVote('u2', fid).feature.votes, 2);
  assert.strictEqual(hub.toggleVote('u2', fid).feature.votes, 1);
});
ok('daily limit is enforced', () => {
  let last;
  for (let i = 0; i < 8; i++) last = hub.createFeature('u2', { title: 'Idea number ' + i, body: 'A reasonable description ' + i });
  assert.strictEqual(last.code, 429);
});
ok('admin sets status and a note', () => {
  const r = hub.updateFeature(fid, { status: 'planned', adminNote: 'Next month' });
  assert.strictEqual(r.feature.status, 'planned');
  assert.strictEqual(r.feature.adminNote, 'Next month');
  assert.ok(hub.updateFeature(fid, { status: 'bogus' }).error);
});
ok('list can filter by status and sorts by votes', () => {
  hub.toggleVote('u2', fid);
  const top = hub.listFeatures('u1', {});
  assert.strictEqual(top[0].id, fid);
  assert.ok(hub.listFeatures('u1', { status: 'planned' }).every((f) => f.status === 'planned'));
  assert.ok(hub.listFeatures('u1', { mine: true }).every((f) => f.mine));
});
ok('only the owner (or an admin) can delete', () => {
  assert.strictEqual(hub.removeFeature('u2', fid, false).code, 403);
  assert.ok(hub.removeFeature('u1', fid, false).ok);
});

console.log('\nAdmin overview and cleanup');
ok('overview aggregates profiles, ratings and requests', () => {
  const o = hub.adminOverview();
  assert.ok(o.profiles.length >= 2);
  assert.strictEqual(o.profileStats.useCount.business, 1);
  assert.strictEqual(o.ratingStats.count, 2);
  assert.ok(o.featureStats.total >= 1);
});
ok('deleting a user removes their hub data', () => {
  db.deleteUser('u2');
  const o = hub.adminOverview();
  assert.ok(!o.profiles.some((p) => p.userId === 'u2'));
  assert.ok(!o.ratings.some((r) => r.userId === 'u2'));
});

console.log('\nWiring');
const app = read('app.js');
const appjs = read('public/js/app.js');
const index = read('public/index.html');
const sw = read('public/sw.js');
const feat = read('public/js/wa-features.js');
const appmode = read('public/js/appmode.js');
const css = read('public/css/style.css');

ok('every hub route exists and is guarded', () => {
  for (const r of ["get('/api/hub/profile'", "put('/api/hub/profile'", "put('/api/hub/rating'", "post('/api/hub/features'", "post('/api/hub/features/:id/vote'", "get('/api/admin/hub', requireAdmin", "patch('/api/admin/hub/features/:id', requireAdmin"]) {
    assert.ok(app.includes('app.' + r), 'missing ' + r);
  }
});
ok('scripts are loaded and precached', () => {
  for (const f of ['lb-hub.js', 'wa-features.js']) {
    assert.ok(index.includes('/js/' + f), f + ' not in index.html');
    assert.ok(sw.includes("'/js/" + f + "'"), f + ' not precached');
  }
});
ok('the feedback page is a real route and linked from the nav', () => {
  assert.ok(/'\/feedback': renderFeedback/.test(appjs));
  assert.ok(appjs.includes('href="#/feedback"'));
});
ok('admin panel is grouped and has the three new tabs', () => {
  assert.ok(appjs.includes('const ADMIN_GROUPS'));
  for (const t of ['profiles', 'features', 'ratings']) assert.ok(appjs.includes("state.adminTab === '" + t + "'"), t);
});
ok('every Features-sheet tool is wired in the console', () => {
  const dispatch = /const TOOL = \{([\s\S]*?)\n  \};/.exec(appjs)[1];
  const wired = [...dispatch.matchAll(/^\s*([a-z]+):\s*\(\)/gm)].map((m) => m[1]);
  const listed = [...feat.matchAll(/tool: '([a-z]+)'/g)].map((m) => m[1]);
  assert.ok(listed.length >= 25);
  assert.deepStrictEqual(listed.filter((t) => !wired.includes(t)), []);
  assert.deepStrictEqual(wired.filter((t) => !listed.includes(t)), []);
});
ok('the console exposes the tool map to WAFEAT', () => {
  assert.ok(appjs.includes('window.__lbWaTools = TOOL'));
  assert.ok(/WAFEAT\.init\(/.test(appjs));
});
ok('phones in a normal browser get the app shell (no Desktop site needed)', () => {
  assert.ok(appmode.includes('phoneBrowser()'));
  assert.ok(/pointer: coarse/.test(appmode));
  assert.ok(appmode.includes("setAttribute('data-appweb', '1')"));
  assert.ok(/data-act="webview"/.test(appmode), 'no way back to the website layout');
});
ok('mobile bottom bar and features sheet are styled', () => {
  for (const sel of ['.waf-sheet', '.waf-bar', '.waf-tile', '.lbh-sheet', '.adm-group']) assert.ok(css.includes(sel), sel);
});

console.log('\n' + pass + ' passed');
