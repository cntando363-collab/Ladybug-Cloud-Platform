/* Ladybug Cloud - App Plus.
 *
 * Features that only exist in the installed app (window.LBAPP.on). The website never runs
 * any of this, so it stays exactly as it was and the app gets real reasons to be preferred:
 *
 *   Command Center   one screen for fleet health, "needs attention", bulk and per-bot
 *                    start / stop / restart, plan meters. Live dot on the app bar.
 *   Smart alerts     polls /api/app/overview, tells you when a bot crashes, goes offline or
 *                    comes back (system notification when allowed, in-app toast otherwise).
 *   App lock         PIN with lockout, optional fingerprint / face (WebAuthn), auto-lock
 *                    timer, and a privacy blur so the app switcher never shows your chats.
 *   App Lab          theme (dark / AMOLED black), accent colour, text size, haptics,
 *                    battery saver, gestures, diagnostics.
 *   Gestures         pull to refresh, swipe from the left edge to go back.
 *   Offline          banner, last known fleet data, actions disabled until you are back.
 *
 * Pure helpers (prefs, diff, PIN hashing, formatting) are exported for node tests, see
 * test/app-plus.test.js. The lock is a convenience gate on this device, not a replacement
 * for the account password: "Forgot PIN" signs you out.
 */
(function () {
  'use strict';

  var PREFS_KEY = 'lb_plus_prefs';
  var CACHE_KEY = 'lb_plus_overview';

  var DEFAULTS = {
    theme: 'dark',          // dark | amoled
    accent: 'blue',         // blue | mint | violet | amber | rose
    textScale: 100,         // 85..130 (percent)
    haptics: true,
    gestures: true,
    saver: false,           // battery saver: slower polling, no animations
    alerts: true,
    lock: false,
    lockAfter: 1,           // minutes in the background before the lock returns; 0 = immediately
    privacy: true,          // blur the screen while the app is in the background
    pinHash: '',
    pinSalt: '',
    credId: '',             // biometric credential id (base64url), empty = not enrolled
  };

  var THEMES = ['dark', 'amoled'];
  var ACCENTS = ['blue', 'mint', 'violet', 'amber', 'rose'];
  var LOCK_AFTER = [0, 1, 5, 15, 60];

  function clampNum(v, lo, hi, dflt) {
    var n = Number(v);
    if (!isFinite(n)) return dflt;
    return Math.max(lo, Math.min(hi, Math.round(n)));
  }

  /** Turn anything that came out of localStorage into a safe, complete prefs object. */
  function sanitizePrefs(raw) {
    var r = raw && typeof raw === 'object' ? raw : {};
    var out = {};
    out.theme = THEMES.indexOf(r.theme) >= 0 ? r.theme : DEFAULTS.theme;
    out.accent = ACCENTS.indexOf(r.accent) >= 0 ? r.accent : DEFAULTS.accent;
    out.textScale = clampNum(r.textScale, 85, 130, DEFAULTS.textScale);
    ['haptics', 'gestures', 'saver', 'alerts', 'lock', 'privacy'].forEach(function (k) {
      out[k] = typeof r[k] === 'boolean' ? r[k] : DEFAULTS[k];
    });
    out.lockAfter = LOCK_AFTER.indexOf(Number(r.lockAfter)) >= 0 ? Number(r.lockAfter) : DEFAULTS.lockAfter;
    out.pinHash = typeof r.pinHash === 'string' && /^[0-9a-f]{64}$/.test(r.pinHash) ? r.pinHash : '';
    out.pinSalt = typeof r.pinSalt === 'string' && /^[0-9a-f]{32}$/.test(r.pinSalt) ? r.pinSalt : '';
    out.credId = typeof r.credId === 'string' && /^[A-Za-z0-9_-]{8,512}$/.test(r.credId) ? r.credId : '';
    // A lock with no PIN would lock people out of their own app.
    if (!out.pinHash || !out.pinSalt) { out.lock = false; out.credId = ''; }
    return out;
  }

  /* ---------------- PIN hashing (PBKDF2, 120k rounds, random salt) ---------------- */
  function subtle() {
    if (typeof crypto !== 'undefined' && crypto.subtle) return crypto.subtle;
    try { return require('crypto').webcrypto.subtle; } catch (e) { return null; }
  }
  function randomHex(bytes) {
    var a = new Uint8Array(bytes);
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(a);
    else require('crypto').webcrypto.getRandomValues(a);
    return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }
  function hexToBytes(h) {
    var out = new Uint8Array(h.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
    return out;
  }
  function hashPin(pin, saltHex) {
    var s = subtle();
    if (!s) return Promise.reject(new Error('Secure storage is not available on this device.'));
    var enc = new TextEncoder().encode(String(pin));
    return s.importKey('raw', enc, 'PBKDF2', false, ['deriveBits']).then(function (key) {
      return s.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: hexToBytes(saltHex), iterations: 120000 }, key, 256);
    }).then(function (bits) {
      return Array.prototype.map.call(new Uint8Array(bits), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    });
  }
  function validPin(pin) { return /^\d{4,8}$/.test(String(pin)); }
  /** Constant-time-ish compare so the check does not leak where the hashes differ. */
  function sameHash(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    var d = 0;
    for (var i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return d === 0;
  }
  /** Seconds to wait after N wrong PINs in a row: free for 4, then 30s, 60s, 5m, 15m, 1h. */
  function lockoutSeconds(fails) {
    if (fails < 5) return 0;
    var ladder = [30, 60, 300, 900, 3600];
    return ladder[Math.min(ladder.length - 1, fails - 5)];
  }

  /* ---------------- fleet diff (mirror of lib/appsuite.js diffOverviews) ---------------- */
  function diffOverviews(prev, next) {
    if (!prev || !next) return [];
    var alerts = [];
    var before = {};
    (prev.bots || []).forEach(function (b) { before[b.id] = b; });
    (next.bots || []).forEach(function (b) {
      var was = before[b.id];
      if (!was) return;
      if (b.status === 'crashed' && was.status !== 'crashed') {
        alerts.push({ type: 'bot-crashed', botId: b.id, title: b.name + ' crashed', body: 'Open the app to restart it.' });
      } else if (was.running && !b.running && b.status === 'stopped') {
        alerts.push({ type: 'bot-down', botId: b.id, title: b.name + ' went offline', body: 'The bot is no longer running.' });
      } else if (!was.running && b.running) {
        alerts.push({ type: 'bot-up', botId: b.id, title: b.name + ' is back online', body: 'It is running again.' });
      }
    });
    var seen = {};
    (prev.attention || []).forEach(function (a) { seen[a.id] = true; });
    (next.attention || []).forEach(function (a) {
      if (a.severity !== 'high' || seen[a.id]) return;
      var dup = alerts.some(function (x) { return x.botId && x.botId === a.botId; });
      if (!dup) alerts.push({ type: 'new-attention', botId: a.botId, title: a.title, body: a.detail });
    });
    return alerts;
  }

  /* ---------------- formatting ---------------- */
  function fmtDuration(ms) {
    ms = Math.max(0, Number(ms) || 0);
    var m = Math.floor(ms / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return m + 'm';
    var h = Math.floor(m / 60);
    if (h < 48) return h + 'h ' + (m % 60) + 'm';
    var d = Math.floor(h / 24);
    return d + 'd ' + (h % 24) + 'h';
  }
  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }
  /** Colour band for a 0-100 health score (null = idle). */
  function healthTone(score) {
    if (score == null) return 'idle';
    if (score >= 85) return 'good';
    if (score >= 60) return 'ok';
    return 'bad';
  }
  /** Overall colour of the app-bar dot for a whole overview. */
  function fleetTone(ov) {
    if (!ov || !ov.totals) return 'idle';
    if (ov.totals.crashed > 0) return 'bad';
    if ((ov.attention || []).some(function (a) { return a.severity === 'high'; })) return 'bad';
    if ((ov.attention || []).length) return 'ok';
    if (ov.totals.running > 0) return 'good';
    return 'idle';
  }
  function median(list) {
    var a = list.slice().sort(function (x, y) { return x - y; });
    return a.length ? a[Math.floor(a.length / 2)] : 0;
  }

  var HELPERS = {
    DEFAULTS: DEFAULTS, THEMES: THEMES, ACCENTS: ACCENTS, LOCK_AFTER: LOCK_AFTER,
    sanitizePrefs: sanitizePrefs, hashPin: hashPin, randomHex: randomHex, validPin: validPin,
    sameHash: sameHash, lockoutSeconds: lockoutSeconds, diffOverviews: diffOverviews,
    fmtDuration: fmtDuration, fmtBytes: fmtBytes, healthTone: healthTone, fleetTone: fleetTone, median: median,
  };

  if (typeof module !== 'undefined' && module.exports) { module.exports = HELPERS; return; }
  if (typeof window === 'undefined' || !window.LBAPP || !window.LBAPP.on) {
    if (typeof window !== 'undefined') window.LBPLUS = { on: false };
    return;
  }

  /* ================================================================ browser only below */

  var doc = document;
  var root = doc.documentElement;
  var IN_APK = /LadybugCloudApp/.test(navigator.userAgent);

  function $(s, el) { return (el || doc).querySelector(s); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function say(msg, kind) { try { if (typeof window.toast === 'function') window.toast(msg, kind || 'ok'); } catch (e) { /* ignore */ } }

  /* ---------------- prefs ---------------- */
  var prefs = load();
  function load() {
    try { return sanitizePrefs(JSON.parse(localStorage.getItem(PREFS_KEY) || '{}')); } catch (e) { return sanitizePrefs({}); }
  }
  function save(patch) {
    prefs = sanitizePrefs(Object.assign({}, prefs, patch || {}));
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (e) { /* private mode */ }
    applyPrefs();
    return prefs;
  }
  function applyPrefs() {
    root.setAttribute('data-theme', prefs.theme);
    root.setAttribute('data-accent', prefs.accent);
    root.setAttribute('data-saver', prefs.saver ? '1' : '0');
    root.style.setProperty('--app-scale', String(prefs.textScale / 100));
  }
  function buzz(ms) {
    if (!prefs.haptics) return;
    try {
      if (window.LadybugApp && typeof window.LadybugApp.vibrate === 'function') window.LadybugApp.vibrate(ms || 12);
      else if (navigator.vibrate) navigator.vibrate(ms || 12);
    } catch (e) { /* unsupported */ }
  }
  applyPrefs();

  /* ---------------- http ---------------- */
  function http(method, url, body) {
    return fetch(url, {
      method: method,
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (!r.ok && r.status !== 207) { var e = new Error(d.error || 'Request failed (' + r.status + ')'); e.status = r.status; throw e; }
        return d;
      });
    });
  }

  /* ================================================================ fleet overview + alerts */
  var ov = null;            // latest overview
  var ovAt = 0;
  var stale = false;        // true when we are showing cached data
  var pollTimer = null;
  var busy = false;
  var listeners = [];

  try { var c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); if (c && c.bots) { ov = c; ovAt = c.generatedAt || 0; stale = true; } } catch (e) { /* ignore */ }

  function loggedIn() { return typeof state !== 'undefined' && state && state.user; }

  function fetchOverview() {
    if (busy || !loggedIn() || !navigator.onLine) return Promise.resolve(ov);
    busy = true;
    return http('GET', '/api/app/overview').then(function (next) {
      var alerts = ov && !stale ? diffOverviews(ov, next) : [];
      ov = next; ovAt = Date.now(); stale = false;
      try { localStorage.setItem(CACHE_KEY, JSON.stringify(next)); } catch (e) { /* quota */ }
      if (alerts.length && prefs.alerts) alerts.forEach(raiseAlert);
      paintDot();
      listeners.forEach(function (fn) { try { fn(ov); } catch (e) { /* ignore */ } });
      return ov;
    }).catch(function () { return ov; }).then(function (r) { busy = false; return r; });
  }

  function raiseAlert(a) {
    buzz(a.type === 'bot-up' ? 14 : 40);
    var shown = false;
    try {
      if ('Notification' in window && Notification.permission === 'granted' && doc.hidden) {
        var opts = { body: a.body, icon: '/img/icon-192.png', badge: '/img/icon-192.png', tag: 'lb-' + a.type + '-' + (a.botId || ''), data: { botId: a.botId } };
        if (navigator.serviceWorker && navigator.serviceWorker.ready) {
          navigator.serviceWorker.ready.then(function (reg) { reg.showNotification(a.title, opts); }).catch(function () {});
        } else { new Notification(a.title, opts); }
        shown = true;
      }
    } catch (e) { /* fall back to toast */ }
    if (!shown) say(a.title, a.type === 'bot-up' ? 'ok' : 'err');
  }

  function pollEvery() {
    if (prefs.saver) return doc.hidden ? 300000 : 90000;
    return doc.hidden ? 120000 : 30000;
  }
  function schedule() {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(function () { fetchOverview().then(schedule); }, pollEvery());
  }

  function paintDot() {
    var b = $('#appHubBtn');
    if (!b) return;
    var dot = $('i', b);
    var tone = fleetTone(ov);
    if (dot) dot.className = 'plus-dot tone-' + tone;
    b.setAttribute('title', ov ? ov.totals.running + ' of ' + ov.totals.total + ' bots online' : 'Command Center');
  }

  /* ================================================================ generic panel */
  var panels = {};
  function panel(id, title, sub) {
    if (panels[id]) return panels[id];
    var el = doc.createElement('div');
    el.className = 'appsheet plus-panel';
    el.id = id;
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-label', title);
    el.innerHTML =
      '<div class="appsheet-card"><div class="appsheet-head"><div><b>' + esc(title) + '</b><small>' + esc(sub || '') + '</small></div>' +
      '<button type="button" class="appsheet-x" aria-label="Close"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg></button></div><div class="appsheet-body plus-body"></div></div>';
    doc.body.appendChild(el);
    $('.appsheet-x', el).onclick = function () { closePanel(id); };
    el.addEventListener('click', function (e) { if (e.target === el) closePanel(id); });
    panels[id] = el;
    return el;
  }
  function openPanel(id) {
    var el = panels[id]; if (!el) return;
    if (window.LBAPP && window.LBAPP.close) window.LBAPP.close();
    el.classList.add('show'); doc.body.classList.add('appsheet-open'); buzz(8);
  }
  function closePanel(id) {
    var el = panels[id]; if (!el) return;
    el.classList.remove('show');
    if (!doc.querySelector('.appsheet.show')) doc.body.classList.remove('appsheet-open');
  }
  function bodyOf(id) { return panels[id] ? $('.plus-body', panels[id]) : null; }

  /* ================================================================ Command Center */
  var HUB = 'appHub';
  var pending = {};   // botId -> true while an action is running

  function statusChip(b) {
    var tone = b.status === 'running' ? 'good' : b.status === 'crashed' ? 'bad' : (b.status === 'starting' || b.status === 'stopping') ? 'ok' : 'idle';
    return '<span class="plus-chip tone-' + tone + '">' + esc(b.status) + '</span>';
  }

  function botRow(b) {
    var tone = healthTone(b.health);
    var off = !navigator.onLine || pending[b.id] || b.role === 'viewer';
    var d = off ? ' disabled' : '';
    var health = b.health == null ? '<span class="plus-muted">idle</span>'
      : '<span class="plus-bar tone-' + tone + '"><i style="width:' + b.health + '%"></i></span><b class="plus-score">' + b.health + '</b>';
    var meta = [];
    if (b.running) meta.push('up ' + fmtDuration(b.uptimeMs));
    if (b.restarts) meta.push(b.restarts + ' restart' + (b.restarts === 1 ? '' : 's'));
    if (b.running && b.memMB != null) meta.push(Math.round(b.memMB) + ' MB');
    if (b.running && b.cpu != null) meta.push(b.cpu + '% cpu');
    return '<div class="plus-bot" data-bot="' + esc(b.id) + '">' +
      '<div class="plus-bot-top"><b>' + esc(b.name) + '</b>' + statusChip(b) + '</div>' +
      '<div class="plus-bot-health">' + health + '</div>' +
      '<div class="plus-muted plus-meta">' + (meta.join(' \u00b7 ') || 'Not running') + '</div>' +
      '<div class="plus-actions">' +
        (b.running || b.status === 'starting'
          ? '<button type="button" data-do="stop"' + d + '>\u25a0 Stop</button><button type="button" data-do="restart"' + d + '>\u21bb Restart</button>'
          : '<button type="button" class="primary" data-do="start"' + d + '>\u25b6 Start</button>') +
        '<button type="button" data-do="open">\ud83d\udcac Console</button>' +
      '</div></div>';
  }

  function attentionRow(a) {
    var label = { restart: 'Restart', pay: 'Open Pay', logs: 'View bots', open: 'Open', plans: 'See plans' }[a.action] || 'Open';
    return '<div class="plus-att sev-' + esc(a.severity) + '"><div><b>' + esc(a.title) + '</b><small>' + esc(a.detail) + '</small></div>' +
      '<button type="button" data-att="' + esc(a.action) + '" data-bot="' + esc(a.botId || '') + '">' + label + '</button></div>';
  }

  function meterRow(label, m) {
    if (!m) return '';
    var tone = m.over ? 'bad' : m.warn ? 'ok' : 'good';
    var cap = m.cap ? m.cap.toLocaleString() : 'unlimited';
    return '<div class="plus-meter"><div><span>' + esc(label) + '</span><span class="plus-muted">' + m.used.toLocaleString() + ' / ' + cap + '</span></div>' +
      '<span class="plus-bar tone-' + tone + '"><i style="width:' + (m.cap ? m.pct : 4) + '%"></i></span></div>';
  }

  function renderHub() {
    var body = bodyOf(HUB);
    if (!body) return;
    if (!ov) {
      body.innerHTML = '<p class="plus-muted" style="padding:18px">' + (navigator.onLine ? 'Loading your bots\u2026' : 'You are offline and nothing is cached yet.') + '</p>';
      return;
    }
    var t = ov.totals;
    var ring = t.health == null ? 0 : t.health;
    var when = ovAt ? fmtDuration(Date.now() - ovAt) : '';
    var html =
      (stale || !navigator.onLine ? '<div class="plus-offline">Showing the last data we saw' + (when ? ' (' + (when === 'just now' ? 'moments' : when) + ' ago)' : '') + '. Controls come back when you are online.</div>' : '') +
      '<div class="plus-hero"><div class="plus-ring tone-' + healthTone(t.health) + '" style="--p:' + ring + '"><b>' + (t.health == null ? '\u2013' : t.health) + '</b><small>health</small></div>' +
      '<div class="plus-hero-text"><b>' + t.running + ' of ' + t.total + ' bot' + (t.total === 1 ? '' : 's') + ' online</b>' +
      '<small>' + (t.crashed ? t.crashed + ' crashed \u00b7 ' : '') + (t.stopped ? t.stopped + ' stopped \u00b7 ' : '') + esc(ov.plan ? ov.plan.name + ' plan' : '') +
      (ov.coins != null ? ' \u00b7 ' + ov.coins + ' coins' : '') + '</small></div></div>';
    if (t.total > 1) {
      var off = !navigator.onLine ? ' disabled' : '';
      html += '<div class="plus-bulk"><button type="button" data-bulk="start"' + off + '>Start all</button><button type="button" data-bulk="restart"' + off + '>Restart all</button><button type="button" data-bulk="stop" class="danger"' + off + '>Stop all</button></div>';
    }
    html += '<h3 class="plus-h">Needs attention' + (ov.attention.length ? ' (' + ov.attention.length + ')' : '') + '</h3>' +
      (ov.attention.length ? ov.attention.map(attentionRow).join('') : '<div class="plus-allgood">\u2705 Everything looks healthy.</div>');
    html += '<h3 class="plus-h">Your bots</h3>' + (ov.bots.length ? ov.bots.map(botRow).join('') : '<p class="plus-muted">No bots yet. Create one from Home.</p>');
    if (ov.meters) {
      html += '<h3 class="plus-h">This month</h3>' + meterRow('Messages', ov.meters.messages) + meterRow('AI replies', ov.meters.ai);
    }
    html += '<div class="plus-foot"><button type="button" data-refresh>\u21bb Refresh now</button><button type="button" data-lab>\u2699\ufe0f App Lab</button></div>';
    body.innerHTML = html;
  }

  function runBot(id, what) {
    if (pending[id]) return;
    if (what === 'open') { closePanel(HUB); location.hash = '#/web?bot=' + encodeURIComponent(id); return; }
    if (what === 'stop' && !confirm('Stop this bot?')) return;
    pending[id] = true; buzz(14); renderHub();
    http('POST', '/api/bots/' + encodeURIComponent(id) + '/' + what).then(function () {
      say(what === 'start' ? 'Starting bot\u2026' : what === 'stop' ? 'Bot stopped' : 'Restarting bot\u2026');
    }).catch(function (e) { say(e.message, 'err'); buzz(60); }).then(function () {
      delete pending[id];
      return new Promise(function (r) { setTimeout(r, 1200); });
    }).then(fetchOverview).then(renderHub);
  }

  function runBulk(action) {
    if (!ov || !ov.bots.length) return;
    var ids = ov.bots.filter(function (b) { return b.role === 'owner'; }).map(function (b) { return b.id; }).slice(0, 25);
    if (!ids.length) return;
    var q = action === 'stop' ? 'Stop all ' + ids.length + ' bots?' : action === 'restart' ? 'Restart all ' + ids.length + ' bots?' : 'Start all ' + ids.length + ' bots?';
    if (!confirm(q)) return;
    buzz(20);
    http('POST', '/api/bots/bulk', { action: action, ids: ids }).then(function (r) {
      say(r.succeeded + ' of ' + (r.succeeded + r.failed) + ' done', r.failed ? 'err' : 'ok');
    }).catch(function (e) { say(e.message, 'err'); }).then(function () {
      return new Promise(function (r) { setTimeout(r, 1500); });
    }).then(fetchOverview).then(renderHub);
  }

  function hubClick(e) {
    var t = e.target.closest('button'); if (!t) return;
    var row = t.closest('[data-bot]');
    if (t.hasAttribute('data-do') && row) return runBot(row.getAttribute('data-bot'), t.getAttribute('data-do'));
    if (t.hasAttribute('data-bulk')) return runBulk(t.getAttribute('data-bulk'));
    if (t.hasAttribute('data-refresh')) { buzz(10); return fetchOverview().then(renderHub); }
    if (t.hasAttribute('data-lab')) { closePanel(HUB); return openLab(); }
    if (t.hasAttribute('data-att')) {
      var act = t.getAttribute('data-att'), id = t.getAttribute('data-bot');
      if (act === 'restart' && id) return runBot(id, 'restart');
      closePanel(HUB);
      if (act === 'pay') location.hash = '#/pay';
      else if (act === 'plans') location.hash = '#/plans';
      else if (act === 'open' && id) location.hash = '#/web?bot=' + encodeURIComponent(id);
      else location.hash = '#/dashboard';
    }
  }

  function openHub() {
    panel(HUB, 'Command Center', 'Live health of every bot, with one-tap controls.');
    if (!panels[HUB]._wired) { panels[HUB]._wired = true; panels[HUB].addEventListener('click', hubClick); listeners.push(function () { if (panels[HUB].classList.contains('show')) renderHub(); }); }
    renderHub(); openPanel(HUB);
    fetchOverview().then(renderHub);
  }

  /* ================================================================ App lock */
  var lockEl = null;
  var entry = '';
  var hiddenAt = 0;
  var FAIL_KEY = 'lb_plus_fails';
  function fails() { try { return JSON.parse(localStorage.getItem(FAIL_KEY) || '{"n":0,"until":0}'); } catch (e) { return { n: 0, until: 0 }; } }
  function setFails(f) { try { localStorage.setItem(FAIL_KEY, JSON.stringify(f)); } catch (e) { /* ignore */ } }
  function isLocked() { return !!lockEl && lockEl.classList.contains('show'); }

  function b64u(buf) {
    var s = ''; new Uint8Array(buf).forEach(function (b) { s += String.fromCharCode(b); });
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function unb64u(s) {
    s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
    var bin = atob(s), out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function biometricAvailable() {
    try {
      if (!window.PublicKeyCredential || !PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable) return Promise.resolve(false);
      return PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().catch(function () { return false; });
    } catch (e) { return Promise.resolve(false); }
  }
  function enrollBiometric() {
    var user = (typeof state !== 'undefined' && state.user) || {};
    return navigator.credentials.create({ publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { name: 'Ladybug Cloud' },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: String(user.username || 'ladybug'), displayName: String(user.username || 'Ladybug user') },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required' },
      timeout: 60000,
    } }).then(function (cred) { return b64u(cred.rawId); });
  }
  function unlockBiometric() {
    if (!prefs.credId) return Promise.resolve(false);
    return navigator.credentials.get({ publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      allowCredentials: [{ type: 'public-key', id: unb64u(prefs.credId) }],
      userVerification: 'required', timeout: 60000,
    } }).then(function () { return true; }).catch(function () { return false; });
  }

  function buildLock() {
    lockEl = doc.createElement('div');
    lockEl.id = 'appLock'; lockEl.className = 'plus-lock';
    lockEl.setAttribute('role', 'dialog'); lockEl.setAttribute('aria-modal', 'true'); lockEl.setAttribute('aria-label', 'App locked');
    var keys = '';
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'bio', '0', 'del'].forEach(function (k) {
      keys += k === 'bio' ? '<button type="button" data-k="bio" aria-label="Use fingerprint or face" class="plus-key alt">\ud83d\udd10</button>'
        : k === 'del' ? '<button type="button" data-k="del" aria-label="Delete" class="plus-key alt plus-del">Del</button>'
        : '<button type="button" data-k="' + k + '" class="plus-key">' + k + '</button>';
    });
    lockEl.innerHTML = '<img src="/img/logo.png" alt="" width="54" height="54"><h2>Ladybug Cloud is locked</h2>' +
      '<p id="plusLockMsg">Enter your PIN</p><div class="plus-dots" id="plusDots"></div><div class="plus-pad">' + keys + '</div>' +
      '<button type="button" class="plus-forgot" id="plusForgot">Forgot PIN? Sign out</button>';
    doc.body.appendChild(lockEl);
    lockEl.addEventListener('click', function (e) {
      var k = e.target.closest('[data-k]');
      if (k) return press(k.getAttribute('data-k'));
      if (e.target.id === 'plusForgot') forgot();
    });
    doc.addEventListener('keydown', function (e) {
      if (!isLocked()) return;
      if (/^\d$/.test(e.key)) press(e.key); else if (e.key === 'Backspace') press('del');
    });
  }
  function paintDots() {
    var n = Math.max(4, entry.length), s = '';
    for (var i = 0; i < n; i++) s += '<i class="' + (i < entry.length ? 'on' : '') + '"></i>';
    var d = $('#plusDots'); if (d) d.innerHTML = s;
  }
  function lockMsg(t, bad) { var m = $('#plusLockMsg'); if (m) { m.textContent = t; m.className = bad ? 'bad' : ''; } }

  function lockNow() {
    if (!prefs.lock || !prefs.pinHash) return;
    if (!lockEl) buildLock();
    entry = ''; paintDots(); lockMsg('Enter your PIN');
    var bio = $('[data-k="bio"]', lockEl); if (bio) bio.style.visibility = prefs.credId ? 'visible' : 'hidden';
    lockEl.classList.add('show'); root.setAttribute('data-locked', '1');
    var w = fails().until - Date.now();
    if (w > 0) cooldown(); else if (prefs.credId) setTimeout(tryBio, 250);
  }
  function unlock() {
    if (!lockEl) return;
    lockEl.classList.remove('show'); root.removeAttribute('data-locked');
    setFails({ n: 0, until: 0 }); entry = ''; buzz(15);
    fetchOverview();
  }
  function tryBio() { unlockBiometric().then(function (ok) { if (ok) unlock(); }); }
  function cooldown() {
    var left = Math.ceil((fails().until - Date.now()) / 1000);
    if (left <= 0) { lockMsg('Enter your PIN'); return; }
    lockMsg('Too many tries. Wait ' + left + 's', true);
    setTimeout(cooldown, 1000);
  }
  function press(k) {
    if (fails().until > Date.now()) return;
    if (k === 'bio') return tryBio();
    buzz(6);
    if (k === 'del') entry = entry.slice(0, -1);
    else if (entry.length < 8) entry += k;
    paintDots();
    if (k === 'del' || entry.length < 4) return;
    // try after every digit from 4 up: a PIN may be 4 to 8 digits long
    hashPin(entry, prefs.pinSalt).then(function (h) {
      if (sameHash(h, prefs.pinHash)) return unlock();
      if (entry.length >= 8) wrong();
    });
  }
  var wrongTimer = null;
  function wrong() {
    var f = fails(); f.n += 1; var w = lockoutSeconds(f.n); f.until = w ? Date.now() + w * 1000 : 0; setFails(f);
    buzz(80); entry = ''; paintDots();
    if (w) cooldown(); else lockMsg('Wrong PIN. ' + (5 - f.n) + ' tr' + (5 - f.n === 1 ? 'y' : 'ies') + ' left', true);
  }
  function forgot() {
    if (!confirm('Signing out removes the PIN from this device. Continue?')) return;
    http('POST', '/api/auth/logout').catch(function () {}).then(function () {
      save({ lock: false, pinHash: '', pinSalt: '', credId: '' }); setFails({ n: 0, until: 0 });
      if (lockEl) lockEl.classList.remove('show'); root.removeAttribute('data-locked'); location.hash = '#/login';
    });
  }
  /* A wrong PIN of any length 4-7 is only counted when the user stops typing, so a 6-digit
     PIN is not penalised for passing through 4 and 5 digits. */
  var idleWrong = null;
  var _press = press;
  press = function (k) {
    _press(k);
    clearTimeout(idleWrong);
    if (/^\d$/.test(k) && entry.length >= 4 && entry.length < 8) {
      idleWrong = setTimeout(function () {
        if (!isLocked() || entry.length < 4) return;
        var snapshot = entry;
        hashPin(snapshot, prefs.pinSalt).then(function (h) { if (!sameHash(h, prefs.pinHash) && entry === snapshot) wrong(); });
      }, 1600);
    }
  };

  function setupPin(pin) {
    if (!validPin(pin)) return Promise.reject(new Error('Use 4 to 8 digits.'));
    var salt = randomHex(16);
    return hashPin(pin, salt).then(function (h) { save({ pinHash: h, pinSalt: salt, lock: true }); });
  }

  function onVisibility() {
    if (doc.hidden) {
      hiddenAt = Date.now();
      if (prefs.privacy) root.setAttribute('data-privacy', '1');
    } else {
      root.removeAttribute('data-privacy');
      if (prefs.lock && hiddenAt && Date.now() - hiddenAt >= prefs.lockAfter * 60000 && !isLocked()) lockNow();
      hiddenAt = 0;
      if (loggedIn()) fetchOverview().then(schedule);
    }
  }

  /* ================================================================ App Lab (settings + diagnostics) */
  var LAB = 'appLab';
  var ACCENT_HEX = { blue: '#2f6bff', mint: '#2fd9b0', violet: '#8b7bff', amber: '#ffb347', rose: '#ff6b8b' };

  function sw(id, label, hint, on) {
    return '<label class="plus-row"><span><b>' + esc(label) + '</b>' + (hint ? '<small>' + esc(hint) + '</small>' : '') + '</span>' +
      '<input type="checkbox" id="' + id + '"' + (on ? ' checked' : '') + '></label>';
  }

  function renderLab(diag) {
    var body = bodyOf(LAB); if (!body) return;
    var accents = ACCENTS.map(function (a) {
      return '<button type="button" class="plus-swatch' + (prefs.accent === a ? ' on' : '') + '" data-accent="' + a + '" style="background:' + ACCENT_HEX[a] + '" aria-label="' + a + '"></button>';
    }).join('');
    var lockAfter = LOCK_AFTER.map(function (m) {
      return '<option value="' + m + '"' + (prefs.lockAfter === m ? ' selected' : '') + '>' + (m === 0 ? 'Immediately' : m === 60 ? 'After 1 hour' : 'After ' + m + ' min') + '</option>';
    }).join('');
    var notif = ('Notification' in window) ? Notification.permission : 'unsupported';
    var html =
      '<h3 class="plus-h">Look and feel</h3>' +
      '<div class="plus-row"><span><b>Theme</b><small>AMOLED black saves battery on OLED screens</small></span>' +
        '<span class="plus-seg"><button type="button" data-theme="dark" class="' + (prefs.theme === 'dark' ? 'on' : '') + '">Midnight</button><button type="button" data-theme="amoled" class="' + (prefs.theme === 'amoled' ? 'on' : '') + '">AMOLED</button></span></div>' +
      '<div class="plus-row"><span><b>Accent colour</b></span><span class="plus-swatches">' + accents + '</span></div>' +
      '<div class="plus-row"><span><b>Text size</b><small id="plusScaleN">' + prefs.textScale + '%</small></span><input type="range" id="plusScale" min="85" max="130" step="5" value="' + prefs.textScale + '"></div>' +
      '<h3 class="plus-h">Security</h3>' +
      sw('plusLockOn', 'App lock', prefs.pinHash ? 'Ask for your PIN when the app opens' : 'Set a 4 to 8 digit PIN', prefs.lock) +
      (prefs.pinHash ? '<div class="plus-row"><span><b>Lock timing</b></span><select id="plusLockAfter">' + lockAfter + '</select></div>' +
        '<div class="plus-row"><span><b>PIN</b></span><button type="button" class="plus-mini" id="plusChangePin">Change PIN</button></div>' +
        '<div class="plus-row" id="plusBioRow"><span><b>Fingerprint / face</b><small id="plusBioHint">' + (prefs.credId ? 'Enabled on this device' : 'Checking\u2026') + '</small></span><button type="button" class="plus-mini" id="plusBio">' + (prefs.credId ? 'Remove' : 'Enable') + '</button></div>' : '') +
      sw('plusPrivacy', 'Privacy blur', 'Hide the screen in the app switcher', prefs.privacy) +
      '<h3 class="plus-h">Behaviour</h3>' +
      sw('plusAlerts', 'Smart alerts', 'Tell me when a bot crashes, goes offline or recovers' + (notif === 'denied' ? ' (notifications are blocked in system settings)' : ''), prefs.alerts) +
      sw('plusHaptics', 'Haptic feedback', 'Short vibrations on taps and alerts', prefs.haptics) +
      sw('plusGestures', 'Gestures', 'Pull down to refresh, swipe from the left edge to go back', prefs.gestures) +
      sw('plusSaver', 'Battery saver', 'Slower background checks and no animations', prefs.saver) +
      '<h3 class="plus-h">Diagnostics</h3><div class="plus-diag" id="plusDiag">' + (diag ? diagHtml(diag) : '<span class="plus-muted">Measuring\u2026</span>') + '</div>' +
      '<div class="plus-foot"><button type="button" id="plusCopy">Copy report</button><button type="button" id="plusClear">Clear app cache</button><button type="button" id="plusReset" class="danger">Reset app settings</button></div>';
    body.innerHTML = html;
    if (prefs.pinHash) biometricAvailable().then(function (ok) {
      var h = $('#plusBioHint'), b = $('#plusBio');
      if (!h || !b) return;
      if (!ok && !prefs.credId) { h.textContent = 'Not available on this device'; b.disabled = true; }
      else if (!prefs.credId) h.textContent = 'Unlock with a touch instead of the PIN';
    });
  }

  function diagHtml(d) {
    var rows = [
      ['App', d.app], ['Mode', d.mode], ['Connection', d.online ? 'Online' + (d.net ? ' \u00b7 ' + d.net : '') : 'Offline'],
      ['Server latency', d.latency == null ? 'n/a' : d.latency + ' ms'], ['Offline support', d.sw],
      ['Stored on device', d.storage], ['Bots online', d.bots], ['Last sync', d.sync],
    ];
    return rows.map(function (r) { return '<div><span>' + esc(r[0]) + '</span><b>' + esc(r[1]) + '</b></div>'; }).join('');
  }

  function gatherDiag() {
    var ua = navigator.userAgent, m = /LadybugCloudApp\/([\d.]+)/.exec(ua);
    var conn = navigator.connection || {};
    var out = {
      app: m ? 'Android app v' + m[1] : 'Web app (installed)', mode: IN_APK ? 'Native wrapper' : 'Installed PWA', online: navigator.onLine,
      net: conn.effectiveType ? conn.effectiveType.toUpperCase() + (conn.saveData ? ' (data saver)' : '') : '',
      latency: null, sw: 'navigator' in window && navigator.serviceWorker && navigator.serviceWorker.controller ? 'Active' : 'Not active',
      storage: 'n/a', bots: ov ? ov.totals.running + ' / ' + ov.totals.total : 'n/a', sync: ovAt ? fmtDuration(Date.now() - ovAt) + (fmtDuration(Date.now() - ovAt) === 'just now' ? '' : ' ago') : 'never',
    };
    var jobs = [];
    if (navigator.onLine) {
      var times = [];
      var one = function () { var t0 = performance.now(); return fetch('/api/app/ping', { cache: 'no-store' }).then(function () { times.push(Math.round(performance.now() - t0)); }); };
      jobs.push(one().then(one).then(one).then(function () { out.latency = median(times); }).catch(function () {}));
    }
    if (navigator.storage && navigator.storage.estimate) jobs.push(navigator.storage.estimate().then(function (e) { out.storage = fmtBytes(e.usage || 0) + (e.quota ? ' of ' + fmtBytes(e.quota) : ''); }).catch(function () {}));
    return Promise.all(jobs).then(function () { return out; });
  }

  function labClick(e) {
    var t = e.target.closest('button'); if (!t) return;
    if (t.dataset.theme) { save({ theme: t.dataset.theme }); buzz(10); return renderLab(lastDiag); }
    if (t.dataset.accent) { save({ accent: t.dataset.accent }); buzz(10); return renderLab(lastDiag); }
    if (t.id === 'plusChangePin') return askPin();
    if (t.id === 'plusBio') {
      if (prefs.credId) { save({ credId: '' }); return renderLab(lastDiag); }
      enrollBiometric().then(function (id) { save({ credId: id }); say('Fingerprint / face enabled'); renderLab(lastDiag); })
        .catch(function () { say('Could not enable it on this device', 'err'); });
      return;
    }
    if (t.id === 'plusCopy') {
      var txt = 'Ladybug Cloud diagnostics\n' + Object.keys(lastDiag || {}).map(function (k) { return k + ': ' + lastDiag[k]; }).join('\n');
      (navigator.clipboard ? navigator.clipboard.writeText(txt) : Promise.reject()).then(function () { say('Report copied'); }, function () { say('Copy is not allowed here', 'err'); });
      return;
    }
    if (t.id === 'plusClear') {
      if (!confirm('Clear the offline cache? The app reloads and downloads it again.')) return;
      var p = window.caches ? caches.keys().then(function (ks) { return Promise.all(ks.map(function (k) { return caches.delete(k); })); }) : Promise.resolve();
      p.then(function () { try { localStorage.removeItem(CACHE_KEY); } catch (e2) {} location.reload(); });
      return;
    }
    if (t.id === 'plusReset') {
      if (!confirm('Reset theme, lock and all app settings on this device?')) return;
      try { localStorage.removeItem(PREFS_KEY); localStorage.removeItem(FAIL_KEY); } catch (e3) {}
      prefs = sanitizePrefs({}); applyPrefs(); renderLab(lastDiag); say('App settings reset');
    }
  }
  function labChange(e) {
    var t = e.target, id = t.id;
    if (id === 'plusScale') { save({ textScale: Number(t.value) }); var n = $('#plusScaleN'); if (n) n.textContent = prefs.textScale + '%'; return; }
    if (id === 'plusLockAfter') return save({ lockAfter: Number(t.value) });
    var map = { plusPrivacy: 'privacy', plusHaptics: 'haptics', plusGestures: 'gestures', plusSaver: 'saver', plusAlerts: 'alerts' };
    if (map[id]) {
      save((function (o) { o[map[id]] = t.checked; return o; })({}));
      if (id === 'plusAlerts' && t.checked && 'Notification' in window && Notification.permission === 'default') Notification.requestPermission().then(function () { renderLab(lastDiag); });
      if (id === 'plusSaver') schedule();
      buzz(8); return;
    }
    if (id === 'plusLockOn') {
      if (!t.checked) { save({ lock: false }); return renderLab(lastDiag); }
      if (prefs.pinHash) { save({ lock: true }); return renderLab(lastDiag); }
      askPin(function (ok) { if (!ok) t.checked = false; });
    }
  }
  function askPin(done) {
    var a = prompt('Choose a PIN (4 to 8 digits)'); if (a == null) return done && done(false);
    if (!validPin(a)) { say('Use 4 to 8 digits only', 'err'); return done && done(false); }
    var b = prompt('Type the PIN again to confirm'); if (b == null) return done && done(false);
    if (a !== b) { say('The PINs did not match', 'err'); return done && done(false); }
    setupPin(a).then(function () { say('PIN saved'); renderLab(lastDiag); done && done(true); }).catch(function (er) { say(er.message, 'err'); done && done(false); });
  }

  var lastDiag = null;
  function openLab() {
    panel(LAB, 'App Lab', 'Settings and tools that only exist in the app.');
    if (!panels[LAB]._wired) { panels[LAB]._wired = true; panels[LAB].addEventListener('click', labClick); panels[LAB].addEventListener('change', labChange); }
    lastDiag = null; renderLab(null); openPanel(LAB);
    gatherDiag().then(function (d) { lastDiag = d; var el = $('#plusDiag'); if (el) el.innerHTML = diagHtml(d); });
  }

  /* ================================================================ gestures + offline banner */
  var banner = null;
  function paintOffline() {
    if (!banner) { banner = doc.createElement('div'); banner.className = 'plus-banner'; banner.setAttribute('role', 'status'); doc.body.appendChild(banner); }
    var off = !navigator.onLine;
    banner.textContent = off ? 'You are offline. Showing saved data.' : 'Back online';
    banner.classList.toggle('show', off);
    if (!off && banner._was) { banner.classList.add('show', 'ok'); setTimeout(function () { banner.classList.remove('show', 'ok'); }, 1800); fetchOverview().then(schedule); }
    banner._was = off;
  }

  var tStart = null, pull = null;
  function scrollable(el) {
    while (el && el !== doc.body) {
      if (el.scrollHeight > el.clientHeight + 2) { var o = getComputedStyle(el).overflowY; if (o === 'auto' || o === 'scroll') return el.scrollTop > 0; }
      el = el.parentElement;
    }
    return false;
  }
  function gesturesOn() { return prefs.gestures && !isLocked() && !doc.querySelector('.appsheet.show') && (doc.body.dataset.page || '') !== '/web'; }
  function wireGestures() {
    doc.addEventListener('touchstart', function (e) {
      if (!gesturesOn() || e.touches.length !== 1) { tStart = null; return; }
      var t = e.touches[0];
      tStart = { x: t.clientX, y: t.clientY, top: (window.scrollY || 0) <= 0 && !scrollable(e.target), edge: t.clientX < 22 };
    }, { passive: true });
    doc.addEventListener('touchmove', function (e) {
      if (!tStart) return;
      var t = e.touches[0], dy = t.clientY - tStart.y, dx = t.clientX - tStart.x;
      if (tStart.top && dy > 12 && Math.abs(dx) < dy) {
        if (!pull) { pull = doc.createElement('div'); pull.className = 'plus-pull'; pull.textContent = '\u21bb'; doc.body.appendChild(pull); }
        var h = Math.min(90, dy * 0.5);
        pull.style.transform = 'translate(-50%,' + (h - 40) + 'px) rotate(' + (h * 4) + 'deg)';
        pull.classList.toggle('ready', h >= 45);
      }
    }, { passive: true });
    doc.addEventListener('touchend', function (e) {
      var s = tStart; tStart = null;
      if (!s) return;
      var t = e.changedTouches[0], dy = t.clientY - s.y, dx = t.clientX - s.x;
      var ready = pull && pull.classList.contains('ready');
      if (pull) { pull.remove(); pull = null; }
      if (ready && s.top) { buzz(18); say('Refreshing\u2026'); fetchOverview(); window.dispatchEvent(new HashChangeEvent('hashchange')); return; }
      if (s.edge && dx > 90 && Math.abs(dy) < 50 && history.length > 1 && (doc.body.dataset.page || '/') !== '/dashboard') { buzz(10); history.back(); }
    }, { passive: true });
  }

  /* ================================================================ wiring into the app shell */
  var HUB_ICON = '<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12h4l2.5-6 4 12L16 12h5"/></svg>';

  function addBarButton() {
    var actions = $('#appBar .appbar-actions');
    if (!actions || $('#appHubBtn')) return;
    var b = doc.createElement('button');
    b.type = 'button'; b.className = 'appbar-btn'; b.id = 'appHubBtn'; b.setAttribute('aria-label', 'Command Center');
    b.innerHTML = HUB_ICON + '<i class="plus-dot tone-idle"></i>';
    b.onclick = openHub;
    actions.insertBefore(b, actions.firstChild);
    paintDot();
  }

  function addLongPress() {
    var tabs = $('#appTabs'); if (!tabs || tabs._plus) return; tabs._plus = true;
    var timer = null;
    tabs.addEventListener('touchstart', function (e) {
      var home = e.target.closest('[data-tab="home"]'); if (!home) return;
      timer = setTimeout(function () { timer = null; buzz(25); openHub(); }, 480);
    }, { passive: true });
    ['touchend', 'touchmove', 'touchcancel'].forEach(function (ev) { tabs.addEventListener(ev, function () { clearTimeout(timer); }, { passive: true }); });
    tabs.addEventListener('contextmenu', function (e) { if (e.target.closest('[data-tab="home"]')) e.preventDefault(); });
  }

  function registerTiles() {
    var A = window.LBAPP;
    A.actions = A.actions || {};
    A.actions.hub = openHub; A.actions.lab = openLab; A.actions.lock = function () {
      if (!prefs.pinHash) return openLab();
      save({ lock: true }); lockNow();
    };
    if (A.pages && !A.pages.some(function (g) { return g.group === 'App exclusives'; })) {
      A.pages.push({ group: 'App exclusives', items: [
        { icon: '\ud83d\udef0', label: 'Command Center', act: 'hub', note: 'Fleet health and one-tap controls' },
        { icon: '\ud83d\udd10', label: 'Lock app now', act: 'lock', note: 'PIN and fingerprint protection' },
        { icon: '\ud83e\uddea', label: 'App Lab', act: 'lab', note: 'Theme, alerts, gestures, diagnostics' },
      ] });
    }
  }

  function init() {
    registerTiles();
    addBarButton(); addLongPress();
    // appmode shows or hides the chrome per page; keep our button in step when it is rebuilt
    new MutationObserver(function () { addBarButton(); addLongPress(); }).observe(doc.body, { childList: true });
    doc.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', paintOffline); window.addEventListener('offline', paintOffline);
    wireGestures();
    if (prefs.lock && prefs.pinHash) lockNow();           // cold start is always locked
    if (!navigator.onLine) paintOffline();
    var tries = 0;                                         // wait for the session check, then start polling
    (function waitUser() {
      if (loggedIn()) { fetchOverview().then(schedule); return; }
      if (++tries < 40) setTimeout(waitUser, 500);
    })();
    window.addEventListener('hashchange', function () { if (!pollTimer && loggedIn()) fetchOverview().then(schedule); });
  }

  window.LBPLUS = {
    on: true, openHub: openHub, openLab: openLab, lock: lockNow, prefs: function () { return prefs; },
    overview: function () { return ov; }, refresh: fetchOverview, helpers: HELPERS,
  };

  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', init); else init();
})();
