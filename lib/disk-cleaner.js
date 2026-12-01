/**
 * Automatic disk cleaner.
 *
 * Bots and the site leave scratch files behind (video conversions, yt-dlp folders, pairing
 * folders, half-finished uploads, npm logs). On a small disk those add up until a bot
 * cannot write its session. This module sweeps ONLY known scratch locations, on a timer,
 * and does a deeper sweep when the disk is nearly full.
 *
 * It never touches: db.json, login sessions, bot sessions/data, the chat ledger, or any
 * file in a user's Drive (storage/u). Those are real data.
 *
 * Env: DISK_CLEAN=off disables it. DISK_CLEAN_INTERVAL_MIN (default 30),
 *      DISK_CLEAN_HIGH_PCT (default 85) is the "disk is nearly full" threshold.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

// Names created in the OS temp dir by the bots/installer that are safe to delete once stale.
const TMP_PATTERNS = [/^ytv-/, /^ytdlp-/, /^ladybug_\d+\.zip$/, /^ladybug_pair_/, /\.part$/];

function sizeOf(p) {
  let total = 0;
  let st;
  try { st = fs.lstatSync(p); } catch (e) { return 0; }
  if (st.isSymbolicLink()) return 0;
  if (!st.isDirectory()) return st.size;
  let entries = [];
  try { entries = fs.readdirSync(p); } catch (e) { return 0; }
  for (const n of entries) total += sizeOf(path.join(p, n));
  return total;
}

function newestMtime(p) {
  let st;
  try { st = fs.lstatSync(p); } catch (e) { return 0; }
  let newest = st.mtimeMs;
  if (st.isDirectory() && !st.isSymbolicLink()) {
    let entries = [];
    try { entries = fs.readdirSync(p); } catch (e) { return newest; }
    for (const n of entries) newest = Math.max(newest, newestMtime(path.join(p, n)));
  }
  return newest;
}

function remove(p) {
  const bytes = sizeOf(p);
  try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { return 0; }
  return fs.existsSync(p) ? 0 : bytes;
}

/** Delete direct children of `dir` older than `maxAgeMs` that pass `match`. */
function sweepDir(dir, maxAgeMs, match, now) {
  let freed = 0;
  let files = 0;
  let entries = [];
  try { entries = fs.readdirSync(dir); } catch (e) { return { freed, files }; }
  for (const name of entries) {
    if (match && !match(name)) continue;
    const p = path.join(dir, name);
    if (now - newestMtime(p) < maxAgeMs) continue;
    const b = remove(p);
    if (b || !fs.existsSync(p)) { freed += b; files++; }
  }
  return { freed, files };
}

function create(opts = {}) {
  const DATA_DIR = opts.dataDir || process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  const TMP = opts.tmpDir || os.tmpdir();
  const HOME = opts.homeDir || os.homedir();
  const STORAGE = opts.storageDir || process.env.STORAGE_DIR || path.join(DATA_DIR, 'storage');
  const HIGH_PCT = opts.highPct || Math.min(98, Math.max(50, parseInt(process.env.DISK_CLEAN_HIGH_PCT || '85', 10)));
  const intervalMin = opts.intervalMin || Math.max(5, parseInt(process.env.DISK_CLEAN_INTERVAL_MIN || '30', 10));
  const diskInfo = opts.diskInfo || (() => {
    try { const s = fs.statfsSync(DATA_DIR); return { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize }; } catch (e) { return null; }
  });

  let timer = null;
  let last = null;

  function usedPct() {
    const d = diskInfo();
    if (!d || !d.totalBytes) return null;
    return Math.round(((d.totalBytes - d.freeBytes) / d.totalBytes) * 100);
  }

  /** One sweep. `force` runs the deep sweep regardless of how full the disk is. */
  function clean({ force = false, now = Date.now() } = {}) {
    const before = usedPct();
    const deep = force || (before !== null && before >= HIGH_PCT);
    const tmpAge = deep ? 10 * MIN : 2 * HOUR;
    const report = { at: now, deep, usedPctBefore: before, freedBytes: 0, removed: 0, details: {} };
    const add = (key, r) => { report.freedBytes += r.freed; report.removed += r.files; report.details[key] = r; };

    // 1. stale scratch in the OS temp dir
    add('tmp', sweepDir(TMP, tmpAge, (n) => TMP_PATTERNS.some((re) => re.test(n)), now));

    // 2. per-bot scratch folders: ladybug_<botId>/ keep the folder, drop its stale files
    let perBot = { freed: 0, files: 0 };
    try {
      for (const n of fs.readdirSync(TMP)) {
        if (!/^ladybug_[A-Za-z0-9_-]+$/.test(n) || /^ladybug_pair_/.test(n)) continue;
        const dir = path.join(TMP, n);
        let st; try { st = fs.lstatSync(dir); } catch (e) { continue; }
        if (!st.isDirectory()) continue;
        const r = sweepDir(dir, tmpAge, null, now);
        perBot.freed += r.freed; perBot.files += r.files;
      }
    } catch (e) { /* tmp unreadable */ }
    add('botTmp', perBot);

    // 3. half-finished Drive uploads and leftover session write temps
    add('uploadTmp', sweepDir(path.join(STORAGE, '.tmp'), HOUR, null, now));
    add('sessionTmp', sweepDir(path.join(DATA_DIR, 'sessions'), HOUR, (n) => n.endsWith('.tmp'), now));

    // 4. npm logs (always) and the npm download cache (only when the disk is nearly full)
    add('npmLogs', sweepDir(path.join(HOME, '.npm', '_logs'), 24 * HOUR, null, now));
    if (deep) {
      const cache = path.join(HOME, '.npm', '_cacache');
      const b = fs.existsSync(cache) ? remove(cache) : 0;
      add('npmCache', { freed: b, files: b ? 1 : 0 });
    }

    report.usedPctAfter = usedPct();
    last = report;
    if (report.freedBytes > 0) {
      console.log(`[disk] cleaned ${(report.freedBytes / 1048576).toFixed(1)} MB (${report.removed} item(s))${deep ? ' - deep sweep' : ''}`);
    }
    return report;
  }

  function start() {
    if (timer || String(process.env.DISK_CLEAN || '').toLowerCase() === 'off') return;
    setTimeout(() => { try { clean(); } catch (e) { console.error('[disk] clean failed:', e.message); } }, 60 * 1000).unref();
    timer = setInterval(() => { try { clean(); } catch (e) { console.error('[disk] clean failed:', e.message); } }, intervalMin * MIN);
    timer.unref();
  }

  function status() {
    const d = diskInfo();
    return {
      enabled: String(process.env.DISK_CLEAN || '').toLowerCase() !== 'off',
      intervalMin, highPct: HIGH_PCT,
      disk: d ? { totalBytes: d.totalBytes, freeBytes: d.freeBytes, usedPct: usedPct() } : null,
      last,
    };
  }

  return { clean, start, status };
}

module.exports = { create };
