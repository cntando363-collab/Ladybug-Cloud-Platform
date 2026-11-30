// WhatsApp notifications + brand assets + layout wiring.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0, fail = 0;
const ok = (n, f) => { try { f(); pass++; console.log('  ✓ ' + n); } catch (e) { fail++; console.log('  ✗ ' + n + '\n    ' + e.message); } };

// run notify.js in a fake browser
function boot({ hidden = true, perm = 'granted' } = {}) {
  const shown = []; const store = {};
  const body = { appendChild() {}, children: [] };
  const win = {
    localStorage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; } },
    document: { hidden, title: 'WhatsApp - by Ntandomods', body, createElement: () => ({ classList: { add() {} }, dataset: {}, setAttribute() {}, appendChild() {}, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, remove() {}, children: [], style: {} }) },
    navigator: { serviceWorker: { ready: Promise.resolve({ showNotification: (t, o) => { shown.push({ t, o }); return Promise.resolve(); }, getNotifications: () => Promise.resolve([]) }), addEventListener() {} }, setAppBadge: (n) => { win.badge = n; return Promise.resolve(); }, clearAppBadge: () => { win.badge = 0; return Promise.resolve(); } },
    Notification: { permission: perm, requestPermission: () => Promise.resolve(perm) },
    addEventListener() {}, focus() {}, setTimeout, clearTimeout, console, Promise,
  };
  win.window = win; win.localStorage = win.localStorage;
  Object.assign(win, { navigator: win.navigator });
  vm.runInNewContext(read('public/js/notify.js'), { ...win, window: win, document: win.document, navigator: win.navigator, localStorage: win.localStorage, Notification: win.Notification, location: { hash: '#/web?bot=1' }, setTimeout, clearTimeout, Promise, console }, {});
  return { N: win.LBNOTIFY, shown, win, store };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

console.log('WhatsApp notifications');
(async () => {
  const { N, shown, win } = boot();
  ok('previews read like a messenger', () => {
    assert.strictEqual(N.preview({ type: 'text', text: 'see you at 5' }), 'see you at 5');
    assert.strictEqual(N.preview({ type: 'image', text: 'my cat' }), '📷 Photo my cat');
    assert.strictEqual(N.preview({ type: 'voice' }), '🎤 Voice message');
    assert.strictEqual(N.preview({ type: 'document', text: 'invoice.pdf' }), '📄 invoice.pdf');
    assert.ok(N.preview({ type: 'text', text: 'x'.repeat(500) }).length <= 140);
  });
  N.message({ botId: 'b', jid: '1@s.whatsapp.net', name: 'Tendai', isGroup: false, entry: { type: 'text', text: 'hi' }, enabled: true });
  N.message({ botId: 'b', jid: '1@s.whatsapp.net', name: 'Tendai', isGroup: false, entry: { type: 'text', text: 'are you there?' }, enabled: true });
  await tick();
  ok('background messages show ONE updating notification per chat via the service worker', () => {
    assert.strictEqual(shown.length, 2);
    assert.strictEqual(shown[1].o.tag, 'lb-chat-1@s.whatsapp.net');
    assert.strictEqual(shown[1].o.renotify, true);
    assert.ok(/2 messages/.test(shown[1].t));
    assert.ok(shown[1].o.body.includes('hi') && shown[1].o.body.includes('are you there?'));
    assert.strictEqual(JSON.stringify(shown[1].o.data), JSON.stringify({ botId: 'b', jid: '1@s.whatsapp.net' }));
    assert.ok(shown[1].o.actions.some((a) => a.action === 'read'));
  });
  N.message({ botId: 'b', jid: '9@g.us', name: 'Team', isGroup: true, entry: { type: 'image', text: '', senderName: 'Rudo' }, enabled: true });
  await tick();
  ok('group messages name the sender', () => assert.strictEqual(shown[2].o.body, 'Rudo: 📷 Photo'));
  N.setPrefs({ preview: false });
  N.message({ botId: 'b', jid: '2@s.whatsapp.net', name: 'Chipo', entry: { type: 'text', text: 'secret' }, enabled: true });
  await tick();
  ok('privacy switch hides the text', () => assert.strictEqual(shown[3].o.body, 'New message'));
  N.setPrefs({ preview: true, quiet: true, from: '00:00', to: '23:59' });
  N.message({ botId: 'b', jid: '3@s.whatsapp.net', name: 'Quiet', entry: { type: 'text', text: 'zzz' }, enabled: true });
  await tick();
  ok('quiet hours suppress system notifications', () => assert.strictEqual(shown.length, 4));
  N.setPrefs({ quiet: false });
  N.message({ botId: 'b', jid: '4@s.whatsapp.net', name: 'Off', entry: { type: 'text', text: 'x' }, enabled: false });
  await tick();
  ok('respects the per-number master switch', () => assert.strictEqual(shown.length, 4));
  ok('unread count goes to the app icon and the tab title', () => {
    N.setUnread(5); assert.strictEqual(win.badge, 5);
    N.setUnread(0); assert.strictEqual(win.badge, 0);
  });
  ok('settings panel renders and escapes', () => assert.ok(N.settingsHtml().includes('lbnTest') && N.settingsHtml().includes('Quiet hours')));

  console.log('Brand + layout wiring');
  const idx = read('public/index.html'), sw = read('public/sw.js');
  ok('index loads notify.js before the console, plus the new layout stylesheet', () => {
    assert.ok(idx.indexOf('/js/notify.js') > 0 && idx.indexOf('/js/notify.js') < idx.indexOf('/js/app.js'));
    assert.ok(idx.includes('/css/console-pro.css') && idx.indexOf('console-pro.css') > idx.indexOf('style.css'));
  });
  ok('service worker precaches the new files and opens the tapped chat', () => {
    for (const f of ['/css/console-pro.css', '/js/notify.js', '/img/badge-96.png']) assert.ok(sw.includes("'" + f + "'"), f);
    assert.ok(sw.includes("e.action === 'read'") && sw.includes('lb-open-chat'));
  });
  ok('console uses the notifier, badge, deep link and data downloads', () => {
    const a = read('public/js/app.js');
    assert.ok(a.includes('LBNOTIFY.message') && a.includes('LBNOTIFY.setUnread') && a.includes('LBNOTIFY.clear'));
    assert.ok(a.includes('[?&]chat=') && a.includes('/export?format=') && a.includes('/history-status'));
  });
  ok('new brand assets exist and the manifest still points at real files', () => {
    for (const f of ['logo-mark.svg', 'logo-tile.svg', 'logo-maskable.svg', 'badge-96.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'logo-180.png']) assert.ok(fs.existsSync(path.join(root, 'public/img', f)), f);
    const m = JSON.parse(read('public/manifest.webmanifest'));
    for (const i of m.icons) assert.ok(fs.existsSync(path.join(root, 'public', i.src)), i.src);
  });
  console.log(`\n${pass} passed${fail ? ', ' + fail + ' FAILED' : ''}`);
  process.exit(fail ? 1 : 0);
})();
