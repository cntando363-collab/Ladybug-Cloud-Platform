/** Business Guard: rules, consent, response clock, lead board, SLA sweeps, billing and wiring. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-test-'));
const bg = require('../lib/bizguard');
const billing = require('../lib/billing');
const db = require('../lib/store');

let pass = 0; let fail = 0;
const ok = (name, fn) => { try { fn(); pass++; console.log('  \u2713 ' + name); } catch (e) { fail++; console.log('  \u2717 ' + name + '\n    ' + e.message); } };
const cats = (t, o) => bg.classify(t, o).map((h) => h.cat);
const MIN = 60000; const HOUR = 3600000;

console.log('\nBusiness Guard');

/* ---------------------------------------------------------------- rules */
ok('card numbers that pass Luhn are flagged and masked, random digits are not', () => {
  assert.deepStrictEqual(cats('my card is 4111 1111 1111 1111 exp 12/27', { dir: 'out' }), ['leak']);
  const hit = bg.classify('4111 1111 1111 1111', { dir: 'out' })[0];
  assert.ok(hit.masked);
  assert.ok(!/4111 1111 1111/.test(bg.maskSecrets('card 4111 1111 1111 1111')));
  assert.deepStrictEqual(cats('order 1234 5678 9012 3456', { dir: 'in' }), []);
});
ok('OTPs, PINs and passwords are flagged serious and never stored in the clear', () => {
  const h = bg.classify('your otp is 482913', { dir: 'in' })[0];
  assert.strictEqual(h.cat, 'leak'); assert.strictEqual(h.sev, 3);
  assert.ok(!/482913/.test(bg.maskSecrets('your otp is 482913')));
  assert.ok(!/hunter2/.test(bg.maskSecrets('my password is hunter2')));
  assert.deepStrictEqual(cats('the password is hunter2', { dir: 'out' }), ['leak']);
});
ok('supplier bank-detail fraud is caught only when it comes from outside', () => {
  assert.deepStrictEqual(cats('we have changed our bank details, please use the new account', { dir: 'in' }), ['fraud']);
  assert.deepStrictEqual(cats('we have changed our bank details', { dir: 'out' }), []);
  assert.ok(cats('send me a gift card urgently', { dir: 'in' }).includes('fraud'));
});
ok('complaints, refunds and legal threats get the right category and severity', () => {
  assert.ok(cats('I want a refund, my order never arrived', { dir: 'in' }).includes('complaint'));
  const legal = bg.classify('I will contact my lawyer and the consumer protection office', { dir: 'in' })[0];
  assert.strictEqual(legal.cat, 'legal'); assert.strictEqual(legal.sev, 3);
});
ok('staff conduct rules only fire on outgoing messages', () => {
  assert.ok(cats('pay directly to my personal account, no receipt', { dir: 'out' }).includes('conduct'));
  assert.deepStrictEqual(cats('pay directly to my personal account, no receipt', { dir: 'in' }), []);
  assert.ok(cats('whatsapp me on my personal number', { dir: 'out' }).includes('conduct'));
});
ok('abuse from staff is serious, from customers only a heads-up', () => {
  assert.strictEqual(bg.classify('you are an idiot', { dir: 'out' })[0].sev, 2);
  assert.strictEqual(bg.classify('you are an idiot', { dir: 'in' })[0].sev, 1);
});
ok('sensitivity gates the softer rules and keywords always work', () => {
  assert.deepStrictEqual(cats('it is cheaper at the other shop', { dir: 'in', sensitivity: 'relaxed' }), []);
  assert.ok(cats('it is cheaper at the other shop', { dir: 'in', sensitivity: 'balanced' }).includes('competitor'));
  assert.ok(cats('Do you stock ACME widgets?', { dir: 'in', sensitivity: 'relaxed', keywords: ['acme'] }).includes('watch'));
});
ok('normal chat is not flagged', () => {
  assert.deepStrictEqual(cats('Good morning, your order #4521 ships tomorrow. Thanks!', { dir: 'out' }), []);
  assert.deepStrictEqual(cats('Hi, do you have this in blue?', { dir: 'in' }), []);
});
ok('lead and quote detection', () => {
  assert.ok(bg.looksLikeLead('How much is the large one? Can you deliver to Harare?'));
  assert.ok(!bg.looksLikeLead('ok thanks'));
  assert.ok(bg.looksLikeQuote('The total is $45, delivery included'));
  assert.ok(bg.looksLikeQuote('That comes to 120 ZAR'));
  assert.ok(!bg.looksLikeQuote('Good morning, how can I help?'));
});

