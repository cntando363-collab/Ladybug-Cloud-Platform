/* Ladybug Cloud - Ratings.
 *
 * Customers rate the bot with ".rate 5" (see bots/ladybug/commands/general/rate.js). Every rating
 * reaches the platform over IPC and is stored with the account, so this panel works while the bot is
 * stopped. It shows the average, how the stars are spread, the latest comments, and a "needs
 * attention" list: every 1-2 star rating nobody has handled yet, oldest first. Marking one as
 * handled only tidies this list; nothing is sent to the customer.
 * Loaded before app.js; app.js calls WARATE.init(ctx). */
(function () {
  'use strict';

  let C = null;
  let view = null;
  let timer = null;

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ICON = '<svg viewBox="0 0 24 24" width="24" height="24"><path fill="currentColor" d="m12 17.300 6.200 3.700-1.600-7L22 9.200l-7.200-.6L12 2 9.200 8.600 2 9.200 7.400 14l-1.600 7z"/></svg>';
  const stars = (n) => '\u2605'.repeat(Math.max(0, Math.min(5, n))) + '\u2606'.repeat(5 - Math.max(0, Math.min(5, n)));

  function ago(ts) {
    const m = Math.max(0, Math.round((Date.now() - Number(ts || 0)) / 60000));
    if (m < 1) return 'just now';
    if (m < 60) return m + ' min ago';
    const h = Math.round(m / 60);
    if (h < 24) return h + (h === 1 ? ' hour ago' : ' hours ago');
    const d = Math.round(h / 24);
    return d + (d === 1 ? ' day ago' : ' days ago');
  }

  /** "5/5 - great bot" -> "great bot"; a bare "5/5" has no comment. */
  function comment(r) {
    const t = String(r.text || '').replace(/^\s*[1-5]\s*\/\s*5\s*-?\s*/, '').trim();
    return t;
  }

  function who(r) {
    const name = r.name || (r.sender ? '+' + String(r.sender).split('@')[0].split(':')[0] : 'Someone');
    return name + (r.group ? ' in ' + r.group : '');
  }

  async function load() {
    view = await C.api(C.base + '/ratings');
    return view;
  }

  function badge() {
    const b = document.getElementById('waRateBadge');
    if (!b) return;
    const n = view && view.attention ? view.attention.length : 0;
    b.hidden = !n;
    b.textContent = n > 9 ? '9+' : String(n);
  }

  function row(r, withAction) {
    const c = comment(r);
    return `<div class="wa-rate-row ${r.done ? 'done' : ''}">
      <div class="wa-rate-stars s${Math.round(r.stars)}">${stars(Math.round(r.stars))}</div>
      <div class="wa-rate-main">
        <b>${esc(who(r))}</b>
        ${c ? `<p>${esc(c)}</p>` : '<p class="muted">No comment</p>'}
        <small>${esc(ago(r.at))} &middot; ${esc(r.id)}</small>
      </div>
      ${withAction ? `<button class="wa-btn ghost sm" data-done="${esc(r.id)}">Handled</button>` : ''}
    </div>`;
  }

  function draw(box, d) {
    const v = view;
    const max = Math.max(1, ...[1, 2, 3, 4, 5].map((n) => v.spread[n] || 0));
    box.innerHTML = `
      <div class="wa-gal-head"><h3>Ratings</h3><button class="wa-icon-btn" data-x title="Close">&#10005;</button></div>
      ${v.count ? `
      <div class="wa-rate-top">
        <div class="wa-rate-avg"><b>${v.average}</b><span>${stars(Math.round(v.average))}</span><small>${v.count} rating${v.count === 1 ? '' : 's'}</small></div>
        <div class="wa-rate-bars">${[5, 4, 3, 2, 1].map((n) => `
          <div class="wa-rate-bar"><span>${n}\u2605</span><i><u style="width:${Math.round(((v.spread[n] || 0) / max) * 100)}%"></u></i><em>${v.spread[n] || 0}</em></div>`).join('')}
        </div>
      </div>
      <p class="wa-note">Last 7 days: ${v.week.count ? `<b>${v.week.average}/5</b> from ${v.week.count} rating${v.week.count === 1 ? '' : 's'}` : 'no new ratings'}.</p>
      <section class="wa-auto-sec">
        <h4>Needs attention <span class="wap-count">${v.attention.length}</span></h4>
        ${v.attention.length ? v.attention.map((r) => row(r, true)).join('') : '<div class="chat-empty" style="padding:10px 0">Nobody is waiting. Every 1-2 star rating has been handled.</div>'}
      </section>
      <section class="wa-auto-sec">
        <h4>Latest</h4>
        ${v.recent.slice(0, 20).map((r) => row(r, false)).join('')}
      </section>` : `
      <div class="chat-empty">No ratings yet. Customers can send <b>.rate 5</b> to the bot. Add a line about it to your menu or away message to collect some.</div>`}
      <div class="wa-dialog-act"><button class="wa-btn" data-x>Done</button></div>`;
    box.querySelectorAll('[data-x]').forEach((b) => { b.onclick = () => d.remove(); });
    box.querySelectorAll('[data-done]').forEach((b) => {
      b.onclick = async () => {
        b.disabled = true;
        try {
          view = await C.api(C.base + '/ratings/handle', { method: 'POST', body: { id: b.dataset.done, done: true } });
          badge();
          draw(box, d);
        } catch (e) { C.toast(e.message, 'err'); b.disabled = false; }
      };
    });
  }

  async function open() {
    document.querySelectorAll('#waApp > .wa-dialog-back').forEach((n) => n.remove());
    const d = C.dialog('<h3>Ratings</h3><div class="chat-empty">Loading\u2026</div>');
    const box = d.querySelector('.wa-dialog');
    box.classList.add('wa-rate-dialog');
    try { await load(); badge(); draw(box, d); }
    catch (e) {
      box.innerHTML = `<div class="wa-gal-head"><h3>Ratings</h3><button class="wa-icon-btn" data-x>&#10005;</button></div><div class="chat-empty">${esc(e.message)}</div>`;
      box.querySelectorAll('[data-x]').forEach((b) => { b.onclick = () => d.remove(); });
    }
  }

  function init(ctx) {
    C = ctx;
    const rail = document.querySelector('.wa-rail');
    if (rail && !document.getElementById('waRateBtn')) {
      const b = document.createElement('button');
      b.className = 'wa-rail-btn'; b.id = 'waRateBtn'; b.title = 'Ratings (from .rate)';
      b.style.position = 'relative';
      b.innerHTML = ICON + '<i class="wa-rad-badge" id="waRateBadge" hidden></i>';
      b.onclick = open;
      rail.insertBefore(b, rail.querySelector('.wa-rail-grow'));
    }
    load().then(badge).catch(() => {});
    clearInterval(timer);
    timer = setInterval(() => { load().then(badge).catch(() => {}); }, 120000);
    if (timer.unref) timer.unref();
  }

  window.WARATE = { init, open, load };
})();
