/**
 * Parental Guide HTTP API (/api/parental/*). The engine lives in lib/parental.js; this file is
 * only the doorway: it checks who is asking, links a child's number and removes it again.
 *
 * A child's number is linked with the normal pairing-code flow (POST /api/session/pair), so the
 * child's own phone has to type the code. These routes then turn that finished pairing into a
 * read-only guardian device.
 */
const parental = require('./parental');

function mount(deps) {
  const { app, requireAuth, db, bots, devices, sessiongen, sessioninfo, pairOwners, billing, uid,
    startBotFor, deleteBotFor, wipeSessionFolder } = deps;

  const fail = (res, e) => res.status(e.status || 400).json({ error: e.message });

  /** The child record, only if it belongs to the signed-in parent. */
  function own(req, res) {
    const c = parental.child(req.params.id);
    if (!c || c.userId !== req.user.id) { res.status(404).json({ error: 'That child device was not found.' }); return null; }
    return c;
  }

  app.get('/api/parental', requireAuth, (req, res) => {
    res.json({
      info: parental.info(),
      pass: parental.passFor(req.user),
      blocked: parental.canLink(req.user),
      children: parental.list(req.user.id),
    });
  });

  // Finish a pairing job started with POST /api/session/pair and turn it into a guarded child device.
  app.post('/api/parental/children', requireAuth, (req, res) => {
    try {
      const b = req.body || {};
      const blocked = parental.canLink(req.user);
      if (blocked) return res.status(402).json({ error: blocked, needsPass: !billing.featureActive(req.user, 'parental') });
      parental.checkConsent(b); // throws a friendly 400 before anything is created
      const job = pairOwners.get(String(b.jobId)) === req.user.id ? sessiongen.get(String(b.jobId)) : null;
      if (!job) return res.status(404).json({ error: 'Pairing job not found or expired. Start again.' });
      if (job.status !== 'ready' || !job.sessionId) return res.status(409).json({ error: 'WhatsApp has not confirmed the link yet.' });
      const clash = db.listBots().find((x) => x.sessionId && x.sessionId === job.sessionId);
      if (clash) return res.status(409).json({ error: 'This number is already linked to your account.' });

      const info = sessioninfo.decode(job.sessionId);
      const name = String(b.childName || (info && info.name) || 'My child').trim().slice(0, 40);
      const bot = {
        id: uid(), userId: req.user.id, name, sessionId: job.sessionId,
        autoRestart: true, createdAt: new Date().toISOString(), status: 'stopped', guardian: true,
      };
      db.addBot(bot);
      // The saved-devices list must never offer a child's session as a normal, writable bot.
      try { const d = (req.user.linkedDevices || []).find((x) => x.sessionId === job.sessionId); if (d) devices.remove(req.user, d.id); } catch (e) { /* best effort */ }
      parental.enroll(req.user, bot, { ...b, childName: name }, { ip: req.ip });
      const r = startBotFor(bot, req.user);
      pairOwners.delete(String(b.jobId));
      res.json({ ok: true, child: parental.view(parental.child(bot.id)), started: r.code === 200, startError: r.code === 200 ? null : (r.body && r.body.error) || null });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/parental/children/:id/report', requireAuth, (req, res) => {
    if (!own(req, res)) return;
    res.json({ report: parental.report(req.params.id, { days: req.query.days }), child: parental.view(parental.child(req.params.id)) });
  });

  app.get('/api/parental/children/:id/events', requireAuth, (req, res) => {
    if (!own(req, res)) return;
    const q = req.query || {};
    res.json({ events: parental.events(req.params.id, { limit: q.limit, minSev: parseInt(q.minSev, 10) || 0, cat: String(q.cat || ''), unacked: q.unacked === '1' }) });
  });

  app.post('/api/parental/children/:id/ack', requireAuth, (req, res) => {
    if (!own(req, res)) return;
    try { res.json({ ok: true, acked: parental.ack(req.params.id, String((req.body || {}).id || 'all')) }); } catch (e) { fail(res, e); }
  });

  app.patch('/api/parental/children/:id', requireAuth, (req, res) => {
    if (!own(req, res)) return;
    try {
      const c = parental.update(req.params.id, req.body || {});
      res.json({ ok: true, child: parental.view(c) });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/parental/children/:id/digest', requireAuth, (req, res) => {
    const c = own(req, res); if (!c) return;
    res.json({ text: parental.digestText(c, req.query.kind === 'weekly' ? 'weekly' : 'daily') });
  });

  app.get('/api/parental/children/:id/conversation', requireAuth, (req, res) => {
    if (!own(req, res)) return;
    try {
      const q = req.query || {};
      res.json(parental.conversation(req.params.id, String(q.jid || ''), { limit: q.limit, before: q.before }));
    } catch (e) { fail(res, e); }
  });

  app.get('/api/parental/children/:id/export', requireAuth, (req, res) => {
    if (!own(req, res)) return;
    const data = parental.exportData(req.params.id);
    res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="parental-guide-${req.params.id}.json"` });
    res.send(JSON.stringify(data, null, 2));
  });

  // Stop watching: forget the child, stop the device and wipe its session. It is never kept as a restorable device.
  app.delete('/api/parental/children/:id', requireAuth, (req, res) => {
    if (!own(req, res)) return;
    const bot = db.findBotById(req.params.id);
    parental.remove(req.params.id);
    if (bot) {
      const sid = bot.sessionId;
      try { bots.stop(bot.id); } catch (e) { /* already stopped */ }
      try { wipeSessionFolder(bot); } catch (e) { /* ignore */ }
      deleteBotFor(bot);
      try { const d = (req.user.linkedDevices || []).find((x) => x.sessionId === sid); if (d) devices.remove(req.user, d.id); } catch (e) { /* ignore */ }
    }
    res.json({ ok: true });
  });
}

module.exports = { mount };
