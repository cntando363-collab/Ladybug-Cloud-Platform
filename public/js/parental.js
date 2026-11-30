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

  window.LBPG = { mountToggle: mountToggle, linkPanel: linkPanel, _esc: esc, _helpers: { pill: pill, SEV: SEV, STATE: STATE, RISK: RISK, num: num, pad: pad, ago: ago, tzOffset: tzOffset } };
})();
