/**
 * App Suite: the data behind the installed app's Command Center.
 *
 * The website reads bots, usage, billing and activity through four separate calls. The
 * installed app needs one cheap call it can poll, so it can show fleet health, raise
 * alerts and send local notifications without hammering the server. Everything here is a
 * pure function over data the caller already has, so it is trivially testable and cannot
 * touch the disk.
 *
 *   buildOverview({ bots, unseen, usage, billing, now })
 *     -> { generatedAt, totals, bots[], attention[], plan, meters, unseen }
 *   diffOverviews(prev, next)
 *     -> alert objects for bots that changed state between two polls
 *
 * The same diff logic lives client-side in public/js/appplus.js; the test suite checks
 * both produce the same result so the two cannot drift apart.
 */

const HOUR = 3600 * 1000;
const SOON_MS = 48 * HOUR;

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

/** Is this status a state where the bot is doing its job? */
function isUp(b) {
  return !!b && b.running === true && b.status === 'running';
}

/**
 * 0-100 health score for a single bot.
 *   - stopped on purpose is not "unhealthy", it is idle (score null, label "idle")
 *   - crashed is 0
 *   - running starts at 100 and loses points for restarts, a recorded error, a missing
 *     session, a coin balance about to run out, and heavy resource use
 */
function healthOf(b, now = Date.now()) {
  if (!b) return { score: 0, label: 'unknown', flags: [] };
  const flags = [];
  if (b.suspendedReason) flags.push('suspended');
  if (!b.hasSession) flags.push('no-session');
  if (b.status === 'crashed') return { score: 0, label: 'crashed', flags: flags.concat('crashed') };
  if (b.status === 'starting') return { score: 60, label: 'starting', flags };
  if (b.status === 'stopping') return { score: 40, label: 'stopping', flags };
  if (!isUp(b)) return { score: null, label: b.suspendedReason ? 'suspended' : 'idle', flags };

  let score = 100;
  const restarts = Number(b.restarts) || 0;
  if (restarts > 0) { score -= Math.min(30, restarts * 6); flags.push('restarts'); }
  if (b.lastError) { score -= 15; flags.push('error'); }
  if (!b.hasSession) score -= 25;
  const paid = Number(b.coinPaidUntil) || 0;
  if (paid && paid - now < SOON_MS) { score -= 10; flags.push('expiring'); }
  const mem = b.resources && Number(b.resources.memMB != null ? b.resources.memMB : b.resources.mem);
  if (mem && mem > 900) { score -= 10; flags.push('memory'); }
  score = clamp(Math.round(score), 0, 100);
  return { score, label: score >= 85 ? 'great' : score >= 60 ? 'ok' : 'weak', flags };
}

