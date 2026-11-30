/**
 * Browser checks for App Plus (Command Center, lock, Lab, themes, offline).
 *   DATA_DIR=/tmp/lbdata PORT=3101 node server.js &
 *   node test/app-plus-ui-harness.js
 */
const { chromium } = require('playwright');
const BASE = process.env.BASE || 'http://127.0.0.1:3101';
const USER = process.env.LB_USER || 'plususer';
const PASS = process.env.LB_PASS || 'secret123';
const SHOTS = process.env.SHOTS || '';

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined });
  const ctx = await browser.newContext({ viewport: { width: 420, height: 860 }, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('console: ' + m.text()); });
  let pass = 0, fail = 0;
  const ok = (n, c, x) => { c ? (pass++, console.log('  \u2713 ' + n)) : (fail++, console.log('  \u2717 ' + n + (x ? ' -> ' + x : ''))); };
  const shot = async (n) => { if (SHOTS) await page.screenshot({ path: SHOTS + '/' + n + '.png' }); };

  let r = await ctx.request.post(BASE + '/api/auth/register', { data: { username: USER, password: PASS, acceptTerms: true } });
  if (!r.ok()) r = await ctx.request.post(BASE + '/api/auth/login', { data: { username: USER, password: PASS } });
  ok('api login', r.ok(), String(r.status()));
  const mk = await ctx.request.post(BASE + '/api/bots', { data: { name: 'Alpha Bot', sessionId: 'TEST-SESSION-' + Date.now() } });
  console.log('  (bot create: ' + mk.status() + ')');

  console.log('\nWebsite is untouched');
  await page.goto(BASE + '/?app=0#/dashboard');
  await page.waitForSelector('.nav', { timeout: 15000 });
  await page.waitForTimeout(600);
  ok('LBPLUS is off on the website', await page.evaluate(() => !window.LBPLUS || window.LBPLUS.on === false));
  ok('no hub button on the website', (await page.locator('#appHubBtn').count()) === 0);

  console.log('\nCommand Center');
  await page.goto(BASE + '/?app=1#/dashboard');
  await page.waitForSelector('#appHubBtn', { timeout: 15000 });
  await page.waitForTimeout(1200);
  ok('hub button sits in the app bar', await page.locator('#appHubBtn').isVisible());
  ok('LBPLUS is on', await page.evaluate(() => window.LBPLUS && window.LBPLUS.on === true));
  await page.click('#appHubBtn');
  await page.waitForSelector('#appHub.show .plus-hero', { timeout: 8000 });
  ok('hero shows fleet summary', /bot/.test(await page.locator('#appHub .plus-hero-text b').innerText()));
  ok('a bot row is listed', (await page.locator('#appHub .plus-bot').count()) >= 1);
  ok('needs-attention section renders', (await page.locator('#appHub .plus-h').first().innerText()).toLowerCase().includes('attention'));
  await shot('hub');
  const ovResp = await page.evaluate(() => fetch('/api/app/overview').then((r) => r.json()));
  ok('overview API returns totals + bots', ovResp.totals && Array.isArray(ovResp.bots) && ovResp.bots.length >= 1);
  await page.click('#appHub .appsheet-x');
  ok('panel closes', !(await page.locator('#appHub.show').count()));

  console.log('\nAll features sheet');
  await page.click('#appMenu');
  await page.waitForSelector('#appSheet.show');
  const labels = await page.locator('#appSheet .apptile b').allInnerTexts();
  ok('sheet has App exclusives tiles', ['Command Center', 'Lock app now', 'App Lab'].every((l) => labels.includes(l)), labels.join('|'));
  await page.click('#appSheet [data-act="lab"]');
  await page.waitForSelector('#appLab.show .plus-diag');
  ok('App Lab opens from the sheet', true);

  console.log('\nApp Lab');
  await page.click('#appLab [data-theme="amoled"]');
  ok('AMOLED theme applies', (await page.getAttribute('html', 'data-theme')) === 'amoled');
  ok('AMOLED background is pure black', (await page.evaluate(() => getComputedStyle(document.body).backgroundColor)) === 'rgb(0, 0, 0)');
  await page.click('#appLab [data-accent="mint"]');
  ok('accent applies', (await page.getAttribute('html', 'data-accent')) === 'mint');
  await page.locator('#plusScale').evaluate((el) => { el.value = '120'; el.dispatchEvent(new Event('change', { bubbles: true })); });
  ok('text scale applies', (await page.evaluate(() => document.documentElement.style.getPropertyValue('--app-scale'))) === '1.2');
  await page.waitForFunction(() => /ms/.test(document.querySelector('#plusDiag').innerText), null, { timeout: 8000 });
  ok('diagnostics measured latency', true);
  await shot('lab');

  console.log('\nApp lock');
  page.on('dialog', (d) => d.accept(d.message().toLowerCase().includes('pin') ? '2468' : ''));
  await page.locator('#plusLockOn').check();
  await page.waitForFunction(() => window.LBPLUS.prefs().lock === true, null, { timeout: 8000 });
  ok('PIN set and lock enabled', true);
  const stored = await page.evaluate(() => localStorage.getItem('lb_plus_prefs'));
  ok('PIN is never stored in plain text', !stored.includes('2468') && /"pinHash":"[0-9a-f]{64}"/.test(stored));
  await page.reload();
  await page.waitForSelector('#appLock.show', { timeout: 10000 });
  ok('cold start is locked', true);
  await shot('lock');
  for (const d of '1357') await page.click('#appLock [data-k="' + d + '"]');
  await page.waitForTimeout(2200);
  ok('wrong PIN stays locked', await page.locator('#appLock.show').count() === 1);
  ok('wrong PIN shows an error', /Wrong PIN/.test(await page.locator('#plusLockMsg').innerText()));
  for (const d of '2468') await page.click('#appLock [data-k="' + d + '"]');
  await page.waitForFunction(() => !document.querySelector('#appLock.show'), null, { timeout: 8000 });
  ok('right PIN unlocks', true);
  ok('lock flag cleared', (await page.getAttribute('html', 'data-locked')) === null);

  console.log('\nOffline');
  await ctx.setOffline(true);
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await page.waitForSelector('.plus-banner.show', { timeout: 4000 });
  ok('offline banner appears', /offline/i.test(await page.locator('.plus-banner').innerText()));
  await page.click('#appHubBtn');
  await page.waitForSelector('#appHub.show .plus-hero');
  ok('hub shows cached data with a notice', await page.locator('#appHub .plus-offline').count() === 1);
  ok('controls are disabled offline', await page.locator('#appHub .plus-actions button[data-do="start"], #appHub .plus-actions button[data-do="stop"]').first().isDisabled());
  await shot('offline');
  await ctx.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));

  console.log('\nBot control from the hub');
  await page.waitForTimeout(500);
  await page.click('#appHub .appsheet-x');
  await page.evaluate(() => window.LBPLUS.openHub());
  await page.waitForSelector('#appHub .plus-bot [data-do]:not([disabled])', { timeout: 8000 });
  page.removeAllListeners('dialog');
  page.on('dialog', (d) => d.accept());
  const before = await page.locator('#appHub .plus-chip').first().innerText();
  await page.locator('#appHub .plus-bot [data-do="start"], #appHub .plus-bot [data-do="stop"]').first().click();
  await page.waitForTimeout(600);
  ok('action does not crash the panel (status was "' + before + '")', await page.locator('#appHub.show .plus-bot').count() >= 1);

  console.log('\nErrors');
  ok('no page or console errors', errors.length === 0, errors.join(' | '));
  console.log(`\n${pass} passed, ${fail} failed`);
  await browser.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
