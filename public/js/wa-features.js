/* Ladybug Cloud - WhatsApp console "All features" sheet + mobile bottom bar.
 *
 * On a phone the console shows one pane at a time and the desktop side rail is hidden, so
 * most tools used to be unreachable unless you switched the browser to "Desktop site".
 * This module fixes that without any mode switch:
 *
 *   - a Features button in the chat-list header (every screen size)
 *   - a bottom bar on phones: Chats, Status, Features, Radar, Menu
 *   - one searchable sheet that groups every console tool by job
 *
 * The tools themselves come from app.js (window.__lbWaTools), the same map the installed
 * app's deep links use, so nothing here can drift out of date.
 *
 * Exposed as window.WAFEAT = { init, open, close, GROUPS }.
 */
(function () {
  'use strict';

  /* Every tool, grouped by what you are trying to do. `tool` keys match app.js TOOL. */
  var GROUPS = [
    { id: 'chats', title: 'Chats & inbox', icon: '💬', items: [
      { tool: 'newchat', icon: '✏️', label: 'New chat', note: 'Start a conversation' },
      { tool: 'starred', icon: '⭐', label: 'Starred messages', note: 'Messages you saved' },
      { tool: 'radar', icon: '📡', label: 'Response Radar', note: 'Who is waiting on a reply' },
      { tool: 'pause', icon: '✋', label: 'Human takeover', note: 'Pause the bot in a chat' },
      { tool: 'notes', icon: '🗒', label: 'Notes & follow-ups', note: 'Keep track of promises' },
      { tool: 'labels', icon: '🏷', label: 'Labels', note: 'Organise your chats' },
      { tool: 'snippets', icon: '⚡', label: 'Saved replies', note: 'Type / to reuse an answer' },
      { tool: 'gallery', icon: '🖼', label: 'Media gallery', note: 'Photos and files in a chat' },
    ] },
    { id: 'auto', title: 'Automation', icon: '🤖', items: [
      { tool: 'auto', icon: '⚙️', label: 'Auto-replies & rules', note: 'Always-online, auto-view, away' },
      { tool: 'flows', icon: '🧭', label: 'Chatbot flows', note: 'Multi-step conversations' },
      { tool: 'brain', icon: '🧠', label: 'Ladybug Brain', note: 'Built-in smart responder' },
      { tool: 'broadcast', icon: '📣', label: 'Broadcast', note: 'Message many chats at once' },
      { tool: 'commands', icon: '🛠', label: 'Custom commands', note: 'Your own bot commands' },
    ] },
    { id: 'ai', title: 'AI & language', icon: '✨', items: [
      { tool: 'ai', icon: '✨', label: 'AI assistant', note: 'Replies, summaries, voice notes' },
      { tool: 'translate', icon: '🌍', label: 'Auto-translate', note: 'Read chats in your language' },
      { tool: 'digest', icon: '📝', label: 'Chat digest', note: 'Summarise a conversation' },
      { tool: 'ratings', icon: '🌟', label: 'Customer ratings', note: 'What customers rate you' },
    ] },
    { id: 'people', title: 'People & groups', icon: '👥', items: [
      { tool: 'contacts', icon: '👤', label: 'Contacts', note: 'Find or add someone' },
      { tool: 'groups', icon: '➕', label: 'New group', note: 'Create a group chat' },
      { tool: 'stories', icon: '⭕', label: 'Status & stories', note: 'Post and view status' },
      { tool: 'channels', icon: '📢', label: 'Channels', note: 'Follow and manage channels' },
    ] },
    { id: 'insights', title: 'Insights', icon: '📊', items: [
      { tool: 'analytics', icon: '📊', label: 'Analytics', note: 'Who talks the most' },
      { tool: 'deleted', icon: '🗑', label: 'Deleted messages', note: 'What was removed' },
    ] },
    { id: 'setup', title: 'Account & look', icon: '🔧', items: [
      { tool: 'accounts', icon: '🔗', label: 'Linked numbers', note: 'Manage WhatsApp sessions' },
      { tool: 'profile', icon: '🙋', label: 'Profile & settings', note: 'Name, photo, privacy' },
      { tool: 'appearance', icon: '🎨', label: 'Appearance', note: 'Wallpaper and text size' },
      { tool: 'theme', icon: '🌓', label: 'Light / dark', note: 'Switch the theme' },
    ] },
  ];

  var SITE = [
    { href: '#/dashboard', icon: '🏠', label: 'My bots', note: 'Start, stop, logs' },
    { href: '#/plans', icon: '📈', label: 'Plan & usage', note: 'Meters and receipts' },
    { href: '#/pay', icon: '💳', label: 'Pay', note: 'Coins and plans' },
    { href: '#/storage', icon: '🗂', label: 'Storage', note: 'Your drive' },
    { href: '#/activity', icon: '🔔', label: 'Activity', note: 'Everything that happened' },
    { href: '#/mail', icon: '✉️', label: 'Mail', note: 'Your Ladybug inbox' },
    { href: '#/feedback?tab=profile', icon: '🏪', label: 'Business profile', note: 'What you use Ladybug for' },
    { href: '#/feedback?tab=ideas', icon: '💡', label: 'Request a feature', note: 'Suggest and vote' },
    { href: '#/feedback?tab=rate', icon: '⭐', label: 'Rate the app', note: 'Tell us how we are doing' },
    { href: '#/support', icon: '🆘', label: 'Contact admin', note: 'Help and messages' },
    { href: '#/settings', icon: '⚙️', label: 'Settings', note: 'Password and sessions' },
  ];

  var ctx = null;
  var sheet = null;
  var RECENT_KEY = 'lb_wa_recent';

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function recent() { try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); } catch (e) { return []; } }
  function remember(tool) {
    try {
      var r = recent().filter(function (t) { return t !== tool; });
      r.unshift(tool);
      localStorage.setItem(RECENT_KEY, JSON.stringify(r.slice(0, 4)));
    } catch (e) { /* storage blocked */ }
  }
  function find(tool) {
    for (var i = 0; i < GROUPS.length; i++) {
      for (var j = 0; j < GROUPS[i].items.length; j++) if (GROUPS[i].items[j].tool === tool) return GROUPS[i].items[j];
    }
    return null;
  }

  function tile(it) {
    return '<button type="button" class="waf-tile" data-tool="' + esc(it.tool) + '" data-q="' + esc((it.label + ' ' + it.note).toLowerCase()) + '">' +
      '<i>' + esc(it.icon) + '</i><span><b>' + esc(it.label) + '</b><small>' + esc(it.note) + '</small></span></button>';
  }
  function siteTile(it) {
    return '<a class="waf-tile" href="' + esc(it.href) + '" data-site="1" data-q="' + esc((it.label + ' ' + it.note).toLowerCase()) + '">' +
      '<i>' + esc(it.icon) + '</i><span><b>' + esc(it.label) + '</b><small>' + esc(it.note) + '</small></span></a>';
  }

  function body() {
    var admin = typeof state !== 'undefined' && state.user && state.user.isAdmin;
    var rec = recent().map(find).filter(Boolean);
    var site = SITE.slice();
    if (admin) site.push({ href: '#/admin', icon: '🛡', label: 'Admin panel', note: 'Users, bots, payments' });
    if (!/LadybugCloudApp/.test(navigator.userAgent)) site.push({ href: '/download/android', icon: '🤖', label: 'Android app', note: 'Download the APK' });
    return (rec.length ? '<section class="waf-group" data-g="recent"><h4><i>🕘</i>Recently used</h4><div class="waf-grid">' + rec.map(tile).join('') + '</div></section>' : '') +
      GROUPS.map(function (g) {
        return '<section class="waf-group" data-g="' + g.id + '"><h4><i>' + g.icon + '</i>' + esc(g.title) + '</h4><div class="waf-grid">' + g.items.map(tile).join('') + '</div></section>';
      }).join('') +
      '<section class="waf-group" data-g="site"><h4><i>🐞</i>Ladybug Cloud</h4><div class="waf-grid">' + site.map(siteTile).join('') + '</div></section>' +
      '<div class="waf-none" hidden>No feature matches that search.</div>';
  }

  function build() {
    var app = document.getElementById('waApp');
    if (!app) return;
    sheet = document.createElement('div');
    sheet.className = 'waf-sheet';
    sheet.id = 'wafSheet';
    sheet.hidden = true;
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', 'All features');
    sheet.innerHTML =
      '<div class="waf-card">' +
        '<header class="waf-head"><div><b>All features</b><small>Everything in your console, organised by job.</small></div>' +
        '<button type="button" class="waf-x" id="wafX" aria-label="Close">✕</button></header>' +
        '<div class="waf-search"><input id="wafQ" type="search" placeholder="Search features…" autocomplete="off" spellcheck="false"></div>' +
        '<nav class="waf-chips" id="wafChips">' +
          '<button type="button" class="on" data-jump="">All</button>' +
          GROUPS.map(function (g) { return '<button type="button" data-jump="' + g.id + '">' + esc(g.title.split(' & ')[0]) + '</button>'; }).join('') +
          '<button type="button" data-jump="site">Site</button>' +
        '</nav>' +
        '<div class="waf-body" id="wafBody">' + body() + '</div>' +
      '</div>';
    app.appendChild(sheet);

    sheet.addEventListener('click', function (ev) {
      if (ev.target === sheet) return close();
      if (ev.target.closest('#wafX')) return close();
      var site = ev.target.closest('[data-site]');
      if (site) {
        // Let hash links navigate; the APK link is a plain download.
        close();
        return;
      }
      var t = ev.target.closest('[data-tool]');
      if (t) {
        var tool = t.getAttribute('data-tool');
        var fn = ctx.TOOL[tool];
        close();
        remember(tool);
        if (!fn) { ctx.toast('That tool is not available on this build.', 'err'); return; }
        // After the sheet is gone so the tool's own dialog is on top.
        setTimeout(function () { try { fn(); } catch (e) { console.error('[wa-features:' + tool + ']', e); } }, 60);
        return;
      }
      var chip = ev.target.closest('[data-jump]');
      if (chip) {
        var id = chip.getAttribute('data-jump');
        document.getElementById('wafQ').value = '';
        filter('');
        Array.prototype.forEach.call(document.querySelectorAll('#wafChips button'), function (b) { b.classList.toggle('on', b === chip); });
        var bodyEl = document.getElementById('wafBody');
        if (!id) { bodyEl.scrollTop = 0; return; }
        var sec = bodyEl.querySelector('[data-g="' + id + '"]');
        if (sec) bodyEl.scrollTo({ top: sec.offsetTop - 4, behavior: 'smooth' });
      }
    });
    document.getElementById('wafQ').addEventListener('input', function (ev) { filter(ev.target.value); });
  }

  function filter(q) {
    q = String(q || '').trim().toLowerCase();
    var any = false;
    Array.prototype.forEach.call(sheet.querySelectorAll('.waf-group'), function (g) {
      var shown = 0;
      Array.prototype.forEach.call(g.querySelectorAll('.waf-tile'), function (t) {
        var hit = !q || (t.getAttribute('data-q') || '').indexOf(q) >= 0 || g.querySelector('h4').textContent.toLowerCase().indexOf(q) >= 0;
        t.hidden = !hit;
        if (hit) shown++;
      });
      g.hidden = !shown;
      if (shown) any = true;
    });
    sheet.querySelector('.waf-none').hidden = any;
  }

  function open() {
    if (!sheet) build();
    if (!sheet) return;
    // Rebuild so "Recently used" and admin links are current.
    document.getElementById('wafBody').innerHTML = body();
    document.getElementById('wafQ').value = '';
    sheet.hidden = false;
    document.body.classList.add('waf-open');
    var bodyEl = document.getElementById('wafBody');
    if (bodyEl) bodyEl.scrollTop = 0;
  }
  function close() {
    if (!sheet) return;
    sheet.hidden = true;
    document.body.classList.remove('waf-open');
  }

  /* Phone bottom bar: one thumb, five targets. Only visible while the chat list is showing. */
  function buildBottom() {
    var side = document.querySelector('.wa-side');
    if (!side || document.getElementById('wafBar')) return;
    var bar = document.createElement('nav');
    bar.className = 'waf-bar';
    bar.id = 'wafBar';
    bar.setAttribute('aria-label', 'Console');
    var ic = function (d) { return '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d + '</svg>'; };
    bar.innerHTML =
      '<button type="button" data-b="chats" class="on"><i>' + ic('<path d="M20 4H4a1 1 0 0 0-1 1v15l4-3h13a1 1 0 0 0 1-1V5a1 1 0 0 0-1-1z"/>') + '</i><span>Chats</span></button>' +
      '<button type="button" data-b="stories"><i>' + ic('<circle cx="12" cy="12" r="8" stroke-dasharray="3.2 2.6"/><circle cx="12" cy="12" r="3.2"/>') + '</i><span>Status</span></button>' +
      '<button type="button" data-b="features" class="waf-mid"><i>' + ic('<rect x="4" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.6"/>') + '</i><span>Features</span></button>' +
      '<button type="button" data-b="radar"><i>' + ic('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4.5"/><path d="m12 12 5-5"/>') + '</i><span>Radar</span><em id="wafRadN" hidden></em></button>' +
      '<button type="button" data-b="menu"><i>' + ic('<path d="M4 7h16M4 12h16M4 17h16"/>') + '</i><span>Menu</span></button>';
    side.appendChild(bar);
    bar.addEventListener('click', function (ev) {
      var b = ev.target.closest('[data-b]');
      if (!b) return;
      var k = b.getAttribute('data-b');
      if (k === 'features') return open();
      if (k === 'chats') {
        var prof = document.getElementById('waProfile');
        if (prof && !prof.hidden) { var back = document.getElementById('waProfClose'); if (back) back.click(); }
        var list = document.getElementById('waList');
        if (list) list.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }
      if (k === 'menu') return openMenu();
      var fn = ctx.TOOL[k];
      if (fn) fn();
    });
    // Mirror the radar badge so a waiting customer is visible from the bottom bar.
    var src = document.getElementById('waRadBadge');
    if (src) {
      var sync = function () {
        var n = document.getElementById('wafRadN');
        if (!n) return;
        n.textContent = src.textContent;
        n.hidden = src.hidden || !src.textContent;
      };
      new MutationObserver(sync).observe(src, { attributes: true, childList: true, characterData: true, subtree: true });
      sync();
    }
  }

  /* The "Menu" tab: the things people look for on the old desktop rail. */
  function openMenu() {
    var rows = [
      { tool: 'profile', icon: '🙋', label: 'Profile & settings' },
      { tool: 'accounts', icon: '🔗', label: 'Linked numbers' },
      { tool: 'starred', icon: '⭐', label: 'Starred messages' },
      { tool: 'theme', icon: '🌓', label: 'Light / dark' },
      { href: '#/dashboard', icon: '🏠', label: 'Back to my bots' },
      { href: '#/feedback?tab=rate', icon: '⭐', label: 'Rate the app' },
    ];
    var el = document.createElement('div');
    el.className = 'waf-menu';
    el.innerHTML = '<div class="waf-menu-card"><div class="waf-menu-grab"></div>' + rows.map(function (r) {
      return r.href
        ? '<a href="' + esc(r.href) + '"><i>' + r.icon + '</i>' + esc(r.label) + '</a>'
        : '<button type="button" data-tool="' + r.tool + '"><i>' + r.icon + '</i>' + esc(r.label) + '</button>';
    }).join('') + '<button type="button" class="waf-menu-all" data-all="1"><i>⊞</i>All features</button></div>';
    document.getElementById('waApp').appendChild(el);
    function done() { el.remove(); }
    el.addEventListener('click', function (ev) {
      if (ev.target === el) return done();
      var t = ev.target.closest('[data-tool]');
      var a = ev.target.closest('a');
      var all = ev.target.closest('[data-all]');
      if (all) { done(); open(); return; }
      if (t) { var fn = ctx.TOOL[t.getAttribute('data-tool')]; done(); if (fn) setTimeout(fn, 40); return; }
      if (a) done();
    });
  }

  function addHeaderButton() {
    var icons = document.querySelector('.wa-side-icons');
    if (!icons || document.getElementById('waFeatBtn')) return;
    var b = document.createElement('button');
    b.className = 'wa-icon-btn waf-btn';
    b.id = 'waFeatBtn';
    b.type = 'button';
    b.title = 'All features';
    b.setAttribute('aria-label', 'All features');
    b.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.6"/></svg>';
    b.onclick = open;
    icons.insertBefore(b, icons.firstChild);
  }

  function init(c) {
    ctx = c;
    addHeaderButton();
    buildBottom();
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && sheet && !sheet.hidden) close();
    });
    window.addEventListener('hashchange', close);
  }

  window.WAFEAT = { init: init, open: open, close: close, GROUPS: GROUPS, SITE: SITE };
})();