/** Plain language rows for the "needs attention" list, most urgent first. */
function attentionFor(botViews, usage, now) {
  const out = [];
  for (const b of botViews) {
    const h = healthOf(b, now);
    if (b.status === 'crashed') {
      out.push({
        id: `crash:${b.id}`, kind: 'crashed', severity: 'high', botId: b.id,
        title: `${b.name} crashed`,
        detail: b.lastError ? String(b.lastError).slice(0, 140) : 'The bot stopped unexpectedly.',
        action: 'restart',
      });
    } else if (b.suspendedReason) {
      out.push({
        id: `susp:${b.id}`, kind: 'suspended', severity: 'high', botId: b.id,
        title: `${b.name} is suspended`,
        detail: String(b.suspendedReason).slice(0, 140),
        action: 'pay',
      });
    }
    if (isUp(b) && (Number(b.restarts) || 0) >= 3) {
      out.push({
        id: `loop:${b.id}`, kind: 'restart-loop', severity: 'medium', botId: b.id,
        title: `${b.name} keeps restarting`,
        detail: `${b.restarts} restarts so far. Check the logs for the cause.`,
        action: 'logs',
      });
    }
    const paid = Number(b.coinPaidUntil) || 0;
    if (isUp(b) && paid) {
      const left = paid - now;
      if (left > 0 && left < SOON_MS) {
        const hrs = Math.max(1, Math.round(left / HOUR));
        out.push({
          id: `exp:${b.id}`, kind: 'expiring', severity: 'medium', botId: b.id,
          title: `${b.name} runs out of coins soon`,
          detail: `About ${hrs} hour${hrs === 1 ? '' : 's'} of hosting left.`,
          action: 'pay',
        });
      }
    }
    if (!b.hasSession && h.label !== 'idle') {
      out.push({
        id: `sess:${b.id}`, kind: 'no-session', severity: 'low', botId: b.id,
        title: `${b.name} has no WhatsApp session`,
        detail: 'Link a number so it can come online.',
        action: 'open',
      });
    }
  }
  if (usage && usage.meters) {
    for (const key of ['messages', 'ai']) {
      const m = usage.meters[key];
      if (!m || !m.cap) continue;
      if (m.over) {
        out.push({
          id: `cap:${key}`, kind: 'limit', severity: 'high', botId: null,
          title: key === 'ai' ? 'AI replies limit reached' : 'Message limit reached',
          detail: `${m.used} of ${m.cap} used this month. Upgrade to keep going.`,
          action: 'plans',
        });
      } else if (m.warn) {
        out.push({
          id: `warn:${key}`, kind: 'limit-soon', severity: 'low', botId: null,
          title: key === 'ai' ? 'AI replies almost used up' : 'Messages almost used up',
          detail: `${m.pct}% of this month's allowance is gone.`,
          action: 'plans',
        });
      }
    }
  }
  const rank = { high: 0, medium: 1, low: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

function buildOverview({ bots = [], unseen = 0, usage = null, billing = null, now = Date.now() } = {}) {
  const rows = bots.map((b) => {
    const h = healthOf(b, now);
    return {
      id: b.id,
      name: b.name,
      status: b.status,
      running: isUp(b),
      startedAt: b.startedAt || null,
      uptimeMs: isUp(b) && b.startedAt ? Math.max(0, now - b.startedAt) : 0,
      restarts: Number(b.restarts) || 0,
      health: h.score,
      healthLabel: h.label,
      flags: h.flags,
      cpu: b.resources && b.resources.cpu != null ? b.resources.cpu : null,
      memMB: b.resources && (b.resources.memMB != null ? b.resources.memMB : b.resources.mem != null ? b.resources.mem : null),
      role: b.role || 'owner',
    };
  });
  const up = rows.filter((r) => r.running);
  const scored = rows.filter((r) => r.health != null);
  const totals = {
    total: rows.length,
    running: up.length,
    stopped: rows.filter((r) => r.status === 'stopped').length,
    crashed: rows.filter((r) => r.status === 'crashed').length,
    busy: rows.filter((r) => r.status === 'starting' || r.status === 'stopping').length,
    health: scored.length ? Math.round(scored.reduce((s, r) => s + r.health, 0) / scored.length) : null,
  };
  return {
    generatedAt: now,
    totals,
    bots: rows,
    attention: attentionFor(bots, usage, now),
    plan: usage && usage.plan ? { key: usage.plan.key, name: usage.plan.name } : null,
    meters: usage && usage.meters ? usage.meters : null,
    coins: billing ? (billing.totalCoins != null ? billing.totalCoins : billing.coins || 0) : null,
    unseen: Number(unseen) || 0,
  };
}

/**
 * Compare two overviews and say what the user should be told about.
 *   bot-down      a bot that was running is now crashed or stopped
 *   bot-crashed   any bot newly in the crashed state
 *   bot-up        a bot that was down is now running
 *   new-attention a high severity attention item that was not there before
 * The first poll (prev == null) never alerts, otherwise opening the app would be noisy.
 */
function diffOverviews(prev, next) {
  if (!prev || !next) return [];
  const alerts = [];
  const before = new Map((prev.bots || []).map((b) => [b.id, b]));
  for (const b of next.bots || []) {
    const was = before.get(b.id);
    if (!was) continue;
    if (b.status === 'crashed' && was.status !== 'crashed') {
      alerts.push({ type: 'bot-crashed', botId: b.id, title: `${b.name} crashed`, body: 'Open the app to restart it.' });
    } else if (was.running && !b.running && b.status === 'stopped') {
      alerts.push({ type: 'bot-down', botId: b.id, title: `${b.name} went offline`, body: 'The bot is no longer running.' });
    } else if (!was.running && b.running) {
      alerts.push({ type: 'bot-up', botId: b.id, title: `${b.name} is back online`, body: 'It is running again.' });
    }
  }
  const seen = new Set((prev.attention || []).map((a) => a.id));
  for (const a of next.attention || []) {
    if (a.severity === 'high' && !seen.has(a.id) && !alerts.some((x) => x.botId && x.botId === a.botId)) {
      alerts.push({ type: 'new-attention', botId: a.botId, title: a.title, body: a.detail });
    }
  }
  return alerts;
}

module.exports = { healthOf, attentionFor, buildOverview, diffOverviews, isUp, SOON_MS };
