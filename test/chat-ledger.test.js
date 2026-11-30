// Nothing is ever lost: the ledger keeps every message across restarts, serves old history and exports it.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-'));
process.env.DATA_DIR = tmp;
delete process.env.MONGODB_URI; delete process.env.MONGO_URL;
const load = () => { for (const k of Object.keys(require.cache)) if (/lib[\\/](chat-ledger|mongo-sync)\.js$/.test(k)) delete require.cache[k]; return require('../lib/chat-ledger'); };

let pass = 0, fail = 0;
const ok = (name, fn) => { try { fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + '\n    ' + e.message); } };

const JID = '263771234567@s.whatsapp.net';
const GRP = '120363000000000@g.us';
const msg = (i, extra = {}) => ({ id: 'M' + i, ts: 1700000000 + i, fromMe: i % 2 === 0, type: 'text', text: 'hello ' + i, sender: '263771234567', ...extra });
const BOT = 'bot1';

console.log('Chat ledger');
let L = load();
ok('records 1000 messages, none trimmed', () => {
  const ops = [];
  for (let i = 1; i <= 1000; i++) ops.push({ o: 'm', j: JID, e: msg(i) });
  ops.push({ o: 'c', j: JID, c: { name: 'Tendai', unread: 2, lastTs: 1700001000, lastText: 'hello 1000', lastFromMe: true } });
  ops.push({ o: 'm', j: GRP, e: msg(1, { text: 'group hi, "quoted", comma' }) });
  ops.push({ o: 'c', j: GRP, c: { name: 'Team', lastTs: 1700000001, lastText: 'group hi' } });
  L.record(BOT, ops);
  assert.strictEqual(L.count(BOT), 1001);
});

L = load(); // simulate a full site restart: fresh process memory, same disk
ok('everything is still there after a restart', () => {
  assert.strictEqual(L.count(BOT), 1001);
  const c = L.chats(BOT);
  assert.deepStrictEqual(c.map((x) => x.name), ['Tendai', 'Team']);
  assert.strictEqual(c[0].lastText, 'hello 1000');
});
ok('pages back to the very first message', () => {
  let page = L.messages(BOT, JID, { limit: 200 });
  let total = page.messages.length, first = page.messages[0];
  while (page.hasMore) { page = L.messages(BOT, JID, { limit: 200, before: first.ts }); total += page.messages.length; first = page.messages[0]; }
  assert.strictEqual(total, 1000);
  assert.strictEqual(first.id, 'M1');
});
ok('newer versions win (edit, reaction, delete) without duplicating', () => {
  L.record(BOT, [{ o: 'm', j: JID, e: msg(5, { text: 'edited', edited: true }) }, { o: 'm', j: JID, e: msg(6, { deleted: true, text: '' }) }]);
  L = load();
  assert.strictEqual(L.count(BOT), 1001);
  const m = L.messages(BOT, JID, { limit: 200, before: 1700000010 }).messages;
  assert.strictEqual(m.find((x) => x.id === 'M5').text, 'edited');
  assert.strictEqual(m.find((x) => x.id === 'M6').deleted, true);
});
ok('a boot-time seed never overwrites a newer stored version', () => {
  L.record(BOT, [{ o: 'm', j: JID, e: msg(5, { text: 'STALE' }) }, { o: 'm', j: JID, e: msg(2000) }], { seed: true });
  const m = L.messages(BOT, JID, { limit: 200, before: 1700000010 }).messages;
  assert.strictEqual(m.find((x) => x.id === 'M5').text, 'edited');
  assert.strictEqual(L.count(BOT), 1002); // the genuinely new one was added
});
ok('a torn last line (hard kill mid-write) does not lose the rest', () => {
  const f = path.join(L.ROOT, BOT, 'c_' + GRP.replace(/[^A-Za-z0-9@._-]/g, '_') + '.ndjson');
  fs.appendFileSync(f, '{"o":"m","j":"x","e":{"id":"BR');
  L = load();
  assert.strictEqual(L.messages(BOT, GRP, { limit: 10 }).messages.length, 1);
});
ok('rejects malformed jids (no path traversal)', () => {
  L.record(BOT, [{ o: 'm', j: '../../etc/passwd', e: msg(1) }]);
  assert.ok(!fs.existsSync(path.join(tmp, 'etc')));
  assert.strictEqual(L.count(BOT), 1002);
});
ok('searches the whole history', () => {
  const r = L.search(BOT, 'hello 777');
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].entry.id, 'M777');
});
ok('snapshot for a freshly started bot has recent messages and names', () => {
  const snap = JSON.parse(L.snapshotJson(BOT));
  assert.strictEqual(snap.msgs[JID].length, 150);
  assert.ok(snap.chats.find((c) => c.jid === GRP));
});
ok('export: csv is escaped, txt is readable, json has everything', () => {
  const csv = L.exportData(BOT, { format: 'csv', botName: 'My Shop' });
  assert.ok(/\.csv$/.test(csv.filename) && csv.body.includes('"group hi, ""quoted"", comma"'));
  const txt = L.exportData(BOT, { jid: GRP, format: 'txt' });
  assert.ok(txt.body.includes('Chat with Team') && txt.body.includes('group hi'));
  const js = JSON.parse(L.exportData(BOT, { format: 'json' }).body);
  assert.strictEqual(js.chats.reduce((n, c) => n + c.messages.length, 0), 1002);
});
ok('export: zip holds per-chat files, csv and json', () => {
  const z = L.exportData(BOT, { format: 'zip', botName: 'My Shop' });
  const AdmZip = require('adm-zip');
  const names = new AdmZip(z.body).getEntries().map((e) => e.entryName).sort();
  assert.ok(names.includes('README.txt') && names.includes('messages.csv') && names.includes('data.json'));
  assert.ok(names.includes('chats/Tendai.txt') && names.includes('chats/Team.txt'));
});
ok('export of a bot with no data is null, deleting a bot purges it', () => {
  assert.strictEqual(L.exportData('nobody', { format: 'zip' }), null);
  L.purge(BOT);
  assert.strictEqual(L.count(BOT), 0);
  assert.strictEqual(L.hasData(BOT), false);
});

