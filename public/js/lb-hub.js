/* Ladybug Cloud - Hub: business profile, feature requests and app rating.
 *
 *   LBHUB.render()        the #/feedback page (tabs: Profile, Ideas, Rate)
 *   LBHUB.openProfile()   "What do you use Ladybug for?" wizard (sheet)
 *   LBHUB.openRate()      quick star rating (sheet)
 *   LBHUB.openIdea()      post a feature request (sheet)
 *   LBHUB.autoPrompt()    first-run onboarding + occasional rating nudge
 *
 * Loaded after app.js so it can use api(), esc(), toast() and `state`.
 */
(function () {
  'use strict';

  var e = window.esc;
  var META = null;
  var USE_HINT = {
    business: 'Run a shop or service over WhatsApp',
    support: 'Answer customers faster, any hour',
    sales: 'Broadcasts, catalogues, follow-ups',
    community: 'Moderate and grow WhatsApp groups',
    resell: 'Host bots for other people',
    fun: 'Games, music, stickers and more',
    personal: 'Handy tools for my own number',
    school: 'Announcements and class / church groups',
    dev: 'Testing bots and the API',
    other: 'Tell us in your own words',
  };
  var GOAL_LABEL = {
    'auto-replies': 'Auto-replies', broadcasts: 'Broadcasts', 'ai-assistant': 'AI assistant', 'group-management': 'Group management',
    orders: 'Taking orders', bookings: 'Bookings', payments: 'Payments', 'music-media': 'Music & media', moderation: 'Moderation',
    analytics: 'Analytics', 'team-inbox': 'Team inbox', api: 'API / webhooks',
  };
  var CAT_LABEL = { whatsapp: 'WhatsApp console', bots: 'Bots & commands', ai: 'AI', admin: 'Admin', billing: 'Billing & plans', android: 'Android app', design: 'Design', other: 'Other' };
  var STATUS_LABEL = { 'new': 'New', planned: 'Planned', 'in-progress': 'In progress', done: 'Done', declined: 'Declined' };

  function meta() {
    if (META) return Promise.resolve(META);
    return api('/api/hub/meta').then(function (m) { META = m; return m; });
  }
  function isApp() { return /LadybugCloudApp/.test(navigator.userAgent); }
  function platform() { return isApp() ? 'android' : (window.LBAPP && window.LBAPP.on ? 'installed' : 'web'); }

  /* ------------------------------------------------------------ sheet shell */
  function sheet(html, opts) {
    closeSheet();
    var el = document.createElement('div');
    el.className = 'lbh-sheet show';
    el.id = 'lbhSheet';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.innerHTML = '<div class="lbh-card' + (opts && opts.wide ? ' wide' : '') + '">' + html + '</div>';
    el.addEventListener('mousedown', function (ev) { if (ev.target === el) closeSheet(); });
    document.body.appendChild(el);
    document.body.classList.add('lbh-open');
    return el;
  }
  function closeSheet() {
    var el = document.getElementById('lbhSheet');
    if (el) el.remove();
    document.body.classList.remove('lbh-open');
  }

  /* ------------------------------------------------------------ stars */
  function starsHtml(n, name) {
    var out = '<div class="lbh-stars" data-name="' + name + '" role="radiogroup" aria-label="Rating">';
    for (var i = 1; i <= 5; i++) out += '<button type="button" class="lbh-star' + (i <= n ? ' on' : '') + '" data-v="' + i + '" aria-label="' + i + ' star' + (i > 1 ? 's' : '') + '">★</button>';
    return out + '</div>';
  }
  function wireStars(root, onChange) {
    var box = root.querySelector('.lbh-stars');
    if (!box) return;
    box.addEventListener('click', function (ev) {
      var b = ev.target.closest('.lbh-star');
      if (!b) return;
      var v = +b.dataset.v;
      box.dataset.value = v;
      Array.prototype.forEach.call(box.children, function (c) { c.classList.toggle('on', +c.dataset.v <= v); });
      if (onChange) onChange(v);
    });
  }
  function starsStatic(n) {
    var s = '';
    for (var i = 1; i <= 5; i++) s += '<span class="' + (i <= n ? 'on' : '') + '">★</span>';
    return '<span class="lbh-stars-static">' + s + '</span>';
  }

  /* ------------------------------------------------------------ business profile */
  function profileForm(p) {
    p = p || {};
    var uses = p.uses || [], goals = p.goals || [];
    function opts(list, cur) {
      return '<option value="">Choose…</option>' + list.map(function (v) { return '<option' + (v === cur ? ' selected' : '') + '>' + e(v) + '</option>'; }).join('');
    }
    return '' +
      '<div class="lbh-q"><b>What are you using Ladybug for?</b><small>Pick everything that fits. This shapes the tips and features we show you.</small></div>' +
      '<div class="lbh-uses" id="lbhUses">' + META.useCases.map(function (u) {
        return '<button type="button" class="lbh-use' + (uses.indexOf(u.id) >= 0 ? ' on' : '') + '" data-id="' + u.id + '">' +
          '<i>' + u.icon + '</i><span><b>' + e(u.label) + '</b><small>' + e(USE_HINT[u.id] || '') + '</small></span></button>';
      }).join('') + '</div>' +
      '<div class="lbh-q"><b>What do you want it to do?</b><small>Optional</small></div>' +
      '<div class="lbh-goals" id="lbhGoals">' + META.goals.map(function (g) {
        return '<button type="button" class="lbh-goal' + (goals.indexOf(g) >= 0 ? ' on' : '') + '" data-id="' + g + '">' + e(GOAL_LABEL[g] || g) + '</button>';
      }).join('') + '</div>' +
      '<div class="lbh-q"><b>About you</b><small>All optional. Only you and the Ladybug admins can see this.</small></div>' +
      '<div class="lbh-grid">' +
        '<div class="field"><label>Business or project name</label><input class="input" id="lbhName" maxlength="80" value="' + e(p.businessName || '') + '" placeholder="e.g. Tendai Fashion"></div>' +
        '<div class="field"><label>Type</label><select class="input" id="lbhType">' + opts(META.businessTypes, p.businessType) + '</select></div>' +
        '<div class="field"><label>Team size</label><select class="input" id="lbhSize">' + opts(META.sizes, p.teamSize) + '</select></div>' +
        '<div class="field"><label>How many chats do you handle?</label><select class="input" id="lbhAud">' + opts(META.audiences, p.audience) + '</select></div>' +
        '<div class="field"><label>Country</label><input class="input" id="lbhCountry" maxlength="60" value="' + e(p.country || '') + '" placeholder="e.g. Zimbabwe"></div>' +
        '<div class="field"><label>Website or social page</label><input class="input" id="lbhSite" maxlength="120" value="' + e(p.website || '') + '" placeholder="https://"></div>' +
      '</div>' +
      '<div class="field"><label>Anything else we should know?</label><textarea class="input lbh-ta" id="lbhAbout" maxlength="500" placeholder="Tell us about your plans for Ladybug">' + e(p.about || '') + '</textarea></div>' +
      '<div class="alert alert-error" id="lbhErr"></div>';
  }
  function wireProfile(root) {
    root.addEventListener('click', function (ev) {
      var b = ev.target.closest('.lbh-use, .lbh-goal');
      if (b) b.classList.toggle('on');
    });
  }
  function readProfile(root) {
    function v(id) { return root.querySelector(id).value; }
    function ids(sel) { return Array.prototype.map.call(root.querySelectorAll(sel + '.on'), function (b) { return b.dataset.id; }); }
    return {
      uses: ids('.lbh-use'), goals: ids('.lbh-goal'), businessName: v('#lbhName'), businessType: v('#lbhType'), teamSize: v('#lbhSize'),
      audience: v('#lbhAud'), country: v('#lbhCountry'), website: v('#lbhSite'), about: v('#lbhAbout'),
    };
  }
  function saveProfile(root, done) {
    var err = root.querySelector('#lbhErr');
    err.classList.remove('show');
    return api('/api/hub/profile', { method: 'PUT', body: readProfile(root) }).then(function (r) {
      toast('Thanks! Your business profile is saved.');
      if (done) done(r);
    }).catch(function (x) { err.textContent = x.message; err.classList.add('show'); });
  }

  function openProfile(done) {
    meta().then(function () { return api('/api/hub/profile'); }).then(function (s) {
      var el = sheet(
        '<div class="lbh-head"><div><h3>Tell us about your business</h3><p>What are you using Ladybug for?</p></div><button class="lbh-x" id="lbhX" aria-label="Close">✕</button></div>' +
        '<div class="lbh-body">' + profileForm(s.profile) + '</div>' +
        '<div class="lbh-foot"><button class="btn btn-ghost" id="lbhLater">Not now</button><button class="btn btn-primary" id="lbhSave">Save profile</button></div>', { wide: true });
      wireProfile(el);
      el.querySelector('#lbhX').onclick = closeSheet;
      el.querySelector('#lbhLater').onclick = function () { api('/api/hub/profile/skip', { method: 'POST' }).catch(function () {}); closeSheet(); };
      el.querySelector('#lbhSave').onclick = function () { saveProfile(el, function (r) { closeSheet(); if (done) done(r); }); };
    }).catch(function (x) { toast(x.message, 'err'); });
  }

  /* ------------------------------------------------------------ rating */
  function openRate(done) {
    api('/api/hub/rating').then(function (r) {
      var cur = r.rating ? r.rating.stars : 0;
      var el = sheet(
        '<div class="lbh-head"><div><h3>Rate Ladybug Cloud</h3><p>How is the app and the site working for you?</p></div><button class="lbh-x" id="lbhX" aria-label="Close">✕</button></div>' +
        '<div class="lbh-body lbh-rate">' +
          '<div class="lbh-bigstars">' + starsHtml(cur, 'stars') + '</div>' +
          '<div class="lbh-rate-label" id="lbhRateLabel">' + (cur ? '' : 'Tap a star') + '</div>' +
          '<textarea class="input lbh-ta" id="lbhComment" maxlength="600" placeholder="What do you like? What should be better? (optional)">' + e(r.rating ? r.rating.comment || '' : '') + '</textarea>' +
          '<div class="alert alert-error" id="lbhErr"></div>' +
          (r.stats.count ? '<p class="hint" style="text-align:center">' + r.stats.average + ' average from ' + r.stats.count + ' rating' + (r.stats.count === 1 ? '' : 's') + '</p>' : '') +
        '</div>' +
        '<div class="lbh-foot"><button class="btn btn-ghost" id="lbhLater">Later</button><button class="btn btn-primary" id="lbhSave">Send rating</button></div>');
      var LABELS = ['', 'Poor', 'Needs work', 'Okay', 'Good', 'Love it!'];
      var lab = el.querySelector('#lbhRateLabel');
      if (cur) lab.textContent = LABELS[cur];
      wireStars(el, function (v) { lab.textContent = LABELS[v]; });
      el.querySelector('#lbhX').onclick = closeSheet;
      el.querySelector('#lbhLater').onclick = function () { if (!cur) api('/api/hub/rating/snooze', { method: 'POST' }).catch(function () {}); closeSheet(); };
      el.querySelector('#lbhSave').onclick = function () {
        var v = +(el.querySelector('.lbh-stars').dataset.value || cur);
        var err = el.querySelector('#lbhErr');
        err.classList.remove('show');
        if (!v) { err.textContent = 'Tap a star first.'; err.classList.add('show'); return; }
        api('/api/hub/rating', { method: 'PUT', body: { stars: v, comment: el.querySelector('#lbhComment').value, platform: platform() } })
          .then(function () { toast(v >= 4 ? 'Thank you! 🐞' : 'Thanks, we will work on it.'); closeSheet(); if (done) done(); })
          .catch(function (x) { err.textContent = x.message; err.classList.add('show'); });
      };
    }).catch(function (x) { toast(x.message, 'err'); });
  }

  /* ------------------------------------------------------------ feature requests */
  function openIdea(done, prefill) {
    meta().then(function () {
      var el = sheet(
        '<div class="lbh-head"><div><h3>Request a feature</h3><p>Describe what you want. Others can vote on it.</p></div><button class="lbh-x" id="lbhX" aria-label="Close">✕</button></div>' +
        '<div class="lbh-body">' +
          '<div class="field"><label>Short title</label><input class="input" id="lbhTitle" maxlength="100" placeholder="e.g. Schedule messages for later" value="' + e(prefill || '') + '"></div>' +
          '<div class="field"><label>Area</label><select class="input" id="lbhCat">' + META.categories.map(function (c) { return '<option value="' + c + '">' + e(CAT_LABEL[c] || c) + '</option>'; }).join('') + '</select></div>' +
          '<div class="field"><label>What should it do, and why does it help?</label><textarea class="input lbh-ta" id="lbhBody" maxlength="1200" placeholder="Explain it like you are telling a friend"></textarea></div>' +
          '<div class="alert alert-error" id="lbhErr"></div>' +
        '</div>' +
        '<div class="lbh-foot"><button class="btn btn-ghost" id="lbhLater">Cancel</button><button class="btn btn-primary" id="lbhSave">Send request</button></div>');
      el.querySelector('#lbhX').onclick = closeSheet;
      el.querySelector('#lbhLater').onclick = closeSheet;
      el.querySelector('#lbhSave').onclick = function () {
        var err = el.querySelector('#lbhErr');
        err.classList.remove('show');
        api('/api/hub/features', { method: 'POST', body: { title: el.querySelector('#lbhTitle').value, category: el.querySelector('#lbhCat').value, body: el.querySelector('#lbhBody').value } })
          .then(function () { toast('Request sent. Thank you!'); closeSheet(); if (done) done(); })
          .catch(function (x) { err.textContent = x.message; err.classList.add('show'); });
      };
    });
  }

  function ideaCard(f, admin) {
    return '<article class="lbh-idea" data-id="' + f.id + '">' +
      '<button class="lbh-vote' + (f.voted ? ' on' : '') + '" data-vote="' + f.id + '" aria-label="Vote" title="' + (f.voted ? 'Remove my vote' : 'I want this too') + '"><i>▲</i><b>' + f.votes + '</b></button>' +
      '<div class="lbh-idea-main">' +
        '<h4>' + e(f.title) + '</h4>' +
        '<p>' + e(f.body) + '</p>' +
        '<div class="lbh-meta"><span class="lbh-pill st-' + f.status + '">' + e(STATUS_LABEL[f.status] || f.status) + '</span><span class="lbh-pill">' + e(CAT_LABEL[f.category] || f.category) + '</span><span>by ' + e(f.mine ? 'you' : f.author) + ' · ' + timeAgo(f.createdAt) + '</span>' +
        (f.mine || admin ? '<button class="lbh-link" data-del="' + f.id + '">Delete</button>' : '') + '</div>' +
        (f.adminNote ? '<div class="lbh-note"><b>Ladybug team:</b> ' + e(f.adminNote) + '</div>' : '') +
      '</div></article>';
  }

  /* ------------------------------------------------------------ page */
  var tab = 'profile';
  var ideaFilter = { sort: 'top', mine: false, status: '' };

  async function render() {
    if (!state.user) { location.hash = '#/login'; return; }
    var m = /[?&]tab=(\w+)/.exec(location.hash);
    if (m && ['profile', 'ideas', 'rate'].indexOf(m[1]) >= 0) tab = m[1];
    await meta();
    $('#view').innerHTML = '' +
      '<div class="app"><div class="wrap lbh-page">' +
        '<div class="app-head"><div><h1>Your Ladybug</h1><p>Tell us how you use it, shape what we build next and rate the app.</p></div>' +
        '<div class="app-head-actions"><a class="btn btn-sm" href="#/dashboard">Back to dashboard</a></div></div>' +
        '<div class="lbh-tabs" role="tablist">' +
          '<button class="lbh-tab" data-tab="profile" role="tab">🏪 Business profile</button>' +
          '<button class="lbh-tab" data-tab="ideas" role="tab">💡 Request features</button>' +
          '<button class="lbh-tab" data-tab="rate" role="tab">⭐ Rate the app</button>' +
        '</div><div id="lbhPane"></div></div></div>';
    $$('.lbh-tab').forEach(function (b) {
      b.onclick = function () { tab = b.dataset.tab; paint(); };
    });
    paint();
  }

  function paint() {
    $$('.lbh-tab').forEach(function (b) { b.classList.toggle('on', b.dataset.tab === tab); b.setAttribute('aria-selected', b.dataset.tab === tab); });
    if (tab === 'profile') return paintProfile();
    if (tab === 'ideas') return paintIdeas();
    return paintRate();
  }

  function paintProfile() {
    var box = $('#lbhPane');
    box.innerHTML = '<div class="empty">Loading…</div>';
    api('/api/hub/profile').then(function (s) {
      box.innerHTML = '<div class="card lbh-panel">' + profileForm(s.profile) +
        '<div class="lbh-foot inline"><button class="btn btn-primary" id="lbhSave">' + (s.done ? 'Update profile' : 'Save profile') + '</button></div></div>';
      wireProfile(box);
      $('#lbhSave').onclick = function () { saveProfile(box, function () { paintProfile(); }); };
    }).catch(function (x) { box.innerHTML = '<div class="alert alert-error show">' + e(x.message) + '</div>'; });
  }

  function paintIdeas() {
    var box = $('#lbhPane');
    box.innerHTML = '<div class="empty">Loading…</div>';
    var q = '?sort=' + (ideaFilter.sort === 'new' ? 'new' : 'top') + (ideaFilter.mine ? '&mine=1' : '') + (ideaFilter.status ? '&status=' + ideaFilter.status : '');
    api('/api/hub/features' + q).then(function (r) {
      var admin = !!state.user.isAdmin;
      box.innerHTML = '' +
        '<div class="lbh-bar">' +
          '<button class="btn btn-primary" id="lbhNew">＋ Request a feature</button>' +
          '<div class="lbh-filters">' +
            '<select class="input" id="lbhSort"><option value="top"' + (ideaFilter.sort === 'top' ? ' selected' : '') + '>Most voted</option><option value="new"' + (ideaFilter.sort === 'new' ? ' selected' : '') + '>Newest</option></select>' +
            '<select class="input" id="lbhStatus"><option value="">All statuses</option>' + META.statuses.map(function (s) { return '<option value="' + s + '"' + (ideaFilter.status === s ? ' selected' : '') + '>' + STATUS_LABEL[s] + '</option>'; }).join('') + '</select>' +
            '<label class="lbh-check"><input type="checkbox" id="lbhMine"' + (ideaFilter.mine ? ' checked' : '') + '> Mine</label>' +
          '</div></div>' +
        (r.features.length ? '<div class="lbh-ideas">' + r.features.map(function (f) { return ideaCard(f, admin); }).join('') + '</div>'
          : '<div class="empty"><h3>No ideas here yet</h3><p>Be the first to request something.</p></div>');
      $('#lbhNew').onclick = function () { openIdea(paintIdeas); };
      $('#lbhSort').onchange = function (ev) { ideaFilter.sort = ev.target.value; paintIdeas(); };
      $('#lbhStatus').onchange = function (ev) { ideaFilter.status = ev.target.value; paintIdeas(); };
      $('#lbhMine').onchange = function (ev) { ideaFilter.mine = ev.target.checked; paintIdeas(); };
      box.onclick = function (ev) {
        var v = ev.target.closest('[data-vote]');
        if (v) { api('/api/hub/features/' + v.dataset.vote + '/vote', { method: 'POST' }).then(paintIdeas).catch(function (x) { toast(x.message, 'err'); }); return; }
        var d = ev.target.closest('[data-del]');
        if (d && confirm('Delete this request?')) api('/api/hub/features/' + d.dataset.del, { method: 'DELETE' }).then(paintIdeas).catch(function (x) { toast(x.message, 'err'); });
      };
    }).catch(function (x) { box.innerHTML = '<div class="alert alert-error show">' + e(x.message) + '</div>'; });
  }

  function paintRate() {
    var box = $('#lbhPane');
    api('/api/hub/rating').then(function (r) {
      var cur = r.rating;
      box.innerHTML = '<div class="card lbh-panel lbh-rate">' +
        '<h3>' + (cur ? 'Your rating' : 'How is Ladybug Cloud?') + '</h3>' +
        '<div class="lbh-bigstars">' + starsHtml(cur ? cur.stars : 0, 'stars') + '</div>' +
        '<textarea class="input lbh-ta" id="lbhComment" maxlength="600" placeholder="What do you like? What should be better? (optional)">' + e(cur ? cur.comment || '' : '') + '</textarea>' +
        '<div class="alert alert-error" id="lbhErr"></div>' +
        '<div class="lbh-foot inline"><button class="btn btn-primary" id="lbhSave">' + (cur ? 'Update rating' : 'Send rating') + '</button></div>' +
        (r.stats.count ? '<p class="hint" style="text-align:center;margin-top:14px">Community average ' + starsStatic(Math.round(r.stats.average)) + ' <b>' + r.stats.average + '</b> from ' + r.stats.count + ' rating' + (r.stats.count === 1 ? '' : 's') + '</p>' : '') +
        (!isApp() ? '<p class="hint" style="text-align:center">Using the website? <a href="/download/android">Get the Android app</a> for notifications and a faster feel.</p>' : '') +
        '</div>';
      wireStars(box);
      $('#lbhSave').onclick = function () {
        var v = +(box.querySelector('.lbh-stars').dataset.value || (cur && cur.stars) || 0);
        var err = $('#lbhErr');
        err.classList.remove('show');
        if (!v) { err.textContent = 'Tap a star first.'; err.classList.add('show'); return; }
        api('/api/hub/rating', { method: 'PUT', body: { stars: v, comment: $('#lbhComment').value, platform: platform() } })
          .then(function () { toast('Thank you for rating Ladybug! 🐞'); paintRate(); })
          .catch(function (x) { err.textContent = x.message; err.classList.add('show'); });
      };
    });
  }

  /* ------------------------------------------------------------ gentle prompts */
  var prompted = false;
  function lsGet(k) { try { return localStorage.getItem(k); } catch (x) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (x) { /* ignore */ } }

  function autoPrompt() {
    if (prompted || typeof state === 'undefined' || !state.user) return;
    var page = (document.body.dataset && document.body.dataset.page) || '';
    if (page !== '/dashboard') return;
    prompted = true;
    api('/api/hub/profile').then(function (s) {
      if (!s.done && !s.skipped) { setTimeout(function () { openProfile(); }, 900); return null; }
      // Rating nudge: only for people who have been around a few days and said "later" at most once a fortnight.
      var visits = +(lsGet('lb_visits') || 0) + 1;
      lsSet('lb_visits', String(visits));
      var last = +(lsGet('lb_rate_nudge') || 0);
      var ageDays = (Date.now() - new Date(state.user.createdAt || Date.now()).getTime()) / 86400000;
      if (visits < 4 || ageDays < 2 || Date.now() - last < 14 * 86400000) return null;
      return api('/api/hub/rating').then(function (r) {
        if (r.rating) return;
        lsSet('lb_rate_nudge', String(Date.now()));
        showRateNudge();
      });
    }).catch(function () {});
  }

  function showRateNudge() {
    if (document.getElementById('lbhNudge')) return;
    var n = document.createElement('div');
    n.className = 'lbh-nudge';
    n.id = 'lbhNudge';
    n.innerHTML = '<div><b>Enjoying Ladybug Cloud?</b><small>Rate the app in 5 seconds.</small></div>' +
      '<button class="btn btn-sm btn-primary" id="lbhNudgeGo">Rate</button><button class="lbh-x" id="lbhNudgeX" aria-label="Dismiss">✕</button>';
    document.body.appendChild(n);
    n.querySelector('#lbhNudgeGo').onclick = function () { n.remove(); openRate(); };
    n.querySelector('#lbhNudgeX').onclick = function () { n.remove(); };
    setTimeout(function () { if (n.parentNode) n.remove(); }, 20000);
  }

  window.addEventListener('hashchange', function () { setTimeout(autoPrompt, 1200); });
  window.addEventListener('load', function () { setTimeout(autoPrompt, 1800); });

  /* ------------------------------------------------------------ admin tabs */
  function fmtDate(ts) { return ts ? new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '-'; }
  function bars(map, total, labelFn) {
    var keys = Object.keys(map).sort(function (a, b) { return map[b] - map[a]; });
    if (!keys.length) return '<p class="hint">Nothing yet.</p>';
    return keys.map(function (k) {
      var pct = total ? Math.round((map[k] / total) * 100) : 0;
      return '<div class="lbh-hbar"><span>' + e(labelFn ? labelFn(k) : k) + '</span><div><i style="width:' + Math.max(3, pct) + '%"></i></div><b>' + map[k] + '</b></div>';
    }).join('');
  }
  function csvDownload(name, rows) {
    var csv = rows.map(function (r) { return r.map(function (c) { c = String(c == null ? '' : c).replace(/"/g, '""'); return /[",\n]/.test(c) ? '"' + c + '"' : c; }).join(','); }).join('\n');
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
  }

  window.adminProfiles = function (el) {
    el.innerHTML = '<div class="empty">Loading…</div>';
    Promise.all([meta(), api('/api/admin/hub')]).then(function (r) {
      var h = r[1], st = h.profileStats;
      var q = '';
      function table() {
        var rows = h.profiles.filter(function (p) {
          if (!q) return true;
          var hay = [p.username, p.email, p.businessName, p.businessType, p.country, p.about, (p.uses || []).join(' ')].join(' ').toLowerCase();
          return hay.indexOf(q) >= 0;
        });
        return rows.length ? '<div class="table-wrap"><table><thead><tr><th>User</th><th>Uses Ladybug for</th><th>Business</th><th>Size / reach</th><th>Country</th><th>Updated</th></tr></thead><tbody>' +
          rows.map(function (p) {
            return '<tr><td><strong>' + e(p.username) + '</strong><br><span class="muted-v">' + e(p.email) + '</span></td>' +
              '<td>' + (p.uses || []).map(function (u) { return '<span class="chip">' + e(window.LBHUB.labels.use(u)) + '</span>'; }).join(' ') +
              (p.goals && p.goals.length ? '<div class="lbh-goalsmall">' + p.goals.map(function (g) { return e(GOAL_LABEL[g] || g); }).join(' · ') + '</div>' : '') + '</td>' +
              '<td>' + (p.businessName ? '<b>' + e(p.businessName) + '</b><br>' : '') + e(p.businessType || '') + (p.website ? '<br><span class="muted-v">' + e(p.website) + '</span>' : '') + (p.about ? '<div class="lbh-goalsmall">' + e(p.about) + '</div>' : '') + '</td>' +
              '<td>' + e(p.teamSize || '-') + '<br><span class="muted-v">' + e(p.audience || '') + '</span></td>' +
              '<td>' + e(p.country || '-') + '</td><td>' + fmtDate(p.updatedAt) + '</td></tr>';
          }).join('') + '</tbody></table></div>' : '<div class="empty">No profiles match.</div>';
      }
      el.innerHTML =
        '<div class="stats-row"><div class="stat"><div class="k">Profiles filled</div><div class="v">' + st.done + '</div></div>' +
        '<div class="stat"><div class="k">Of all users</div><div class="v">' + (st.totalUsers ? Math.round(st.done / st.totalUsers * 100) : 0) + '%</div></div>' +
        '<div class="stat"><div class="k">Top use</div><div class="v" style="font-size:18px">' + e((function () { var k = Object.keys(st.useCount).sort(function (a, b) { return st.useCount[b] - st.useCount[a]; })[0]; return k ? window.LBHUB.labels.use(k) : '-'; })()) + '</div></div></div>' +
        '<div class="grid grid-3" style="margin-top:16px"><div class="card"><h3>What people use Ladybug for</h3>' + bars(st.useCount, st.done, window.LBHUB.labels.use) + '</div>' +
        '<div class="card"><h3>Business types</h3>' + bars(st.typeCount, st.done) + '</div></div>' +
        '<div class="lbh-bar" style="margin-top:18px"><input class="input" id="lbhAdmQ" placeholder="Search profiles…" style="max-width:320px"><span style="flex:1"></span><button class="btn btn-sm" id="lbhCsv">Export CSV</button></div>' +
        '<div id="lbhAdmTbl">' + table() + '</div>';
      $('#lbhAdmQ').oninput = function (ev) { q = ev.target.value.trim().toLowerCase(); $('#lbhAdmTbl').innerHTML = table(); };
      $('#lbhCsv').onclick = function () {
        csvDownload('ladybug-business-profiles.csv', [['username', 'email', 'uses', 'goals', 'business', 'type', 'team', 'audience', 'country', 'website', 'about']].concat(h.profiles.map(function (p) {
          return [p.username, p.email, (p.uses || []).join('|'), (p.goals || []).join('|'), p.businessName, p.businessType, p.teamSize, p.audience, p.country, p.website, p.about];
        })));
      };
    }).catch(function (x) { el.innerHTML = '<div class="alert alert-error show">' + e(x.message) + '</div>'; });
  };

  window.adminFeatures = function (el) {
    el.innerHTML = '<div class="empty">Loading…</div>';
    var filter = '';
    meta().then(function () { return api('/api/admin/hub'); }).then(function (h) {
      state.adminNewFeatures = h.features.filter(function (f) { return f.status === 'new'; }).length;
      var bs = h.featureStats.byStatus;
      function list() {
        var rows = h.features.filter(function (f) { return !filter || f.status === filter; });
        return rows.length ? rows.map(function (f) {
          return '<article class="lbh-idea" data-id="' + f.id + '"><div class="lbh-vote static"><i>▲</i><b>' + f.votes + '</b></div><div class="lbh-idea-main">' +
            '<h4>' + e(f.title) + '</h4><p>' + e(f.body) + '</p>' +
            '<div class="lbh-meta"><span class="lbh-pill">' + e(CAT_LABEL[f.category] || f.category) + '</span><span>by ' + e(f.author) + ' · ' + timeAgo(f.createdAt) + '</span></div>' +
            '<div class="lbh-adm-row"><select class="input" data-st="' + f.id + '">' + META.statuses.map(function (s) { return '<option value="' + s + '"' + (f.status === s ? ' selected' : '') + '>' + STATUS_LABEL[s] + '</option>'; }).join('') + '</select>' +
            '<input class="input" data-note="' + f.id + '" maxlength="300" placeholder="Reply shown to the user (optional)" value="' + e(f.adminNote) + '">' +
            '<button class="btn btn-sm btn-primary" data-save="' + f.id + '">Save</button><button class="btn btn-sm btn-ghost" data-del="' + f.id + '">Delete</button></div>' +
            '</div></article>';
        }).join('') : '<div class="empty">No requests here.</div>';
      }
      el.innerHTML =
        '<div class="lbh-chips">' + [''].concat(META.statuses).map(function (s) {
          return '<button class="lbh-chip' + (filter === s ? ' on' : '') + '" data-f="' + s + '">' + (s ? STATUS_LABEL[s] : 'All') + ' <em>' + (s ? bs[s] || 0 : h.featureStats.total) + '</em></button>';
        }).join('') + '</div><div class="lbh-ideas" id="lbhAdmList">' + list() + '</div>';
      el.onclick = function (ev) {
        var f = ev.target.closest('[data-f]');
        if (f) { filter = f.dataset.f; $$('.lbh-chip').forEach(function (c) { c.classList.toggle('on', c.dataset.f === filter); }); $('#lbhAdmList').innerHTML = list(); return; }
        var sv = ev.target.closest('[data-save]');
        if (sv) {
          var id = sv.dataset.save;
          api('/api/admin/hub/features/' + id, { method: 'PATCH', body: { status: el.querySelector('[data-st="' + id + '"]').value, adminNote: el.querySelector('[data-note="' + id + '"]').value } })
            .then(function () { toast('Saved. The user is notified in Activity.'); window.adminFeatures(el); }).catch(function (x) { toast(x.message, 'err'); });
          return;
        }
        var d = ev.target.closest('[data-del]');
        if (d && confirm('Delete this request?')) api('/api/hub/features/' + d.dataset.del, { method: 'DELETE' }).then(function () { window.adminFeatures(el); }).catch(function (x) { toast(x.message, 'err'); });
      };
    }).catch(function (x) { el.innerHTML = '<div class="alert alert-error show">' + e(x.message) + '</div>'; });
  };

  window.adminRatings = function (el) {
    el.innerHTML = '<div class="empty">Loading…</div>';
    api('/api/admin/hub').then(function (h) {
      var st = h.ratingStats, total = st.count;
      el.innerHTML =
        '<div class="stats-row"><div class="stat"><div class="k">Average</div><div class="v">' + (total ? st.average : '-') + ' <span style="font-size:16px;color:var(--warn)">★</span></div></div>' +
        '<div class="stat"><div class="k">Ratings</div><div class="v">' + total + '</div></div>' +
        '<div class="stat"><div class="k">4-5 stars</div><div class="v">' + (total ? Math.round(((st.distribution[4] + st.distribution[5]) / total) * 100) : 0) + '%</div></div></div>' +
        '<div class="card" style="margin-top:16px"><h3>Breakdown</h3>' + [5, 4, 3, 2, 1].map(function (n) {
          var c = st.distribution[n], pct = total ? Math.round(c / total * 100) : 0;
          return '<div class="lbh-hbar"><span>' + n + ' ★</span><div><i style="width:' + (c ? Math.max(3, pct) : 0) + '%"></i></div><b>' + c + '</b></div>';
        }).join('') + '</div>' +
        '<h3 style="margin:22px 0 10px">Latest feedback</h3>' +
        (h.ratings.length ? '<div class="lbh-ideas">' + h.ratings.map(function (r) {
          return '<article class="lbh-idea"><div class="lbh-vote static"><i>★</i><b>' + r.stars + '</b></div><div class="lbh-idea-main"><h4>' + e(r.username) + ' ' + starsStatic(r.stars) + '</h4>' +
            (r.comment ? '<p>' + e(r.comment) + '</p>' : '<p class="muted-v">No comment.</p>') +
            '<div class="lbh-meta"><span class="lbh-pill">' + e(r.platform || 'web') + '</span><span>' + timeAgo(r.updatedAt) + '</span></div></div></article>';
        }).join('') + '</div>' : '<div class="empty">No ratings yet.</div>');
    }).catch(function (x) { el.innerHTML = '<div class="alert alert-error show">' + e(x.message) + '</div>'; });
  };

  /* A "needs attention" strip shown on top of the admin dashboard. */
  window.adminAttention = function () {
    var items = [
      { n: state.pendingPayments || 0, label: 'Payments to review', tab: 'payments', icon: '💳' },
      { n: state.adminUnread || 0, label: 'Unread messages', tab: 'inbox', icon: '✉️' },
      { n: state.adminNewFeatures || 0, label: 'New feature requests', tab: 'features', icon: '💡' },
    ];
    return '<div class="adm-attn">' + items.map(function (i) {
      return '<button class="adm-attn-item' + (i.n ? ' hot' : '') + '" data-goto="' + i.tab + '"><i>' + i.icon + '</i><b>' + i.n + '</b><span>' + i.label + '</span></button>';
    }).join('') + '</div>';
  };

  /* ------------------------------------------------------------ admin helpers (used by the admin panel) */
  window.LBHUB = {
    render: render, openProfile: openProfile, openRate: openRate, openIdea: openIdea, autoPrompt: autoPrompt,
    starsStatic: starsStatic, labels: { goal: GOAL_LABEL, cat: CAT_LABEL, status: STATUS_LABEL, use: function (id) { var u = (META && META.useCases || []).filter(function (x) { return x.id === id; })[0]; return u ? u.icon + ' ' + u.label : id; } },
    meta: meta,
  };
})();