/* ---------------------------------------------------------------- consent and limits */
ok('owner and staff confirmation are both required', () => {
  assert.throws(() => bg.checkConsent({ businessName: 'Acme' }), /belongs to your business/);
  assert.throws(() => bg.checkConsent({ isOwner: true, businessName: 'Acme' }), /have been told/);
  assert.throws(() => bg.checkConsent({ isOwner: true, staffInformed: true }), /business name/);
  assert.strictEqual(bg.checkConsent({ isOwner: true, staffInformed: true, businessName: ' Acme ' }).businessName, 'Acme');
});
ok('settings are validated', () => {
  assert.throws(() => bg.cleanCfg({ slaMinutes: 1 }, bg.DEFAULT_CFG), /Reply target/);
  assert.throws(() => bg.cleanCfg({ workDays: [] }, bg.DEFAULT_CFG), /working day/);
  assert.throws(() => bg.cleanCfg({ sensitivity: 'paranoid' }, bg.DEFAULT_CFG));
  const c = bg.cleanCfg({ ignore: '+263 77 123 4567, 12', keywords: 'Acme\n, ZIM Corp', workDays: '1,2,3' }, bg.DEFAULT_CFG);
  assert.deepStrictEqual(c.ignore, ['263771234567']);
  assert.deepStrictEqual(c.keywords, ['acme', 'zim corp']);
  assert.deepStrictEqual(c.workDays, [1, 2, 3]);
});

/* ---------------------------------------------------------------- billing */
ok('Business Guard is a $10 / 30 day pass for 5 lines and is separate from Parental Guide', () => {
  assert.strictEqual(billing.cfg.bizguardPriceUsd, 10);
  assert.strictEqual(billing.cfg.bizguardDays, 30);
  assert.strictEqual(billing.cfg.bizguardLines, 5);
  assert.ok(billing.FEATURES.bizguard);
  const u = { id: 'u1', bizguardUntil: null };
  assert.ok(/\$10 per 30 days/.test(bg.canLink(u)));
  u.bizguardUntil = Date.now() + 5 * 86400000;
  assert.strictEqual(bg.canLink(u), null);
  assert.ok(!billing.featureActive({ parentalUntil: Date.now() + 1e9 }, 'bizguard'));
  assert.ok(billing.summary(u).bizguard.active);
});
ok('a business guardian bot runs on the Business Guard pass, not coins or the Parental pass', () => {
  const bot = { guardian: true, guardianKind: 'business' };
  assert.strictEqual(billing.authorize({ id: 'x', parentalUntil: Date.now() + 1e9 }, bot).ok, false);
  assert.ok(/Business Guard pass has ended/.test(billing.authorize({ id: 'x' }, bot).reason));
  assert.strictEqual(billing.authorize({ id: 'x', bizguardUntil: Date.now() + 1e9 }, bot).ok, true);
});

/* ---------------------------------------------------------------- response clock and lead board */
// 2026-12-09 is a Wednesday. The line is in UTC with hours 08-18, Mon-Fri.
const at = (h, m = 0, dayOff = 0) => Date.UTC(2026, 11, 9 + dayOff, h, m);
const user = { id: 'u1', bizguardUntil: Date.now() + 9e9 };
const bot = { id: 'b1', name: 'Sales line' };
const rec = bg.enroll(user, bot, { isOwner: true, staffInformed: true, businessName: 'Acme', tzOffsetMin: 0 }, { ip: '1.1.1.1' });
rec.activatedAt = at(0) - HOUR;
let n = 0;
const msg = (jid, text, ts, fromMe = false, name = 'Tariro') => bg.processMessage(rec, jid, { id: 'm' + (++n), text, ts: Math.floor(ts / 1000), fromMe, senderName: fromMe ? undefined : name, type: 'text' }, ts);