// wiring
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
ok('bot web bridge streams to the ledger and the shim copy is identical', () => {
  const a = read('lib/bot-shims/webBridge.js');
  assert.ok(a.includes("type: 'wa-ledger'") && a.includes('ledgerMsg(jid, entry, c)'));
  assert.strictEqual(a, read('bots/ladybug/utils/webBridge.js'));
});
ok('parent records, restores on start, flushes on shutdown, purges on delete', () => {
  assert.ok(/wa-ledger[\s\S]*chat-ledger'\)\.record/.test(read('lib/bots.js')));
  assert.ok(read('lib/bots.js').includes('ledger.restore(bot.id)'));
  assert.ok(read('app.js').includes("chat-ledger').flushAll()") && read('app.js').includes("chat-ledger').purge(bot.id)"));
});
ok('console serves ledger history and export routes are owner-guarded', () => {
  const app = read('app.js');
  assert.ok(/web\/export'[^\n]*'owner'/.test(app) && app.includes('web/history-status'));
  assert.ok(read('lib/webconsole.js').includes('mergeLedgerHistory'));
});


// ---- cloud: simulate a Render redeploy (disk wiped, MongoDB survives) ----
console.log('Cloud restore');
(async () => {
  const cloud = new Map();
  let up = true;
  const fake = {
    status: () => ({ enabled: true, ready: true }),
    pushLedger: async (docs) => { if (!up) return false; for (const d of docs) cloud.set(d._id, d); return true; },
    countLedger: async (b) => [...cloud.values()].filter((d) => d.b === b && d.k === 'm').length,
    eachLedger: async (b, fn) => { for (const d of [...cloud.values()]) if (d.b === b) fn(d); },
    deleteLedger: () => {},
  };
  const loadCloud = () => {
    for (const k of Object.keys(require.cache)) if (/lib[\\/]chat-ledger\.js$/.test(k)) delete require.cache[k];
    const ms = require.resolve('../lib/mongo-sync');
    require.cache[ms] = { id: ms, filename: ms, loaded: true, exports: fake };
    return require('../lib/chat-ledger');
  };
  let C = loadCloud();
  const ops = [];
  for (let i = 1; i <= 50; i++) ops.push({ o: 'm', j: JID, e: msg(i) });
  ops.push({ o: 'c', j: JID, c: { name: 'Tendai', lastTs: 1700000050, lastText: 'hello 50' } });
  ops.push({ o: 'n', j: JID, name: 'Tendai M', saved: true });
  up = false;
  C.record('b2', ops);
  try {
    await C.flush();
    assert.strictEqual(cloud.size, 0); // cloud down: nothing lost, still queued
    assert.ok(C.status('b2').pendingCloud > 0);
    up = true;
    await C.flush();
    assert.strictEqual(C.status('b2').pendingCloud, 0);
    pass++; console.log('  ✓ cloud outage: messages stay queued and are pushed when it comes back');
  } catch (e) { fail++; console.log('  ✗ outage retry\n    ' + e.message); }
  try {
    C.purge('b2'); // wipes disk (and calls the fake deleteLedger, which keeps the cloud)
    C = loadCloud();
    assert.strictEqual(C.count('b2'), 0);
    const r = await C.restore('b2');
    assert.strictEqual(r.restored, 50);
    assert.strictEqual(C.count('b2'), 50);
    assert.strictEqual(C.chats('b2')[0].name, 'Tendai M');
    assert.strictEqual(C.messages('b2', JID, { limit: 5 }).messages.length, 5);
    pass++; console.log('  ✓ wiped disk is rebuilt from the cloud copy (messages, chat list, saved names)');
  } catch (e) { fail++; console.log('  ✗ restore\n    ' + e.message); }
  try {
    C.record('b3', [{ o: 'm', j: JID, e: msg(1) }]); // local-only data (cloud was down earlier)
    for (const k of [...cloud.keys()]) if (k.startsWith('b3|')) cloud.delete(k);
    const r = await C.restore('b3');
    assert.strictEqual(r.pushed > 0, true);
    assert.ok([...cloud.keys()].some((k) => k.startsWith('b3|' + JID)));
    pass++; console.log('  ✓ local-only history is pushed up to the cloud on start');
  } catch (e) { fail++; console.log('  ✗ push-up\n    ' + e.message); }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${pass} passed${fail ? ', ' + fail + ' FAILED' : ''}`);
  process.exit(fail ? 1 : 0);
})();
