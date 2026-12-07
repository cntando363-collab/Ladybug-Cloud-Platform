/* Ladybug Cloud - Business Guard.
 *
 *   LBBG.render()   the #/business page: company lines, response times, lead board, alerts, settings
 *   LBBG.cleanup()  stop timers and any pairing job
 *
 * Talks to /api/bizguard/*. Loaded after app.js and parental.js (it reuses their helpers and styles).
 * See BUSINESS_GUARD.md for what the feature does and does not do.
 */
(function () {
  'use strict';

  var H = (window.LBPG && window.LBPG._helpers) || {};
  var esc = window.esc || function (s) { return String(s == null ? '' : s); };
  var api = function () { return window.api.apply(null, arguments); };
  var toast = function (m, k) { if (window.toast) window.toast(m, k); };
  var num = H.num || function (n) { return Number(n || 0).toLocaleString('en-US'); };
  var pad = function (n) { return String(n).padStart(2, '0'); };
  var ago = H.ago || function () { return ''; };
  var tzOffset = function () { return -new Date().getTimezoneOffset(); };
  var pill = function (label, tone) { return '<span class="pg-pill ' + (tone || '') + '">' + esc(label) + '</span>'; };
  var view = function () { return document.getElementById('view'); };
  var q = function (id) { return document.getElementById(id); };
  var QS = function () { var s = (location.hash.split('?')[1] || ''); var o = {}; s.split('&').forEach(function (p) { if (p) { var kv = p.split('='); o[kv[0]] = decodeURIComponent(kv[1] || ''); } }); return o; };
  var SEV = { 3: ['serious', 'sev3'], 2: ['concerning', 'sev2'], 1: ['heads-up', 'sev1'] };
  var STATE = { watching: ['Watching', 'ok'], offline: ['Offline', 'warn'], unlinked: ['Unlinked', 'bad'], waiting: ['Waiting for first connection', 'warn'] };
  var RISK = { high: ['Needs attention', 'bad'], medium: ['Worth a look', 'warn'], low: ['All calm', 'ok'] };
  var HOURS = function (h) { return pad(h) + ':00'; };
  var DAYS = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [0, 'Sun']];
  var fmtCode = function (c) { var x = String(c || '').replace(/[^A-Za-z0-9]/g, ''); return x.length === 8 ? x.slice(0, 4) + '-' + x.slice(4) : x; };
  var mins = function (m) { return m == null ? '-' : m < 60 ? m + ' min' : (Math.round(m / 6) / 10) + ' h'; };

  var cur = { timer: null, panel: null };
  function cleanup() {
    if (cur.timer) { clearInterval(cur.timer); cur.timer = null; }
    if (cur.panel) { cur.panel.destroy(); cur.panel = null; }
  }

  /* ------------------------------------------------------------------ link a company line */

  function linkPanel(el, opts) {
    opts = opts || {};
    var timer = null; var job = null; var dead = false;
    function stop() { clearInterval(timer); timer = null; }
    function destroy() { dead = true; stop(); if (job) { api('/api/bizguard/pair/' + job, { method: 'DELETE' }).catch(function () {}); job = null; } }

    async function draw() {
      var st;
      try { st = await api('/api/bizguard'); } catch (e) { el.innerHTML = '<div class="pg-note bad">' + esc(e.message) + '</div>'; return; }
      if (dead) return;
      var p = st.info;
      if (st.needPass) {
        el.innerHTML = '<div class="pg-pitch"><h4>🏢 Business Guard</h4><p>Know which customers are waiting, how fast your team replies, and when someone shares a card number or a supplier asks for new bank details. <b>$' + esc(p.priceUsd) + ' per ' + esc(p.days) + ' days</b>, covers up to ' + esc(p.lines) + ' company lines.</p><a class="btn btn-primary" href="#/pay?buy=bizguard" id="bgBuy">Get Business Guard</a></div>';
        var buy = el.querySelector('#bgBuy'); if (buy) buy.addEventListener('click', function () { if (opts.onNavigate) opts.onNavigate(); });
        return;
      }
      if (!st.canLink) { el.innerHTML = '<div class="pg-note warn">' + esc(st.reason) + '</div>'; return; }
      el.innerHTML = '<div class="pg-form">' +
        '<div class="pg-two" style="grid-template-columns:1fr 1fr"><div class="field"><label>Business name</label><input class="input" id="bgBiz" maxlength="60" placeholder="e.g. Acme Furniture" autocomplete="off" /></div>' +
        '<div class="field"><label>Line name</label><input class="input" id="bgLine" maxlength="40" placeholder="e.g. Sales line" autocomplete="off" /></div></div>' +
        '<div class="field"><label>Your name (authorising owner or manager)</label><input class="input" id="bgAuth" maxlength="60" autocomplete="off" /></div>' +
        '<div class="field"><label>Company line WhatsApp number</label><input class="input" id="bgPhone" inputmode="numeric" placeholder="With country code, e.g. 263771234567" autocomplete="off" /></div>' +
        '<div class="pg-what"><b>What Business Guard does</b><ul><li>Shows who is waiting for a reply, average reply time, and quotes that need a follow-up.</li><li>Alerts you to card numbers, OTPs and passwords in chat, supplier-fraud patterns, abuse, complaints and legal threats.</li><li>Sends you a daily or weekly summary.</li></ul>' +
        '<b>What it never does</b><ul><li>It cannot send, read-receipt or change anything on the phone.</li><li>It does not show you a mirror of every chat. You see statistics and flagged snippets, with card numbers and codes masked.</li><li>The line gets a one-time notice and it shows under <b>Linked devices</b> on the phone. Never use it on a personal phone.</li></ul></div>' +
        '<label class="pg-check"><input type="checkbox" id="bgOwner" /> <span>This is my business\'s own line and I am authorised to monitor it.</span></label>' +
        '<label class="pg-check"><input type="checkbox" id="bgStaff" /> <span>The people who use this line have been told it is monitored. I am responsible for having a lawful basis where we operate.</span></label>' +
        '<div class="pg-actions"><button class="btn btn-primary" id="bgGo">Get pairing code</button></div><div id="bgOut" class="pg-out"></div></div>';
      q('bgGo').onclick = start;
    }

    async function start() {
      var out = q('bgOut'); var btn = q('bgGo');
      var bad = function (m) { out.innerHTML = '<div class="pg-note bad">' + esc(m) + '</div>'; };
      var biz = q('bgBiz').value.trim(); var lineName = q('bgLine').value.trim(); var auth = q('bgAuth').value.trim();
      var phone = q('bgPhone').value.replace(/[^0-9]/g, '');
      var owner = q('bgOwner').checked; var staff = q('bgStaff').checked;
      if (!biz) return bad('Enter your business name.');
      if (phone.length < 7) return bad('Enter a valid number with country code, digits only.');
      if (!owner) return bad('Confirm that this is your business\'s line.');
      if (!staff) return bad('Confirm that the people using this line know it is monitored.');
      btn.disabled = true; out.innerHTML = '<div class="pg-note">Contacting WhatsApp…</div>';
      try {
        var r = await api('/api/bizguard/pair', { method: 'POST', body: { phone: phone } });
        job = r.job.id; show(r.job, out);
        timer = setInterval(async function () {
          try {
            var x = await api('/api/bizguard/pair/' + job); var j = x.job;
            if (j.status === 'ready') {
              stop(); out.innerHTML = '<div class="pg-note">Linked. Setting up monitoring…</div>';
              var res = await api('/api/bizguard/link', { method: 'POST', body: { jobId: job, businessName: biz, lineName: lineName || biz, authoriserName: auth, isOwner: true, staffInformed: true, tzOffsetMin: tzOffset() } });
              job = null; toast('Business Guard is on for ' + (lineName || biz), 'ok');
              if (opts.onDone) opts.onDone(res); else location.hash = '#/business?line=' + encodeURIComponent(res.line.botId);
            } else if (j.status === 'error') { stop(); btn.disabled = false; bad(j.message || 'Pairing failed.'); }
            else show(j, out);
          } catch (e) { stop(); btn.disabled = false; bad(e.message); }
        }, 3000);
      } catch (e) { btn.disabled = false; bad(e.message); }
    }

    function show(j, out) {
      if (j.status === 'code' && j.code) {
        out.innerHTML = '<div class="pg-code"><div class="pg-code-n">' + esc(fmtCode(j.code)) + '</div><ol><li>On the <b>company phone</b>, open WhatsApp</li><li><b>Settings</b>, then <b>Linked devices</b>, then <b>Link a device</b></li><li>Choose <b>Link with phone number instead</b> and type this code</li></ol><div class="pg-wait">Waiting for the phone…</div></div>';
      } else out.innerHTML = '<div class="pg-note">' + esc(j.message || 'Starting…') + '</div>';
    }
    draw();
    return { destroy: destroy };
  }

  /* ------------------------------------------------------------------ overview */

  function lineCard(c) {
    var st = STATE[c.status.state] || ['Unknown', 'warn']; var rk = RISK[c.risk] || RISK.low; var t = c.today;
    return '<div class="pg-card risk-' + esc(c.risk) + '"><div class="pg-card-head"><div><h3>' + esc(c.name) + '</h3><div class="pg-sub">' + esc(c.businessName) + ' &middot; ' + (c.status.lastSeenAt ? 'last seen ' + esc(ago(c.status.lastSeenAt)) : 'not seen yet') + '</div></div>' +
      '<div style="display:flex;flex-direction:column;gap:4px;align-items:flex-end">' + pill(st[0], st[1]) + pill(rk[0], rk[1]) + '</div></div>' +
      '<div class="pg-mini"><div><b>' + num(t.recv) + '</b><span>received</span></div><div><b>' + num(t.sent) + '</b><span>sent</span></div><div><b>' + num(c.open.count) + '</b><span>waiting</span></div><div><b>' + num(c.unacked) + '</b><span>to review</span></div></div>' +
      (c.open.overdue ? '<div class="pg-learning">' + esc(c.open.overdue) + ' customer' + (c.open.overdue === 1 ? ' is' : 's are') + ' past your reply target.</div>' : '') +
      '<a class="btn btn-primary btn-sm" href="#/business?line=' + encodeURIComponent(c.botId) + '">Open</a></div>';
  }

  function passBar(st) {
    var p = st.pass || {}; var i = st.info || {};
    if (p.active) return '<div class="pg-passbar"><span>' + pill('Pass active', 'ok') + ' &nbsp;' + esc(p.daysLeft) + ' day' + (p.daysLeft === 1 ? '' : 's') + ' left &middot; ' + st.lines.length + ' of ' + esc(p.lines || i.lines) + ' lines linked</span><a class="btn btn-sm" href="#/pay?buy=bizguard">Renew</a></div>';
    return '<div class="pg-passbar"><span>' + pill('No active pass', 'warn') + ' &nbsp;$' + esc(i.priceUsd) + ' per ' + esc(i.days) + ' days, up to ' + esc(i.lines) + ' lines.</span><a class="btn btn-sm btn-primary" href="#/pay?buy=bizguard">Get Business Guard</a></div>';
  }

  function openLinkModal(refresh) {
    if (!window.openModal) return;
    window.openModal('<h3>Add a business line</h3><p class="sub">Link a company-owned WhatsApp number in read-only mode.</p><div id="bgHost"></div><div class="modal-actions"><button class="btn" id="bgClose">Close</button></div>');
    var close = function () { if (cur.panel) { cur.panel.destroy(); cur.panel = null; } window.closeModal(); };
    cur.panel = linkPanel(q('bgHost'), { onDone: function () { close(); refresh(); }, onNavigate: close });
    q('bgClose').onclick = close;
  }

  async function overview() {
    var st;
    try { st = await api('/api/bizguard'); } catch (e) { view().innerHTML = '<div class="wrap pg-page"><div class="pg-note bad">' + esc(e.message) + '</div></div>'; return; }
    var lines = st.lines || [];
    view().innerHTML = '<div class="app"><div class="wrap pg-page"><div class="pg-hero"><div><h1>🏢 Business Guard</h1><p>Watch your company WhatsApp lines for the two things that cost money: customers who are left waiting, and data or fraud problems. Read-only, transparent to your team, no chat mirror.</p></div><button class="btn btn-primary" id="bgAdd">Add a business line</button></div>' +
      passBar(st) +
      (lines.length ? '<div class="pg-grid">' + lines.map(lineCard).join('') + '</div>' :
        '<div class="pg-empty"><h3>No business line linked yet</h3><p>Link the company phone with it in your hand. It shows under Linked devices, the line gets a notice, and it can never send or change anything.</p><button class="btn btn-primary" id="bgAdd2">Add a business line</button></div>') +
      '<p class="pg-sub" style="margin-top:20px">Business Guard is a safety net, not a guarantee. It matches words and patterns, so it will miss slang, other languages and images. Staff-monitoring law differs by country: tell your team and make sure you have a lawful basis.</p></div></div>';
    var add = function () { openLinkModal(overview); };
    ['bgAdd', 'bgAdd2'].forEach(function (id) { var b = q(id); if (b) b.onclick = add; });
  }

  /* ------------------------------------------------------------------ one line */

  function bars(series) {
    var max = Math.max.apply(null, series.map(function (d) { return d.sent + d.recv; }).concat([1]));
    return '<div class="pg-bars">' + series.map(function (d) {
      var t = d.sent + d.recv; var h = Math.round((t / max) * 100); var f = d.missed ? Math.max(6, Math.round((d.missed / max) * 100)) : 0;
      return '<div class="pg-bar" title="' + esc(d.day + ': ' + t + ' messages' + (d.missed ? ', ' + d.missed + ' waited too long' : '')) + '">' + (f ? '<i class="flag" style="height:' + f + '%"></i>' : '') + '<i style="height:' + h + '%"></i></div>';
    }).join('') + '</div><div class="pg-axis"><span>' + esc((series[0] || {}).day || '') + '</span><span>' + esc((series[series.length - 1] || {}).day || '') + '</span></div>';
  }
  function hourBars(hours, peak) {
    var max = Math.max.apply(null, hours.concat([1]));
    return '<div class="pg-bars hours">' + hours.map(function (v, i) { return '<div class="pg-bar' + (i === peak ? ' peak' : '') + '" title="' + HOURS(i) + ': ' + v + '"><i style="height:' + Math.round((v / max) * 100) + '%"></i></div>'; }).join('') + '</div><div class="pg-axis"><span>00</span><span>06</span><span>12</span><span>18</span><span>23</span></div>';
  }

  function eventHtml(e) {
    var sev = SEV[e.sev] || SEV[1];
    return '<div class="pg-ev ' + sev[1] + (e.ack ? ' acked' : '') + '"><div class="pg-ev-top"><b>' + esc(e.icon) + ' ' + esc(e.label) + (e.count > 1 ? ' &times;' + esc(e.count) : '') + '</b>' + pill(sev[0], e.sev >= 3 ? 'bad' : e.sev === 2 ? 'warn' : '') + '</div>' +
      (e.chat ? '<div class="pg-sub">' + (e.dir === 'out' ? 'Your team to ' : e.dir === 'in' ? 'From ' : 'With ') + esc(e.chat.name || e.chat) + '</div>' : '') +
      (e.snippet ? '<div class="pg-ev-snip">' + esc(e.snippet) + '</div>' : '') + (e.detail ? '<div class="pg-sub">' + esc(e.detail) + '</div>' : '') +
      (e.advice ? '<div class="pg-ev-advice">' + esc(e.advice) + '</div>' : '') +
      '<div class="pg-ev-foot"><span>' + esc(ago(e.lastTs || e.ts)) + '</span>' + (!e.ack ? '<button class="btn btn-sm" data-ack="' + esc(e.id) + '">Mark reviewed</button>' : '<span>Reviewed</span>') + '</div></div>';
  }

  function kpi(k, v, tone) { return '<div class="pg-stat"><div class="k">' + esc(k) + '</div><div class="v"' + (tone ? ' style="color:var(--' + tone + ')"' : '') + '>' + v + '</div></div>'; }

  function tabOverview(d) {
    var r = d.report; var t = r.totals; var rs = r.response;
    var cats = Object.keys(r.byCategory).sort(function (a, b) { return r.byCategory[b] - r.byCategory[a]; });
    var pct = rs.withinTargetPct;
    return '<div class="pg-stats">' +
      kpi('Avg first reply', esc(mins(rs.avgReplyMin))) +
      kpi('Within ' + rs.targetMin + ' min', pct == null ? '-' : pct + '%', pct == null ? '' : pct >= 80 ? 'ok' : pct >= 50 ? 'warn' : 'danger') +
      kpi('Sales enquiries', num(t.leads)) + kpi('Waited too long', num(t.missed), t.missed ? 'danger' : '') + kpi('Quotes sent', num(t.quotes)) +
      kpi('New chats', num(t.newChats)) + kpi('Flagged', num(t.flags), t.flags ? 'warn' : '') + '</div>' +
      '<div class="pg-panel"><div class="pg-panel-head"><h4>Messages, last ' + esc(r.days) + ' days <span class="pg-sub">(red = customers who waited too long)</span></h4><select class="input" id="bgDays" style="width:auto">' +
      [1, 7, 14, 30].map(function (n) { return '<option value="' + n + '"' + (n === r.days ? ' selected' : '') + '>' + (n === 1 ? 'Today' : n + ' days') + '</option>'; }).join('') + '</select></div>' + bars(r.series) + '</div>' +
      '<div class="pg-two-col"><div class="pg-panel"><h4>When customers write' + (r.peakHour != null ? ' (peak ' + HOURS(r.peakHour) + ')' : '') + '</h4>' + hourBars(r.hours, r.peakHour) + '</div>' +
      '<div class="pg-panel"><h4>What was flagged</h4>' + (cats.length ? '<ul class="pg-list">' + cats.map(function (k) { var c = (d.categories || {})[k] || {}; return '<li><span>' + esc(c.icon || '🛡') + ' ' + esc(c.label || k) + '</span><b>' + num(r.byCategory[k]) + '</b></li>'; }).join('') + '</ul>' : '<div class="pg-sub">Nothing flagged in this period.</div>') + '</div></div>' +
      '<div class="pg-panel"><h4>Busiest chats</h4>' + (r.top.length ? '<ul class="pg-list">' + r.top.map(function (c) { return '<li><span>' + esc(c.name) + (c.number && c.name !== '+' + c.number ? ' <span class="pg-sub">+' + esc(c.number) + '</span>' : '') + '</span><span>' + (c.lead ? pill('Sales', 'warn') + ' ' : '') + '<b>' + num(c.count) + '</b></span></li>'; }).join('') + '</ul>' : '<div class="pg-sub">No conversations yet.</div>') + '</div>';
  }

  function tabLeads(d) {
    var b = d.report.leadBoard; var target = d.report.response.targetMin;
    var open = b.open.length ? '<ul class="pg-list">' + b.open.map(function (o) {
      return '<li><span><b>' + esc(o.name) + '</b> <span class="pg-sub">+' + esc(o.number) + '</span>' + (o.lead ? ' ' + pill('Sales enquiry', 'warn') : '') + '</span><span>' + pill('waiting ' + mins(o.waitMin), o.overdue ? 'bad' : 'ok') + '</span></li>';
    }).join('') + '</ul>' : '<div class="pg-sub">Nobody is waiting. Every customer who wrote has had a reply.</div>';
    var fu = b.followUps.length ? '<ul class="pg-list">' + b.followUps.map(function (f) {
      return '<li><span><b>' + esc(f.name) + '</b> <span class="pg-sub">+' + esc(f.number) + '</span></span><span>' + pill('quoted ' + (f.hoursAgo < 48 ? f.hoursAgo + ' h' : Math.round(f.hoursAgo / 24) + ' days') + ' ago', f.due ? 'warn' : '') + '</span></li>';
    }).join('') + '</ul>' : '<div class="pg-sub">No quotes waiting for an answer.</div>';
    return '<div class="pg-panel"><h4>Waiting for a reply <span class="pg-sub">(target ' + esc(target) + ' min, counted in business hours)</span></h4>' + open + '</div>' +
      '<div class="pg-panel"><h4>Quotes to follow up</h4>' + fu + '</div>';
  }

  function tabAlerts(events) {
    return '<div class="pg-panel"><div class="pg-panel-head"><h4>Alerts</h4><div><label class="pg-check" style="display:inline-flex;margin:0 12px 0 0"><input type="checkbox" id="bgUnacked" /> <span>Only unreviewed</span></label><button class="btn btn-sm" id="bgAckAll">Mark all reviewed</button></div></div><div id="bgEvents">' + (events.length ? events.map(eventHtml).join('') : '<div class="pg-sub">No alerts. That is good news.</div>') + '</div></div>';
  }

  function sel(id, val, opts) { return '<select class="input" id="' + id + '">' + opts.map(function (o) { return '<option value="' + esc(o[0]) + '"' + (String(o[0]) === String(val) ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('') + '</select>'; }
  function hourOpts() { var a = []; for (var h = 0; h < 24; h++) a.push([h, HOURS(h)]); return a; }

  function tabSettings(d) {
    var c = d.line.cfg;
    return '<div class="pg-panel pg-set"><h4>Settings for ' + esc(d.line.name) + '</h4>' +
      '<div class="row"><div class="field"><label>Line name</label><input class="input" id="sLine" maxlength="40" value="' + esc(c.lineName) + '" /></div><div class="field"><label>Business name (shown to the line)</label><input class="input" id="sBiz" maxlength="60" value="' + esc(c.businessName) + '" /></div></div>' +
      '<div class="row"><div class="field"><label>Opens</label>' + sel('sOpen', c.openHour, hourOpts()) + '</div><div class="field"><label>Closes</label>' + sel('sClose', c.closeHour, hourOpts()) + '</div></div>' +
      '<div class="field"><label>Working days</label><div>' + DAYS.map(function (x) { return '<label class="pg-check" style="display:inline-flex;margin-right:14px"><input type="checkbox" data-wd="' + x[0] + '"' + (c.workDays.indexOf(x[0]) >= 0 ? ' checked' : '') + ' /> <span>' + x[1] + '</span></label>'; }).join('') + '</div></div>' +
      '<div class="row"><div class="field"><label>Reply target</label>' + sel('sSla', c.slaMinutes, [[10, '10 minutes'], [15, '15 minutes'], [30, '30 minutes'], [60, '1 hour'], [120, '2 hours'], [240, '4 hours']]) + '</div>' +
      '<div class="field"><label>Follow up unanswered quotes after</label>' + sel('sFu', c.followUpHours, [[4, '4 hours'], [24, '1 day'], [48, '2 days'], [72, '3 days'], [120, '5 days']]) + '</div></div>' +
      '<div class="row"><div class="field"><label>Sensitivity</label>' + sel('sSens', c.sensitivity, [['relaxed', 'Relaxed (serious things only)'], ['balanced', 'Balanced'], ['strict', 'Strict (more flags, more false alarms)']]) + '</div>' +
      '<div class="field"><label>Alert me for</label>' + sel('sMin', c.minSeverity, [[1, 'Everything'], [2, 'Concerning and serious'], [3, 'Serious only']]) + '</div></div>' +
      '<div class="row"><div class="field"><label>Summary</label>' + sel('sDig', c.digest, [['daily', 'Daily'], ['weekly', 'Weekly (Mondays)'], ['off', 'Off']]) + '</div><div class="field"><label>Summary time</label>' + sel('sDigH', c.digestHour, hourOpts()) + '</div></div>' +
      '<div class="field"><label>Numbers to ignore (owner, suppliers, family: never counted as customers)</label><textarea class="input" id="sIgnore" rows="2" placeholder="One per line, with country code">' + esc((c.ignore || []).join('\n')) + '</textarea></div>' +
      '<div class="field"><label>Words to watch for (competitors, product names)</label><textarea class="input" id="sKeys" rows="2" placeholder="One per line">' + esc((c.keywords || []).join('\n')) + '</textarea></div>' +
      '<label class="pg-check"><input type="checkbox" id="sEmail"' + (c.email ? ' checked' : '') + ' /> <span>Email me the summaries and serious alerts</span></label>' +
      '<label class="pg-check"><input type="checkbox" id="sSnip"' + (c.snippets ? ' checked' : '') + ' /> <span>Show the flagged message text in alerts (card numbers and codes are always masked)</span></label>' +
      '<label class="pg-check"><input type="checkbox" id="sNotice"' + (c.staffNotice ? ' checked' : '') + ' /> <span>Tell the line Business Guard is on (a note in its own &quot;Message yourself&quot; chat). Recommended.</span></label>' +
      '<button class="btn btn-primary" id="sSave" style="margin-top:8px">Save settings</button></div>' +
      '<div class="pg-panel"><h4>Line</h4><p class="pg-sub" style="font-size:13.5px">Linked ' + esc(new Date(d.line.createdAt).toLocaleDateString()) + ' by ' + esc(d.line.consent.authoriser || 'the owner') + (d.bot.running ? ' &middot; monitor running' : ' &middot; monitor stopped') + (d.bot.suspendedReason ? ' &middot; ' + esc(d.bot.suspendedReason) : '') + '</p>' +
      '<button class="btn btn-sm" id="bgReconnect">Reconnect</button> <a class="btn btn-sm" href="/api/bizguard/lines/' + encodeURIComponent(d.line.botId) + '/export">Download all data</a></div>' +
      '<div class="pg-panel pg-danger"><h4>Stop monitoring</h4><p class="pg-sub" style="font-size:13.5px">Unlinks the number and permanently deletes everything collected: alerts, statistics and the lead board.</p><button class="btn btn-sm btn-danger" id="bgRemove">Stop and delete data</button></div>';
  }

  async function detail(id, tab, days) {
    var d;
    try { d = await api('/api/bizguard/lines/' + encodeURIComponent(id) + '?days=' + (days || 7)); }
    catch (e) { view().innerHTML = '<div class="app"><div class="wrap pg-page"><a class="pg-crumb" href="#/business">&larr; Business Guard</a><div class="pg-note bad">' + esc(e.message) + '</div></div></div>'; return; }
    var c = d.line; var st = STATE[c.status.state] || ['Unknown', 'warn']; var rk = RISK[c.risk] || RISK.low;
    tab = tab || 'overview';
    var tabs = [['overview', 'Overview'], ['leads', 'Lead board' + (c.open.count ? ' (' + c.open.count + ')' : '')], ['alerts', 'Alerts' + (c.unacked ? ' (' + c.unacked + ')' : '')], ['settings', 'Settings']];
    var body = tab === 'alerts' ? tabAlerts(d.events) : tab === 'leads' ? tabLeads(d) : tab === 'settings' ? tabSettings(d) : tabOverview(d);
    view().innerHTML = '<div class="app"><div class="wrap pg-page"><a class="pg-crumb" href="#/business">&larr; Business Guard</a>' +
      '<div class="pg-hero"><div><h1>' + esc(c.name) + '</h1><p>' + pill(st[0], st[1]) + ' ' + pill(rk[0], rk[1]) + ' <span class="pg-sub">' + esc(c.businessName) + ' &middot; ' + (c.status.lastSeenAt ? 'last seen ' + esc(ago(c.status.lastSeenAt)) : 'not seen yet') + '</span></p></div></div>' +
      (c.status.state === 'unlinked' ? '<div class="pg-note bad" style="margin-bottom:14px">The line was unlinked from the phone. Messages are not being monitored. Add it again from the Business Guard page.</div>' : '') +
      '<div class="pg-tabs">' + tabs.map(function (t) { return '<button data-tab="' + t[0] + '"' + (t[0] === tab ? ' class="on"' : '') + '>' + esc(t[1]) + '</button>'; }).join('') + '</div><div id="bgBody">' + body + '</div></div></div>';
    var again = function (t, dd) { return detail(id, t || tab, dd || days); };
    view().querySelectorAll('[data-tab]').forEach(function (b) { b.onclick = function () { again(b.dataset.tab); }; });
    var ds = q('bgDays'); if (ds) ds.onchange = function () { again('overview', parseInt(ds.value, 10)); };
    if (tab === 'alerts') wireAlerts(id, again);
    if (tab === 'settings') wireSettings(id, d, again);
  }

  function wireAlerts(id, again) {
    var host = q('bgEvents'); var base = '/api/bizguard/lines/' + encodeURIComponent(id);
    function bind() { host.querySelectorAll('[data-ack]').forEach(function (b) { b.onclick = async function () { try { await api(base + '/ack', { method: 'POST', body: { id: b.dataset.ack } }); again('alerts'); } catch (e) { toast(e.message, 'err'); } }; }); }
    bind();
    q('bgAckAll').onclick = async function () { try { await api(base + '/ack', { method: 'POST', body: { id: 'all' } }); toast('All alerts marked as reviewed', 'ok'); again('alerts'); } catch (e) { toast(e.message, 'err'); } };
    q('bgUnacked').onchange = async function (ev) {
      try { var r = await api(base + '/events?limit=100' + (ev.target.checked ? '&unacked=1' : '')); host.innerHTML = r.events.length ? r.events.map(eventHtml).join('') : '<div class="pg-sub">Nothing to show.</div>'; bind(); } catch (e) { toast(e.message, 'err'); }
    };
  }

  function wireSettings(id, d, again) {
    var base = '/api/bizguard/lines/' + encodeURIComponent(id);
    q('sSave').onclick = async function () {
      var wd = []; view().querySelectorAll('[data-wd]').forEach(function (x) { if (x.checked) wd.push(parseInt(x.dataset.wd, 10)); });
      var body = {
        lineName: q('sLine').value, businessName: q('sBiz').value, openHour: parseInt(q('sOpen').value, 10), closeHour: parseInt(q('sClose').value, 10), workDays: wd,
        slaMinutes: parseInt(q('sSla').value, 10), followUpHours: parseInt(q('sFu').value, 10), sensitivity: q('sSens').value, minSeverity: parseInt(q('sMin').value, 10),
        digest: q('sDig').value, digestHour: parseInt(q('sDigH').value, 10), ignore: q('sIgnore').value, keywords: q('sKeys').value,
        email: q('sEmail').checked, snippets: q('sSnip').checked, staffNotice: q('sNotice').checked, tzOffsetMin: tzOffset(),
      };
      try { await api(base + '/settings', { method: 'PUT', body: body }); toast('Settings saved', 'ok'); again('settings'); } catch (e) { toast(e.message, 'err'); }
    };
    q('bgReconnect').onclick = async function () { try { await api(base + '/reconnect', { method: 'POST' }); toast('Reconnecting…', 'ok'); setTimeout(function () { again('settings'); }, 2500); } catch (e) { toast(e.message, 'err'); } };
    q('bgRemove').onclick = async function () {
      if (!confirm('Stop monitoring ' + d.line.name + ' and permanently delete everything collected? This cannot be undone.')) return;
      try { await api(base, { method: 'DELETE' }); toast('Business Guard removed', 'ok'); location.hash = '#/business'; } catch (e) { toast(e.message, 'err'); }
    };
  }

  /* Route entry point: #/business or #/business?line=<botId>&tab=leads */
  async function render() {
    cleanup();
    if (typeof state !== 'undefined' && !state.user) { location.hash = '#/login'; return; }
    var s = QS();
    if (s.line) {
      await detail(s.line, s.tab, parseInt(s.days, 10) || 7);
      cur.timer = setInterval(function () {
        var h = QS();
        if (location.hash.indexOf('#/business') !== 0 || !h.line) return cleanup();
        var on = document.querySelector('.pg-tabs .on'); var t = on ? on.dataset.tab : 'overview';
        if (t === 'settings') return;
        if (!document.activeElement || document.activeElement === document.body) detail(h.line, t, parseInt((q('bgDays') || {}).value, 10) || 7);
      }, 60000);
    } else {
      await overview();
      cur.timer = setInterval(function () {
        if (location.hash.indexOf('#/business') !== 0 || QS().line) return cleanup();
        var m = q('modalBack'); if (!m || !m.classList.contains('show')) overview();
      }, 30000);
    }
  }

  window.LBBG = { render: render, cleanup: cleanup, linkPanel: linkPanel };
})();
