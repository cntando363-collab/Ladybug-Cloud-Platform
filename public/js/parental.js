/* Ladybug Cloud - Parental Guide.
 *
 *   LBPG.mountToggle(el, { hide: [elements], onDone })  "Link as: Regular | Parental Guide" switch for any link dialog
 *   LBPG.linkPanel(el, { onDone })                      the whole guardian pairing flow (form, code, confirm)
 *   LBPG.render()                                       the #/parental page (children, report, alerts, settings)
 *
 * Talks to /api/parental/*. Loaded after app.js so api(), toast(), esc() and openModal() exist.
 * See PARENTAL_GUIDE.md for what the feature does and does not do.
 */
(function () {
  'use strict';

  var esc = window.esc || function (s) { return String(s == null ? '' : s); };
  var api = function () { return window.api.apply(null, arguments); };
  var toast = function (m, k) { if (window.toast) window.toast(m, k); };
  var num = function (n) { return Number(n || 0).toLocaleString('en-US'); };
  var fmtCode = function (c) { var x = String(c || '').replace(/[^A-Za-z0-9]/g, ''); return x.length === 8 ? x.slice(0, 4) + '-' + x.slice(4) : x; };
  var pad = function (n) { return String(n).padStart(2, '0'); };
  var ago = function (ts) { return ts && window.timeAgo ? window.timeAgo(ts) : ''; };
  var tzOffset = function () { return -new Date().getTimezoneOffset(); };

  var SEV = { 3: ['serious', 'sev3'], 2: ['concerning', 'sev2'], 1: ['heads-up', 'sev1'] };
  var STATE = {
    watching: ['Watching', 'ok'], offline: ['Offline', 'warn'], unlinked: ['Unlinked', 'bad'], waiting: ['Waiting for first connection', 'warn'],
  };
  var RISK = { high: ['Needs attention', 'bad'], medium: ['Worth a look', 'warn'], low: ['All calm', 'ok'] };

  function pill(label, tone) { return '<span class="pg-pill ' + tone + '">' + esc(label) + '</span>'; }

  /* ------------------------------------------------------------------ pairing flow */

  function linkPanel(el, opts) {
    opts = opts || {};
    var timer = null; var job = null; var dead = false;
    function stop() { clearInterval(timer); timer = null; }
    function destroy() {
      dead = true; stop();
      if (job) { api('/api/parental/pair/' + job, { method: 'DELETE' }).catch(function () {}); job = null; }
    }

    async function draw() {
      var st;
      try { st = await api('/api/parental'); } catch (e) { el.innerHTML = '<div class="pg-note bad">' + esc(e.message) + '</div>'; return; }
      if (dead) return;
      var p = st.info;
      if (st.needPass) {
        el.innerHTML = '<div class="pg-pitch">' +
          '<h4>🛡 Parental Guide</h4>' +
          '<p>Safety alerts and daily summaries for your child\'s WhatsApp: bullying, scams, unsafe requests, new contacts and late-night use. <b>$' + esc(p.priceUsd) + ' per ' + esc(p.days) + ' days</b>, covers up to ' + esc(p.devices) + ' children.</p>' +
          '<a class="btn btn-primary" href="#/pay?buy=parental" id="pgBuy">Get Parental Guide</a>' +
          '</div>';
        var buy = el.querySelector('#pgBuy');
        if (buy) buy.addEventListener('click', function () { if (opts.onNavigate) opts.onNavigate(); });
        return;
      }
      if (!st.canLink) { el.innerHTML = '<div class="pg-note warn">' + esc(st.reason) + '</div>'; return; }
      el.innerHTML = '' +
        '<div class="pg-form">' +
          '<div class="pg-two">' +
            '<div class="field"><label>Child\'s name</label><input class="input" id="pgName" maxlength="40" placeholder="e.g. Tendai" autocomplete="off" /></div>' +
            '<div class="field"><label>Child\'s age</label><input class="input" id="pgAge" type="number" min="5" max="17" inputmode="numeric" placeholder="5 to 17" /></div>' +
          '</div>' +
          '<div class="field"><label>Child\'s WhatsApp number</label><input class="input" id="pgPhone" inputmode="numeric" placeholder="With country code, e.g. 263771234567" autocomplete="off" /></div>' +
          '<div class="pg-what"><b>What Parental Guide does</b>' +
            '<ul><li>Watches for unsafe content and sends you an alert, plus a daily or weekly summary.</li>' +
            '<li>Shows activity: message counts, busiest hours, who your child talks to, new contacts.</li>' +
            '<li>By default you see statistics and flagged messages, <b>not every conversation</b>.</li></ul>' +
            '<b>What it never does</b>' +
            '<ul><li>It cannot send messages as your child, read receipts, or change anything on their phone.</li>' +
            '<li>It shows up under <b>Settings, Linked devices</b> on your child\'s phone, and your child gets a short notice that it is on.</li>' +
            '<li>Your child\'s phone must be in your hand to type the pairing code.</li></ul></div>' +
          '<label class="pg-check"><input type="checkbox" id="pgGuardian" /> <span>I am this child\'s parent or legal guardian, the child is under 18, and monitoring is lawful where we live.</span></label>' +
          '<label class="pg-check"><input type="checkbox" id="pgInformed" /> <span>My child knows about this (recommended). Talking about it first works better than hiding it.</span></label>' +
          '<div class="pg-actions"><button class="btn btn-primary" id="pgGo">Get pairing code</button></div>' +
          '<div id="pgOut" class="pg-out"></div>' +
        '</div>';
      el.querySelector('#pgGo').onclick = start;
    }

    async function start() {
      var out = el.querySelector('#pgOut'); var btn = el.querySelector('#pgGo');
      var name = el.querySelector('#pgName').value.trim();
      var age = parseInt(el.querySelector('#pgAge').value, 10);
      var phone = el.querySelector('#pgPhone').value.replace(/[^0-9]/g, '');
      var guardian = el.querySelector('#pgGuardian').checked;
      var informed = el.querySelector('#pgInformed').checked;
      var bad = function (m) { out.innerHTML = '<div class="pg-note bad">' + esc(m) + '</div>'; };
      if (!name) return bad('Enter your child\'s name.');
      if (!(age >= 5)) return bad('Enter your child\'s age.');
      if (age >= 18) return bad('Parental Guide is only for children under 18.');
      if (phone.length < 7) return bad('Enter a valid number with country code, digits only.');
      if (!guardian) return bad('Confirm that you are the parent or legal guardian.');
      btn.disabled = true;
      out.innerHTML = '<div class="pg-note">Contacting WhatsApp…</div>';
      try {
        var r = await api('/api/parental/pair', { method: 'POST', body: { phone: phone } });
        job = r.job.id;
        show(r.job, out);
        timer = setInterval(async function () {
          try {
            var x = await api('/api/parental/pair/' + job);
            var j = x.job;
            if (j.status === 'ready') {
              stop();
              out.innerHTML = '<div class="pg-note">Linked. Setting up monitoring…</div>';
              var res = await api('/api/parental/link', { method: 'POST', body: { jobId: job, childName: name, childAge: age, isGuardian: true, childInformed: informed, tzOffsetMin: tzOffset() } });
              job = null;
              toast('Parental Guide is on for ' + name, 'ok');
              if (opts.onDone) opts.onDone(res); else location.hash = '#/parental?child=' + encodeURIComponent(res.child.botId);
            } else if (j.status === 'error') { stop(); btn.disabled = false; bad(j.message || 'Pairing failed.'); }
            else show(j, out);
          } catch (e) { stop(); btn.disabled = false; bad(e.message); }
        }, 3000);
      } catch (e) { btn.disabled = false; bad(e.message); }
    }

    function show(j, out) {
      if (j.status === 'code' && j.code) {
        out.innerHTML = '<div class="pg-code"><div class="pg-code-n">' + esc(fmtCode(j.code)) + '</div>' +
          '<ol><li>On <b>your child\'s phone</b>, open WhatsApp</li>' +
          '<li><b>Settings</b>, then <b>Linked devices</b>, then <b>Link a device</b></li>' +
          '<li>Choose <b>Link with phone number instead</b> and type this code</li></ol>' +
          '<div class="pg-wait">Waiting for the phone…</div></div>';
      } else out.innerHTML = '<div class="pg-note">' + esc(j.message || 'Starting…') + '</div>';
    }

    draw();
    return { destroy: destroy };
  }

  /* "Link as" switch. `hide` are the regular form elements that disappear while Parental Guide is selected. */
  function mountToggle(el, opts) {
    opts = opts || {};
    var hide = opts.hide || [];
    var panel = null;
    el.innerHTML = '<div class="pg-toggle" role="tablist">' +
      '<button type="button" class="on" data-m="regular">Regular account</button>' +
      '<button type="button" data-m="guardian">🛡 Parental Guide</button></div><div class="pg-host" hidden></div>';
    var host = el.querySelector('.pg-host');
    function set(mode) {
      el.querySelectorAll('.pg-toggle button').forEach(function (b) { b.classList.toggle('on', b.dataset.m === mode); });
      hide.forEach(function (h) { if (h) h.hidden = mode === 'guardian'; });
      host.hidden = mode !== 'guardian';
      if (panel) { panel.destroy(); panel = null; host.innerHTML = ''; }
      if (mode === 'guardian') panel = linkPanel(host, { onDone: opts.onDone, onNavigate: opts.onNavigate });
    }
    el.querySelectorAll('.pg-toggle button').forEach(function (b) { b.onclick = function () { set(b.dataset.m); }; });
    return { destroy: function () { if (panel) panel.destroy(); } };
  }

  /* ------------------------------------------------------------------ the #/parental page */

  var view = function () { return document.getElementById('view'); };
  var HOURS = function (h) { return pad(h) + ':00'; };
  var QS = function () { var q = (location.hash.split('?')[1] || ''); var o = {}; q.split('&').forEach(function (p) { if (p) { var kv = p.split('='); o[kv[0]] = decodeURIComponent(kv[1] || ''); } }); return o; };
  var cur = { timer: null, panel: null };

  function cleanup() {
    if (cur.timer) { clearInterval(cur.timer); cur.timer = null; }
    if (cur.panel) { cur.panel.destroy(); cur.panel = null; }
  }

  function passBar(st) {
    var p = st.pass || {}; var i = st.info || {};
    if (p.active) {
      return '<div class="pg-passbar"><span>' + pill('Pass active', 'ok') + ' &nbsp;' + esc(p.daysLeft) + ' day' + (p.daysLeft === 1 ? '' : 's') + ' left &middot; ' + st.children.length + ' of ' + esc(p.devices || i.devices) + ' children linked</span>' +
        '<a class="btn btn-sm" href="#/pay?buy=parental">Renew</a></div>';
    }
    return '<div class="pg-passbar"><span>' + pill('No active pass', 'warn') + ' &nbsp;$' + esc(i.priceUsd) + ' per ' + esc(i.days) + ' days, up to ' + esc(i.devices) + ' children.</span>' +
      '<a class="btn btn-sm btn-primary" href="#/pay?buy=parental">Get Parental Guide</a></div>';
  }

  function childCard(c) {
    var st = STATE[c.status.state] || ['Unknown', 'warn'];
    var rk = RISK[c.risk] || RISK.low;
    var t = c.today;
    return '<div class="pg-card risk-' + esc(c.risk) + '">' +
      '<div class="pg-card-head"><div><h3>' + esc(c.name) + '</h3><div class="pg-sub">' + (c.consent.childAge ? 'Age ' + esc(c.consent.childAge) + ' &middot; ' : '') + (c.status.lastSeenAt ? 'last seen ' + esc(ago(c.status.lastSeenAt)) : 'not seen yet') + '</div></div>' +
      '<div style="display:flex;flex-direction:column;gap:4px;align-items:flex-end">' + pill(st[0], st[1]) + pill(rk[0], rk[1]) + '</div></div>' +
      '<div class="pg-mini"><div><b>' + num(t.sent) + '</b><span>sent today</span></div><div><b>' + num(t.recv) + '</b><span>received</span></div><div><b>' + num(t.flags) + '</b><span>flagged</span></div><div><b>' + num(c.unacked) + '</b><span>to review</span></div></div>' +
      (c.status.learning ? '<div class="pg-learning">Learning who your child normally talks to. New-contact alerts start after ' + esc(new Date(c.status.learningUntil).toLocaleString()) + '.</div>' : '') +
      '<a class="btn btn-primary btn-sm" href="#/parental?child=' + encodeURIComponent(c.botId) + '">Open</a></div>';
  }

  function openLinkModal(refresh) {
    if (!window.openModal) return;
    window.openModal('<h3>Add a child</h3><p class="sub">Link your child\'s own WhatsApp number in read-only mode.</p><div id="pgLinkHost"></div>' +
      '<div class="modal-actions"><button class="btn" id="pgLinkClose">Close</button></div>');
    var done = function () { if (cur.panel) { cur.panel.destroy(); cur.panel = null; } window.closeModal(); refresh(); };
    cur.panel = linkPanel(document.getElementById('pgLinkHost'), { onDone: function () { done(); }, onNavigate: function () { if (cur.panel) cur.panel.destroy(); cur.panel = null; window.closeModal(); } });
    document.getElementById('pgLinkClose').onclick = function () { if (cur.panel) { cur.panel.destroy(); cur.panel = null; } window.closeModal(); };
  }

  async function overview() {
    var st;
    try { st = await api('/api/parental'); } catch (e) { view().innerHTML = '<div class="wrap pg-page"><div class="pg-note bad">' + esc(e.message) + '</div></div>'; return; }
    var kids = st.children || [];
    view().innerHTML = '<div class="app"><div class="wrap pg-page">' +
      '<div class="pg-hero"><div><h1>🛡 Parental Guide</h1><p>Safety alerts and summaries for your child\'s WhatsApp. You see statistics and flagged messages, not a mirror of every chat, unless you choose full visibility for a child.</p></div>' +
      '<button class="btn btn-primary" id="pgAdd">Add a child</button></div>' +
      passBar(st) +
      (kids.length ? '<div class="pg-grid">' + kids.map(childCard).join('') + '</div>' :
        '<div class="pg-empty"><h3>No child linked yet</h3><p>Link your child\'s number with their phone in your hand. It appears under Linked devices on their phone, they get a short notice, and it can never send, read or change anything.</p><button class="btn btn-primary" id="pgAdd2">Add a child</button></div>') +
      '<p class="pg-sub" style="margin-top:20px">Parental Guide is a safety net, not a guarantee. It matches words and patterns, so it will miss slang, other languages and images, and it will sometimes flag something harmless. Talking with your child is the real protection.</p>' +
      '</div></div>';
    var add = function () { openLinkModal(overview); };
    ['pgAdd', 'pgAdd2'].forEach(function (id) { var b = document.getElementById(id); if (b) b.onclick = add; });
  }

  /* ---- one child ---- */

  function bars(series) {
    var max = Math.max.apply(null, series.map(function (d) { return d.sent + d.recv; }).concat([1]));
    return '<div class="pg-bars">' + series.map(function (d) {
      var t = d.sent + d.recv; var h = Math.round((t / max) * 100); var f = d.flags ? Math.max(6, Math.round((d.flags / max) * 100)) : 0;
      return '<div class="pg-bar" title="' + esc(d.day + ': ' + t + ' messages' + (d.flags ? ', ' + d.flags + ' flagged' : '')) + '">' + (f ? '<i class="flag" style="height:' + f + '%"></i>' : '') + '<i style="height:' + h + '%"></i></div>';
    }).join('') + '</div><div class="pg-axis"><span>' + esc((series[0] || {}).day || '') + '</span><span>' + esc((series[series.length - 1] || {}).day || '') + '</span></div>';
  }
  function hourBars(hours, peak) {
    var max = Math.max.apply(null, hours.concat([1]));
    return '<div class="pg-bars hours">' + hours.map(function (v, i) {
      return '<div class="pg-bar' + (i === peak ? ' peak' : '') + '" title="' + HOURS(i) + ': ' + v + '"><i style="height:' + Math.round((v / max) * 100) + '%"></i></div>';
    }).join('') + '</div><div class="pg-axis"><span>00</span><span>06</span><span>12</span><span>18</span><span>23</span></div>';
  }

  function eventHtml(e, allowAck) {
    var sev = SEV[e.sev] || SEV[1];
    return '<div class="pg-ev ' + sev[1] + (e.ack ? ' acked' : '') + '" data-ev="' + esc(e.id) + '">' +
      '<div class="pg-ev-top"><b>' + esc(e.icon) + ' ' + esc(e.label) + (e.count > 1 ? ' &times;' + esc(e.count) : '') + '</b><span>' + pill(sev[0], e.sev >= 3 ? 'bad' : e.sev === 2 ? 'warn' : '') + '</span></div>' +
      (e.chat ? '<div class="pg-sub">' + (e.dir === 'out' ? 'Sent to ' : e.dir === 'in' ? 'From ' : 'With ') + esc(e.chat.name || e.chat) + '</div>' : '') +
      (e.snippet ? '<div class="pg-ev-snip">' + esc(e.snippet) + '</div>' : '') +
      (e.detail ? '<div class="pg-sub">' + esc(e.detail) + '</div>' : '') +
      (e.advice ? '<div class="pg-ev-advice">' + esc(e.advice) + '</div>' : '') +
      '<div class="pg-ev-foot"><span>' + esc(ago(e.lastTs || e.ts)) + '</span>' + (allowAck && !e.ack ? '<button class="btn btn-sm" data-ack="' + esc(e.id) + '">Mark reviewed</button>' : e.ack ? '<span>Reviewed</span>' : '') + '</div></div>';
  }

  function tabSummary(d) {
    var r = d.report; var t = r.totals;
    var cats = Object.keys(r.byCategory).sort(function (a, b) { return r.byCategory[b] - r.byCategory[a]; });
    return '<div class="pg-stats">' +
      [['Messages', t.sent + t.recv], ['Sent', t.sent], ['Received', t.recv], ['Flagged', t.flags], ['Late night', t.late], ['Active days', t.activeDays], ['New contacts', r.newContacts]]
        .map(function (x) { return '<div class="pg-stat"><div class="k">' + x[0] + '</div><div class="v">' + num(x[1]) + '</div></div>'; }).join('') + '</div>' +
      '<div class="pg-panel"><div class="pg-panel-head"><h4>Activity, last ' + esc(r.days) + ' days</h4><select class="input" id="pgDays" style="width:auto">' +
      [1, 7, 14, 30].map(function (n) { return '<option value="' + n + '"' + (n === r.days ? ' selected' : '') + '>' + (n === 1 ? 'Today' : n + ' days') + '</option>'; }).join('') + '</select></div>' +
      bars(r.series) + '</div>' +
      '<div class="pg-two-col"><div class="pg-panel"><h4>Busiest hours' + (r.peakHour != null ? ' (peak ' + HOURS(r.peakHour) + ')' : '') + '</h4>' + hourBars(r.hours, r.peakHour) + '</div>' +
      '<div class="pg-panel"><h4>What was flagged</h4>' + (cats.length ? '<ul class="pg-list">' + cats.map(function (k) {
        var c = (d.categories || {})[k] || {}; return '<li><span>' + esc(c.icon || '🛡') + ' ' + esc(c.label || k) + '</span><b>' + num(r.byCategory[k]) + '</b></li>'; }).join('') + '</ul>' : '<div class="pg-sub">Nothing flagged in this period.</div>') + '</div></div>' +
      '<div class="pg-panel"><h4>Who they talk to most</h4>' + (r.top.length ? '<ul class="pg-list">' + r.top.map(function (c) {
        return '<li><span>' + esc(c.name) + (c.number && c.name !== '+' + c.number ? ' <span class="pg-sub">+' + esc(c.number) + '</span>' : '') + '</span><span>' + (c.isNew ? pill('New', 'warn') + ' ' : '') + (c.trusted ? pill('Trusted', 'ok') + ' ' : '') + '<b>' + num(c.count) + '</b></span></li>'; }).join('') + '</ul>' : '<div class="pg-sub">No conversations yet.</div>') + '</div>';
  }

  function tabAlerts(events) {
    return '<div class="pg-panel"><div class="pg-panel-head"><h4>Alerts</h4><div><label class="pg-check" style="display:inline-flex;margin:0 12px 0 0"><input type="checkbox" id="pgUnacked" /> <span>Only unreviewed</span></label><button class="btn btn-sm" id="pgAckAll">Mark all reviewed</button></div></div>' +
      '<div id="pgEvents">' + (events.length ? events.map(function (e) { return eventHtml(e, true); }).join('') : '<div class="pg-sub">No alerts. That is good news.</div>') + '</div></div>';
  }

  function tabChats(d) {
    if (d.child.cfg.visibility !== 'full') {
      return '<div class="pg-panel"><h4>Conversations are private</h4><p class="pg-sub" style="font-size:13.5px">You currently see statistics and flagged messages only. If you decide you need to read conversations, switch visibility to Full in Settings. Your child gets a notice when you do.</p></div>';
    }
    return '<div class="pg-panel"><h4>Conversations</h4><div class="pg-chat"><div class="pg-chat-list" id="pgChats"><div class="pg-sub" style="padding:12px">Loading…</div></div><div class="pg-msgs" id="pgMsgs"><div class="pg-sub">Pick a chat.</div></div></div></div>';
  }

  function sel(id, val, opts) {
    return '<select class="input" id="' + id + '">' + opts.map(function (o) { return '<option value="' + esc(o[0]) + '"' + (String(o[0]) === String(val) ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('') + '</select>';
  }
  function hourOpts() { var a = []; for (var h = 0; h < 24; h++) a.push([h, HOURS(h)]); return a; }

  function tabSettings(d) {
    var c = d.child.cfg;
    return '<div class="pg-panel pg-set"><h4>Settings for ' + esc(d.child.name) + '</h4>' +
      '<div class="row"><div class="field"><label>Name</label><input class="input" id="sName" maxlength="40" value="' + esc(c.childName) + '" /></div>' +
      '<div class="field"><label>Age group</label>' + sel('sAge', c.ageBand, [['under13', 'Under 13'], ['13-15', '13 to 15'], ['16-17', '16 to 17']]) + '</div></div>' +
      '<div class="row"><div class="field"><label>Sensitivity</label>' + sel('sSens', c.sensitivity, [['relaxed', 'Relaxed (serious things only)'], ['balanced', 'Balanced'], ['strict', 'Strict (more flags, more false alarms)']]) + '</div>' +
      '<div class="field"><label>Alert me for</label>' + sel('sMin', c.minSeverity, [[1, 'Everything'], [2, 'Concerning and serious'], [3, 'Serious only']]) + '</div></div>' +
      '<div class="row"><div class="field"><label>Quiet hours start</label>' + sel('sQs', c.quietStart, hourOpts()) + '</div><div class="field"><label>Quiet hours end</label>' + sel('sQe', c.quietEnd, hourOpts()) + '</div></div>' +
      '<div class="row"><div class="field"><label>Summary</label>' + sel('sDig', c.digest, [['daily', 'Daily'], ['weekly', 'Weekly'], ['off', 'Off']]) + '</div><div class="field"><label>Summary time</label>' + sel('sDigH', c.digestHour, hourOpts()) + '</div></div>' +
      '<div class="field"><label>Trusted numbers (never flagged as new contacts)</label><textarea class="input" id="sTrusted" rows="2" placeholder="One per line, with country code">' + esc((c.trusted || []).join('\n')) + '</textarea></div>' +
      '<div class="field"><label>Words to watch for</label><textarea class="input" id="sKeys" rows="2" placeholder="One per line, e.g. a nickname or a game">' + esc((c.keywords || []).join('\n')) + '</textarea></div>' +
      '<label class="pg-check"><input type="checkbox" id="sEmail"' + (c.email ? ' checked' : '') + ' /> <span>Email me the summaries and serious alerts</span></label>' +
      '<label class="pg-check"><input type="checkbox" id="sSnip"' + (c.snippets ? ' checked' : '') + ' /> <span>Show the flagged message text in alerts (off shows only the category)</span></label>' +
      '<label class="pg-check"><input type="checkbox" id="sNotice"' + (c.childNotice ? ' checked' : '') + ' /> <span>Tell my child Parental Guide is on (a note in their own &quot;Message yourself&quot; chat). Recommended.</span></label>' +
      '<div class="field" style="margin-top:12px"><label>Visibility</label>' + sel('sVis', c.visibility, [['alerts', 'Summary and flagged messages only (default)'], ['full', 'Full: I can read conversations']]) + '</div>' +
      '<button class="btn btn-primary" id="sSave">Save settings</button></div>' +
      '<div class="pg-panel"><h4>Device</h4><p class="pg-sub" style="font-size:13.5px">Linked ' + esc(new Date(d.child.createdAt).toLocaleDateString()) + (d.bot.running ? ' &middot; monitor running' : ' &middot; monitor stopped') + (d.bot.suspendedReason ? ' &middot; ' + esc(d.bot.suspendedReason) : '') + '</p>' +
      '<button class="btn btn-sm" id="pgReconnect">Reconnect</button> <a class="btn btn-sm" href="/api/parental/children/' + encodeURIComponent(d.child.botId) + '/export">Download all data</a></div>' +
      '<div class="pg-panel pg-danger"><h4>Stop monitoring</h4><p class="pg-sub" style="font-size:13.5px">Unlinks your child\'s number and permanently deletes everything collected: alerts, statistics and chat history.</p><button class="btn btn-sm btn-danger" id="pgRemove">Stop and delete data</button></div>';
  }

  async function detail(id, tab, days) {
    var d;
    try { d = await api('/api/parental/children/' + encodeURIComponent(id) + '?days=' + (days || 7)); }
    catch (e) { view().innerHTML = '<div class="app"><div class="wrap pg-page"><a class="pg-crumb" href="#/parental">&larr; Parental Guide</a><div class="pg-note bad">' + esc(e.message) + '</div></div></div>'; return; }
    var c = d.child; var st = STATE[c.status.state] || ['Unknown', 'warn']; var rk = RISK[c.risk] || RISK.low;
    tab = tab || 'summary';
    var tabs = [['summary', 'Summary'], ['alerts', 'Alerts' + (c.unacked ? ' (' + c.unacked + ')' : '')], ['chats', 'Conversations'], ['settings', 'Settings']];
    var body = tab === 'alerts' ? tabAlerts(d.events) : tab === 'chats' ? tabChats(d) : tab === 'settings' ? tabSettings(d) : tabSummary(d);
    view().innerHTML = '<div class="app"><div class="wrap pg-page"><a class="pg-crumb" href="#/parental">&larr; Parental Guide</a>' +
      '<div class="pg-hero"><div><h1>' + esc(c.name) + '</h1><p>' + pill(st[0], st[1]) + ' ' + pill(rk[0], rk[1]) + ' <span class="pg-sub">' + (c.status.lastSeenAt ? 'last seen ' + esc(ago(c.status.lastSeenAt)) : 'not seen yet') + '</span></p></div></div>' +
      (c.status.state === 'unlinked' ? '<div class="pg-note bad" style="margin-bottom:14px">The device was unlinked from your child\'s phone. Ask them why, then add them again from the Parental Guide page.</div>' : '') +
      (c.status.learning ? '<div class="pg-note warn" style="margin-bottom:14px">Still learning who your child normally talks to. Alerts for new contacts start after ' + esc(new Date(c.status.learningUntil).toLocaleString()) + '.</div>' : '') +
      '<div class="pg-tabs">' + tabs.map(function (t) { return '<button data-tab="' + t[0] + '"' + (t[0] === tab ? ' class="on"' : '') + '>' + esc(t[1]) + '</button>'; }).join('') + '</div>' +
      '<div id="pgBody">' + body + '</div></div></div>';

    var again = function (t, dd) { return detail(id, t || tab, dd || days); };
    view().querySelectorAll('[data-tab]').forEach(function (b) { b.onclick = function () { again(b.dataset.tab); }; });
    var daysSel = document.getElementById('pgDays');
    if (daysSel) daysSel.onchange = function () { again('summary', parseInt(daysSel.value, 10)); };

    if (tab === 'alerts') wireAlerts(id, d, again);
    if (tab === 'chats' && c.cfg.visibility === 'full') wireChats(id);
    if (tab === 'settings') wireSettings(id, d, again);
  }

  function wireAlerts(id, d, again) {
    var host = document.getElementById('pgEvents');
    function bind() {
      host.querySelectorAll('[data-ack]').forEach(function (b) {
        b.onclick = async function () {
          try { await api('/api/parental/children/' + encodeURIComponent(id) + '/ack', { method: 'POST', body: { id: b.dataset.ack } }); again('alerts'); } catch (e) { toast(e.message, 'err'); }
        };
      });
    }
    bind();
    document.getElementById('pgAckAll').onclick = async function () {
      try { await api('/api/parental/children/' + encodeURIComponent(id) + '/ack', { method: 'POST', body: { id: 'all' } }); toast('All alerts marked as reviewed', 'ok'); again('alerts'); } catch (e) { toast(e.message, 'err'); }
    };
    document.getElementById('pgUnacked').onchange = async function (ev) {
      try {
        var r = await api('/api/parental/children/' + encodeURIComponent(id) + '/events?limit=100' + (ev.target.checked ? '&unacked=1' : ''));
        host.innerHTML = r.events.length ? r.events.map(function (e) { return eventHtml(e, true); }).join('') : '<div class="pg-sub">Nothing to show.</div>';
        bind();
      } catch (e) { toast(e.message, 'err'); }
    };
  }

  async function wireChats(id) {
    var list = document.getElementById('pgChats'); var msgs = document.getElementById('pgMsgs');
    try {
      var r = await api('/api/parental/children/' + encodeURIComponent(id) + '/conversations');
      var chats = r.chats || [];
      list.innerHTML = chats.length ? chats.map(function (c) { return '<button data-jid="' + esc(c.jid) + '"><b>' + esc(c.name) + '</b><small>' + esc(c.lastText || '') + '</small></button>'; }).join('') : '<div class="pg-sub" style="padding:12px">No chats yet.</div>';
      list.querySelectorAll('[data-jid]').forEach(function (b) {
        b.onclick = async function () {
          list.querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x === b); });
          msgs.innerHTML = '<div class="pg-sub">Loading…</div>';
          try {
            var m = await api('/api/parental/children/' + encodeURIComponent(id) + '/conversations?jid=' + encodeURIComponent(b.dataset.jid) + '&limit=100');
            var items = (m.conversation && m.conversation.messages) || [];
            msgs.innerHTML = items.length ? items.map(function (e) {
              return '<div class="pg-msg' + (e.fromMe ? ' me' : '') + '">' + (e.fromMe ? '' : '<b>' + esc(e.senderName || '') + '</b> ') + esc(e.text || '[media]') + (e.deleted ? ' <i>(deleted)</i>' : '') + '<small>' + esc(new Date(e.ts).toLocaleString()) + '</small></div>';
            }).join('') : '<div class="pg-sub">No messages.</div>';
            msgs.scrollTop = msgs.scrollHeight;
          } catch (e) { msgs.innerHTML = '<div class="pg-note bad">' + esc(e.message) + '</div>'; }
        };
      });
    } catch (e) { list.innerHTML = '<div class="pg-note bad">' + esc(e.message) + '</div>'; }
  }

  function wireSettings(id, d, again) {
    var g = function (x) { return document.getElementById(x); };
    var base = '/api/parental/children/' + encodeURIComponent(id);
    g('sSave').onclick = async function () {
      var vis = g('sVis').value;
      if (vis === 'full' && d.child.cfg.visibility !== 'full' && !confirm('Full visibility lets you read this child\'s conversations. Your child will be told. Continue?')) return;
      var body = {
        childName: g('sName').value, ageBand: g('sAge').value, sensitivity: g('sSens').value, minSeverity: parseInt(g('sMin').value, 10),
        quietStart: parseInt(g('sQs').value, 10), quietEnd: parseInt(g('sQe').value, 10), digest: g('sDig').value, digestHour: parseInt(g('sDigH').value, 10),
        trusted: g('sTrusted').value, keywords: g('sKeys').value, email: g('sEmail').checked, snippets: g('sSnip').checked, childNotice: g('sNotice').checked,
        visibility: vis, tzOffsetMin: tzOffset(),
      };
      try { await api(base + '/settings', { method: 'PUT', body: body }); toast('Settings saved', 'ok'); again('settings'); } catch (e) { toast(e.message, 'err'); }
    };
    g('pgReconnect').onclick = async function () {
      try { await api(base + '/reconnect', { method: 'POST' }); toast('Reconnecting…', 'ok'); setTimeout(function () { again('settings'); }, 2500); } catch (e) { toast(e.message, 'err'); }
    };
    g('pgRemove').onclick = async function () {
      if (!confirm('Stop monitoring ' + d.child.name + ' and permanently delete everything collected? This cannot be undone.')) return;
      try { await api(base, { method: 'DELETE' }); toast('Parental Guide removed', 'ok'); location.hash = '#/parental'; } catch (e) { toast(e.message, 'err'); }
    };
  }

  /* Route entry point: #/parental or #/parental?child=<botId>&tab=alerts */
  async function render() {
    cleanup();
    if (typeof state !== 'undefined' && !state.user) { location.hash = '#/login'; return; }
    var q = QS();
    if (q.child) {
      await detail(q.child, q.tab, parseInt(q.days, 10) || 7);
      cur.timer = setInterval(function () {
        var h = QS();
        if (location.hash.indexOf('#/parental') !== 0 || !h.child) return cleanup();
        // refresh quietly only when the parent is just reading the summary
        var onTab = document.querySelector('.pg-tabs .on'); if (onTab && (onTab.dataset.tab === 'settings' || onTab.dataset.tab === 'chats')) return;
        if (!document.activeElement || document.activeElement === document.body) detail(h.child, document.querySelector('.pg-tabs .on') ? document.querySelector('.pg-tabs .on').dataset.tab : 'summary', parseInt((document.getElementById('pgDays') || {}).value, 10) || 7);
      }, 60000);
    } else {
      await overview();
      cur.timer = setInterval(function () {
        if (location.hash.indexOf('#/parental') !== 0 || QS().child) return cleanup();
        if (!document.getElementById('modalBack') || !document.getElementById('modalBack').classList.contains('show')) overview();
      }, 30000);
    }
  }

  window.LBPG = { render: render, cleanup: cleanup, mountToggle: mountToggle, linkPanel: linkPanel, _esc: esc, _helpers: { pill: pill, SEV: SEV, STATE: STATE, RISK: RISK, num: num, pad: pad, ago: ago, tzOffset: tzOffset } };
})();
