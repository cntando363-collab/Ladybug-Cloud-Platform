/* Ladybug message notifications (WhatsApp console, installed app and browser).
 *
 * Replaces the old one-line `new Notification()` call, which silently did nothing in the installed
 * (Android/PWA) app because that only allows notifications through the service worker.
 *
 *   - works in the installed app (service worker) and in a normal tab (falls back to Notification)
 *   - one notification per chat that updates in place ("3 messages"), never a pile of duplicates
 *   - readable previews: "📷 Photo", "🎤 Voice message", "Tendai: see you at 5" in groups
 *   - privacy switch to hide the text, quiet hours, sound, in-app toast, app icon badge + tab title count
 *   - tapping opens that exact chat; "Mark as read" works straight from the notification
 *
 * Public API (window.LBNOTIFY): message(info), setUnread(n), clear(jid), onOpen(fn), prefs(), setPrefs(p),
 * ensurePermission(), test(), settingsHtml(), bindSettings(root, toast).
 */
(function () {
  'use strict';
  var KEY = 'lb_notify_v2';
  var DEFAULTS = { preview: true, toast: true, quiet: false, from: '22:00', to: '07:00', badge: true };
  var lines = {};   // jid -> last few preview lines since the chat was last opened
  var counts = {};  // jid -> number of unread notifications for that chat
  var openFn = null;
  var baseTitle = null;
  var stack = null;

  function load() {
    try { return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch (e) { return Object.assign({}, DEFAULTS); }
  }
  function save(p) { try { localStorage.setItem(KEY, JSON.stringify(p)); } catch (e) { /* storage blocked */ } }
  function prefs() { return load(); }
  function setPrefs(patch) { var p = Object.assign(load(), patch || {}); save(p); return p; }

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

  /* ---- text ---- */
  function preview(entry) {
    var t = entry && entry.type, txt = String((entry && entry.text) || '').replace(/\s+/g, ' ').trim();
    var cap = txt ? ' ' + txt : '';
    var map = { image: '📷 Photo', video: '🎥 Video', voice: '🎤 Voice message', audio: '🎵 Audio', document: '📄 ' + (txt || 'Document'), sticker: 'Sticker', contact: '👤 Contact', location: '📍 Location', poll: '📊 Poll' };
    if (!t || t === 'text') return txt.slice(0, 140) || 'New message';
    if (t === 'document') return map.document.slice(0, 140);
    if (t === 'poll') return '📊 Poll' + (txt ? ': ' + txt : '');
    return ((map[t] || '[' + t + ']') + (t === 'image' || t === 'video' ? cap : '')).slice(0, 140);
  }

  function inQuietHours(p) {
    if (!p.quiet) return false;
    function mins(s) { var m = /^(\d{1,2}):(\d{2})$/.exec(s || ''); return m ? (+m[1]) * 60 + (+m[2]) : 0; }
    var d = new Date(), now = d.getHours() * 60 + d.getMinutes(), a = mins(p.from), b = mins(p.to);
    return a === b ? false : a < b ? (now >= a && now < b) : (now >= a || now < b);
  }

  /* ---- permission ---- */
  function iosPlugin() { var c = window.Capacitor; return c && c.Plugins && c.Plugins.LocalNotifications && /LadybugIOS/.test(navigator.userAgent || '') ? c.Plugins.LocalNotifications : null; }
  function supported() { return 'Notification' in window || !!iosPlugin(); }
  function permission() { return 'Notification' in window ? Notification.permission : (iosPlugin() ? 'granted' : 'unsupported'); }
  function ensurePermission() {
    var ios = iosPlugin();
    if (ios) return ios.requestPermissions().then(function (r) { return r.display === 'granted' ? 'granted' : 'denied'; }, function () { return 'denied'; });
    if (!supported()) return Promise.resolve('unsupported');
    if (Notification.permission !== 'default') return Promise.resolve(Notification.permission);
    try {
      var r = Notification.requestPermission();
      return r && r.then ? r : Promise.resolve(Notification.permission);
    } catch (e) { return Promise.resolve(Notification.permission); }
  }

  /* ---- unread badge ---- */
  function setUnread(n) {
    n = Math.max(0, n | 0);
    var p = load();
    if (baseTitle === null) baseTitle = document.title.replace(/^\(\d+\+?\)\s*/, '');
    document.title = (n && p.badge ? '(' + (n > 99 ? '99+' : n) + ') ' : '') + baseTitle;
    try {
      if (p.badge && n && navigator.setAppBadge) navigator.setAppBadge(n).catch(function () {});
      else if (navigator.clearAppBadge) navigator.clearAppBadge().catch(function () {});
    } catch (e) { /* badge API missing */ }
  }
  window.addEventListener('hashchange', function () { if (!/^#\/web/.test(location.hash)) { baseTitle = null; try { if (navigator.clearAppBadge) navigator.clearAppBadge(); } catch (e) { /* ignore */ } } });

  /* ---- in-app toast ---- */
  function toast(info, text, n) {
    if (!stack) { stack = document.createElement('div'); stack.className = 'lbn-stack'; stack.setAttribute('aria-live', 'polite'); document.body.appendChild(stack); }
    var old = stack.querySelector('[data-jid="' + (window.CSS && CSS.escape ? CSS.escape(info.jid) : info.jid) + '"]');
    if (old) old.remove();
    var card = document.createElement('div');
    card.className = 'lbn-card'; card.dataset.jid = info.jid; card.setAttribute('role', 'status');
    var initial = esc(String(info.name || '?').replace(/^\+/, '').charAt(0).toUpperCase() || '?');
    card.innerHTML = '<div class="lbn-av">' + (info.avatar ? '<img src="' + esc(info.avatar) + '" alt="" referrerpolicy="no-referrer">' : initial) + '</div>' +
      '<div class="lbn-body"><b>' + esc(info.name || 'New message') + '</b><span>' + esc(text) + '</span></div>' +
      (n > 1 ? '<i class="lbn-n">' + n + '</i>' : '') + '<button type="button" class="lbn-x" aria-label="Dismiss">×</button>';
    function close() { card.classList.add('out'); setTimeout(function () { card.remove(); }, 200); }
    card.addEventListener('click', function (e) { if (e.target.closest('.lbn-x')) return close(); close(); open(info.jid); });
    stack.appendChild(card);
    while (stack.children.length > 3) stack.firstChild.remove();
    setTimeout(close, 6500);
  }

  function open(jid) { try { window.focus(); } catch (e) { /* ignore */ } if (openFn) openFn(jid); }

  /* ---- system notification ---- */
  function show(title, opts) {
    return new Promise(function (resolve) {
      var ios = iosPlugin();
      if (ios) {
        ios.schedule({ notifications: [{ id: Math.floor(Math.random() * 2147483000), title: title, body: opts.body || '', extra: opts.data || {} }] }).then(resolve, resolve);
        return;
      }
      function fallback() {
        try { var n = new Notification(title, opts); n.onclick = function () { open(opts.data && opts.data.jid); n.close(); }; } catch (e) { /* not allowed here */ }
        resolve();
      }
      // the desktop and iOS shells use plain Notifications (their webviews have no push service worker)
      var native = /LadybugDesktop|LadybugIOS/.test(navigator.userAgent || '');
      if (!native && navigator.serviceWorker && navigator.serviceWorker.ready) {
        navigator.serviceWorker.ready.then(function (reg) { return reg.showNotification(title, opts); }).then(resolve, fallback);
      } else fallback();
    });
  }

  /**
   * info: { botId, jid, name, avatar, isGroup, entry:{type,text,senderName,sender}, enabled (system notifications on), sound (fn) }
   */
  function message(info) {
    if (!info || !info.jid || !info.entry) return;
    var p = load();
    var quiet = inQuietHours(p);
    var e = info.entry;
    var who = info.isGroup ? (e.senderName || (e.sender ? '+' + String(e.sender).split('@')[0] : '')) : '';
    var line = preview(e);
    if (who) line = who + ': ' + line;
    var shown = p.preview ? line : 'New message';

    counts[info.jid] = (counts[info.jid] || 0) + 1;
    (lines[info.jid] = lines[info.jid] || []).push(shown);
    if (lines[info.jid].length > 4) lines[info.jid].shift();
    var n = counts[info.jid];

    if (info.sound && !quiet) { try { info.sound(); } catch (err) { /* audio blocked */ } }

    var visible = !document.hidden;
    if (visible) {
      if (p.toast && !quiet) toast(info, shown, n);
      return;
    }
    if (!info.enabled || !supported() || permission() !== 'granted' || quiet) return;
    var title = (info.name || 'New message') + (n > 1 ? ' (' + n + ' messages)' : '');
    var body = n > 1 ? lines[info.jid].join('\n') : shown;
    show(title, {
      body: body,
      icon: info.avatar || '/img/icon-192.png',
      badge: '/img/badge-96.png',
      tag: 'lb-chat-' + info.jid,
      renotify: true,
      timestamp: Date.now(),
      data: { botId: info.botId, jid: info.jid },
      actions: [{ action: 'open', title: 'Open' }, { action: 'read', title: 'Mark as read' }],
    });
  }

  function clear(jid) {
    delete counts[jid]; delete lines[jid];
    if (stack) { var el = stack.querySelector('.lbn-card'); [].forEach.call(stack.querySelectorAll('.lbn-card'), function (c) { if (c.dataset.jid === jid) c.remove(); }); void el; }
    try {
      if (navigator.serviceWorker && navigator.serviceWorker.ready) {
        navigator.serviceWorker.ready.then(function (reg) { return reg.getNotifications({ tag: 'lb-chat-' + jid }); })
          .then(function (list) { list.forEach(function (x) { x.close(); }); }).catch(function () {});
      }
    } catch (e) { /* optional */ }
  }

  function onOpen(fn) { openFn = fn; }
  // iOS: tapping a local notification opens its chat
  (function () { var ios = iosPlugin(); if (ios && ios.addListener) ios.addListener('localNotificationActionPerformed', function (a) { var x = a && a.notification && a.notification.extra; if (x && x.jid) open(x.jid); }); })();

  // The service worker tells an already-open page which chat to show after a tap.
  if (navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', function (ev) {
      var d = ev.data;
      if (d && d.type === 'lb-open-chat' && d.jid) open(d.jid);
    });
  }

  function test() {
    return ensurePermission().then(function (perm) {
      if (perm !== 'granted') return perm;
      return show('Ladybug notifications are on', {
        body: 'You will see new WhatsApp messages here, even when the app is in the background.',
        icon: '/img/icon-192.png', badge: '/img/badge-96.png', tag: 'lb-test', data: {},
      }).then(function () { return 'granted'; });
    });
  }

  /* ---- settings UI (inserted in the console profile panel) ---- */
  function settingsHtml() {
    var p = load();
    var perm = supported() ? permission() : 'unsupported';
    var note = perm === 'denied' ? '<small class="wa-note">Notifications are blocked in your system or browser settings. Allow them for this site, then turn the switch on.</small>' : perm === 'unsupported' ? '<small class="wa-note">This browser cannot show system notifications. In-app alerts still work.</small>' : '';
    return '<div class="wa-set-sub" id="lbnSet">' +
      '<label class="wa-set-row"><span>Show message text</span><input type="checkbox" id="lbnPrev"' + (p.preview ? ' checked' : '') + ' /></label>' +
      '<label class="wa-set-row"><span>Pop-up alerts inside the app</span><input type="checkbox" id="lbnToast"' + (p.toast ? ' checked' : '') + ' /></label>' +
      '<label class="wa-set-row"><span>Unread count on app icon and tab</span><input type="checkbox" id="lbnBadge"' + (p.badge ? ' checked' : '') + ' /></label>' +
      '<label class="wa-set-row"><span>Quiet hours</span><input type="checkbox" id="lbnQuiet"' + (p.quiet ? ' checked' : '') + ' /></label>' +
      '<label class="wa-set-row" id="lbnQrow"' + (p.quiet ? '' : ' hidden') + '><span>From / to</span><span><input type="time" id="lbnFrom" value="' + esc(p.from) + '" /> <input type="time" id="lbnTo" value="' + esc(p.to) + '" /></span></label>' +
      '<button type="button" class="wa-notif-test" id="lbnTest">Send a test notification</button>' + note + '</div>';
  }
  function bindSettings(root, say) {
    function $(id) { return root.querySelector(id); }
    var map = { '#lbnPrev': 'preview', '#lbnToast': 'toast', '#lbnBadge': 'badge', '#lbnQuiet': 'quiet' };
    Object.keys(map).forEach(function (sel) {
      var el = $(sel); if (!el) return;
      el.onchange = function () {
        var patch = {}; patch[map[sel]] = el.checked; setPrefs(patch);
        if (sel === '#lbnQuiet') { var r = $('#lbnQrow'); if (r) r.hidden = !el.checked; }
        if (sel === '#lbnBadge' && !el.checked) setUnread(0);
      };
    });
    if ($('#lbnFrom')) $('#lbnFrom').onchange = function (e) { setPrefs({ from: e.target.value || '22:00' }); };
    if ($('#lbnTo')) $('#lbnTo').onchange = function (e) { setPrefs({ to: e.target.value || '07:00' }); };
    if ($('#lbnTest')) $('#lbnTest').onclick = function () {
      test().then(function (r) {
        if (!say) return;
        if (r === 'granted') say('Test notification sent');
        else if (r === 'denied') say('Notifications are blocked in your settings', 'err');
        else say('Notifications are not available here', 'err');
      });
    };
  }

  window.LBNOTIFY = { message: message, preview: preview, setUnread: setUnread, clear: clear, onOpen: onOpen, prefs: prefs, setPrefs: setPrefs, ensurePermission: ensurePermission, supported: supported, test: test, settingsHtml: settingsHtml, bindSettings: bindSettings, inQuietHours: inQuietHours };
})();