ok('business hours and the reply clock skip nights and weekends', () => {
  assert.ok(bg._isOpen(at(9), rec.cfg));
  assert.ok(!bg._isOpen(at(20), rec.cfg));
  assert.ok(!bg._isOpen(at(10, 0, 3), rec.cfg)); // Saturday
  assert.strictEqual(bg._openMinutesBetween(at(17, 30), at(8, 30, 1), rec.cfg), 60); // 17:30-18:00 + 08:00-08:30
  assert.strictEqual(bg._openMinutesBetween(at(20), at(21), rec.cfg), 0);
});
ok('a quick reply is recorded and counts as within target', () => {
  msg('111@s.whatsapp.net', 'Hi, how much is the large kettle?', at(9, 0));
  assert.strictEqual(bg.openChats(rec, at(9, 5)).length, 1);
  assert.ok(bg.openChats(rec, at(9, 5))[0].lead);
  msg('111@s.whatsapp.net', 'Hello! It is $45 including delivery.', at(9, 10), true);
  assert.strictEqual(bg.openChats(rec, at(9, 11)).length, 0);
  const r = bg.report('b1', { days: 1, now: at(9, 30) });
  assert.strictEqual(r.response.replies, 1);
  assert.strictEqual(r.response.avgReplyMin, 10);
  assert.strictEqual(r.response.withinTargetPct, 100);
  assert.strictEqual(r.totals.leads, 1);
  assert.strictEqual(r.totals.quotes, 1);
});
ok('a customer left waiting becomes a missed-lead event once, and alerts the owner', () => {
  const inbox = []; bg.configure({ notify: (uid, text) => inbox.push({ uid, text }) });
  msg('222@s.whatsapp.net', 'Do you have the blue sofa in stock? Need delivery to Bulawayo', at(10, 0), false, 'Farai');
  assert.strictEqual(bg.sweep(rec, at(10, 20)).length, 0);
  const ev = bg.sweep(rec, at(10, 40));
  assert.strictEqual(ev.length, 1);
  assert.strictEqual(ev[0].cat, 'missed_lead');
  assert.strictEqual(bg.sweep(rec, at(11, 0)).length, 0); // not repeated
  assert.ok(inbox.some((m) => /Customer waiting for a reply/.test(m.text) && m.uid === 'u1'));
  assert.strictEqual(bg.report('b1', { days: 1, now: at(11) }).totals.missed, 1);
});
ok('a message at night does not start the clock until the shop opens', () => {
  msg('333@s.whatsapp.net', 'Price for 10 chairs please', at(22, 0), false, 'Chipo');
  assert.strictEqual(bg.sweep(rec, at(23, 0)).filter((e) => e.jid === '333@s.whatsapp.net').length, 0);
  assert.strictEqual(bg.sweep(rec, at(8, 10, 1)).filter((e) => e.jid === '333@s.whatsapp.net').length, 0);
  assert.strictEqual(bg.sweep(rec, at(8, 40, 1)).filter((e) => e.jid === '333@s.whatsapp.net').length, 1);
});
ok('a quote with no answer goes on the follow-up list and is flagged once after the follow-up time', () => {
  assert.ok(bg.followUps(rec, at(12)).some((f) => f.number === '111' && !f.due));
  const ev = bg.sweep(rec, at(10, 0, 1)).filter((e) => e.cat === 'followup');
  assert.strictEqual(ev.length, 1);
  assert.strictEqual(bg.sweep(rec, at(12, 0, 1)).filter((e) => e.cat === 'followup').length, 0);
  assert.ok(bg.followUps(rec, at(12, 0, 1)).find((f) => f.number === '111').due);
  // the customer answering clears it
  msg('111@s.whatsapp.net', 'ok I will take it', at(13, 0, 1));
  assert.ok(!bg.followUps(rec, at(13, 5, 1)).some((f) => f.number === '111'));
});
ok('groups and ignored numbers never start the response clock', () => {
  rec.cfg = bg.cleanCfg({ ignore: '263771110000' }, rec.cfg);
  msg('263771110000@s.whatsapp.net', 'how much is the delivery?', at(14, 0, 1), false, 'Owner');
  msg('12345-678@g.us', 'anyone know the price?', at(14, 1, 1), false, 'Someone');
  assert.ok(!bg.openChats(rec, at(16, 0, 1)).some((o) => o.number === '263771110000'));
  assert.ok(!bg.openChats(rec, at(16, 0, 1)).some((o) => /g\.us/.test(o.jid)));
});
ok('safety flags are stored with secrets masked, deduplicated by message id, and alert immediately', () => {
  const inbox = []; bg.configure({ notify: (uid, text) => inbox.push(text) });
  const m = { id: 'leak1', text: 'my card is 4111 1111 1111 1111 cvv 123', ts: Math.floor(at(15, 0, 1) / 1000), fromMe: true, type: 'text' };
  const evs = bg.processMessage(rec, '444@s.whatsapp.net', m, at(15, 0, 1));
  assert.strictEqual(evs.length, 1);
  assert.strictEqual(evs[0].cat, 'leak');
  assert.ok(!/4111 1111 1111 1111/.test(evs[0].snippet), evs[0].snippet);
  assert.ok(inbox.some((t) => /Sensitive data shared/.test(t)));
  assert.strictEqual(bg.processMessage(rec, '444@s.whatsapp.net', m, at(15, 0, 1)).length, 0);
});
ok('history from before monitoring was switched on is ignored', () => {
  const evs = bg.processMessage(rec, '555@s.whatsapp.net', { id: 'old1', text: 'my password is secret99', ts: Math.floor((rec.activatedAt - 10 * HOUR) / 1000), fromMe: false, type: 'text' }, at(15, 0, 1));
  assert.strictEqual(evs.length, 0);
});

/* ---------------------------------------------------------------- reading it back, digests, notice */
ok('events can be listed, filtered and acknowledged', () => {
  const all = bg.events('b1', { limit: 50 });
  assert.ok(all.length >= 3);
  assert.ok(all.every((e) => e.label && e.icon));
  const leak = bg.events('b1', { cat: 'leak' })[0];
  assert.strictEqual(bg.ack('b1', leak.id), 1);
  assert.strictEqual(bg.events('b1', { cat: 'leak' })[0].ack, true);
  assert.throws(() => bg.ack('nope', 'all'), /not found/);
});
ok('the view and the daily digest read well', () => {
  const v = bg.view(rec, at(16, 0, 1));
  assert.strictEqual(v.businessName, 'Acme');
  assert.ok(['low', 'medium', 'high'].includes(v.risk));
  const d = bg.digestText(rec, 'weekly', at(18, 0, 1));
  assert.ok(/Business Guard weekly summary/.test(d));
  assert.ok(/Replies: 1/.test(d));
  assert.ok(/waited longer than your target/.test(d));
});
ok('tick sends each digest once and skips owners without a pass', () => {
  bg.configure({ notify: () => {} });
  const realFind = db.findUserById;
  db.findUserById = (id) => (id === 'u1' ? user : null);
  const done = () => { db.findUserById = realFind; };
  rec.cfg.digestHour = 0;
  const first = bg.tick(at(19, 0, 1));
  assert.strictEqual(first.length, 1);
  assert.strictEqual(bg.tick(at(19, 1, 1)).length, 0);
  rec.lastDigestKey = null;
  user.bizguardUntil = 1;
  assert.strictEqual(bg.tick(at(19, 2, 1)).length, 0);
  user.bizguardUntil = Date.now() + 9e9;
  done();
});
ok('the line is told what is monitored, once, in plain words', () => {
  const t = bg.noticeText(rec);
  assert.ok(/Business Guard is active/.test(t) && /Acme/.test(t) && /Linked devices/.test(t) && /cannot send messages/.test(t));
  let sent = 0; rec.noticeSentAt = null;
  assert.strictEqual(bg.onConnected('b1', () => { sent++; return Promise.resolve(); }), true);
  assert.strictEqual(bg.onConnected('b1', () => { sent++; return Promise.resolve(); }), false);
  assert.strictEqual(sent, 1);
});
ok('unlinking raises a serious alert, export holds no message text, removal erases everything', () => {
  const ev = bg.onLoggedOut('b1');
  assert.strictEqual(ev.sev, 3);
  const exp = JSON.stringify(bg.exportData('b1'));
  assert.ok(!/4111 1111/.test(exp));
  assert.strictEqual(bg.remove('b1'), true);
  assert.strictEqual(bg.line('b1'), null);
  assert.strictEqual(bg.report('b1'), null);
});

/* ---------------------------------------------------------------- wiring */
ok('the app, bot host and payments are wired to Business Guard', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  const bots = fs.readFileSync(path.join(__dirname, '..', 'lib', 'bots.js'), 'utf8');
  const pay = fs.readFileSync(path.join(__dirname, '..', 'lib', 'payments.js'), 'utf8');
  assert.ok(/bizguard/.test(pay));
  assert.ok(/guardianKind === 'business' \? '.\/bizguard'/.test(bots));
  assert.ok(/'bizguard'/.test(app) && /bizguard\.remove\(bot\.id\)/.test(app));
  assert.ok(/\/api\/bizguard/.test(app));
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
