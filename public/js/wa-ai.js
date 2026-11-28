/* Ladybug Chat - AI assistant for the WhatsApp console (bring your own key).
   ------------------------------------------------------------------------
   Three things stock WhatsApp Web cannot do:
     1. Suggest replies for the chat you are reading (three ready-to-send options).
     2. Summarise a long conversation: what was said, what is still open, what was promised.
     3. Rewrite your draft in a chosen tone before you send it.
   Plus voice-note transcription: an "AI text" button on incoming voice notes.

   Everything is opt-in. The key belongs to the account and is stored on the platform; the
   browser never sees it again after saving (the server returns only the last four characters).
   If no key is set the panel shows a short setup form instead of failing silently.

   Loaded before app.js; app.js calls WAAI.init(ctx) when the console is on screen. */
(function () {
  'use strict';

  let C = null;
  let cfg = null; // { configured, baseUrl, model, keyMask }
  let ar = null;
  let personaList = []; // [{ id, emoji, label, tagline, sample, romantic }]
  let people = null; // { people, counts, known, asked } from the first-contact question  // this bot's AI auto-respond settings { enabled, instructions, cooldownSec, maxPerHour }

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const SPARK = '<svg viewBox="0 0 24 24" width="24" height="24"><path fill="currentColor" d="M12 2l1.9 5.6L19.5 9.5 13.9 11.4 12 17l-1.9-5.6L4.5 9.5l5.6-1.9L12 2zm6.5 11l.9 2.6 2.6.9-2.6.9-.9 2.6-.9-2.6-2.6-.9 2.6-.9.9-2.6z"/></svg>';

  const TONES = ['shorter', 'friendlier', 'more formal', 'more apologetic', 'more confident'];
  const LANGS = ['English', 'Shona', 'Ndebele', 'Portuguese', 'French', 'Swahili', 'Spanish', 'Chichewa', 'Afrikaans', 'German'];

  /* One panel at a time, same rule the rest of the console follows. */
  function dlg(html) {
    document.querySelectorAll('#waApp > .wa-dialog-back').forEach((n) => n.remove());
    return C.dialog(html);
  }

  const chatName = () => {
    const c = (C.S.chats || []).find((x) => x.jid === C.S.jid);
    return (c && c.name) || C.S.jid || 'this chat';
  };

  /* ------------------------------------------------------------------ settings form */

  function settingsBlock() {
    if (cfg && cfg.configured) {
      return `<section class="wa-ai-sec">
        <div class="wa-ai-provider">
          <div><b>${esc(cfg.model)}</b><small>${esc(cfg.baseUrl)} &middot; key ${esc(cfg.keyMask)}</small>
            <small>Sees pictures: ${cfg.vision ? 'yes' : 'no (pick a vision model)'} &middot; Voice notes: ${esc(cfg.sttModel || 'off')} &middot; Draws pictures: ${cfg.imageModel ? esc(cfg.imageModel) : 'off'} &middot; Speaks: ${cfg.ttsModel ? esc(cfg.ttsModel) : 'off'}</small></div>
          <button class="wa-btn ghost sm" id="aiEdit">Change</button>
        </div>
        <p class="wa-note">Requests go straight from this server to your provider. Message text is only sent when you press a button below.</p>
      </section>`;
    }
    return `<section class="wa-ai-sec">
      <h4>Connect a provider</h4>
      <p class="wa-note">Ladybug does not ship an AI key. Paste your own OpenAI-compatible provider and the console will use it for this account only. <b>Groq has a free tier</b> that covers chat, voice notes, voice replies and picture reading — drawing works with no key at all.</p>
      <div class="wa-ai-presets">
        <button type="button" class="wa-btn ghost sm" data-preset="groq">Groq &middot; free</button>
        <button type="button" class="wa-btn ghost sm" data-preset="openrouter">OpenRouter</button>
        <button type="button" class="wa-btn ghost sm" data-preset="openai">OpenAI</button>
      </div>
      <label class="wa-field"><span>Base URL</span><input id="aiUrl" placeholder="https://api.groq.com/openai/v1" value="${esc((cfg && cfg.baseUrl) || '')}" autocomplete="off" spellcheck="false"></label>
      <label class="wa-field"><span>Model</span><input id="aiModel" placeholder="openai/gpt-oss-120b" value="${esc((cfg && cfg.model) || '')}" autocomplete="off" spellcheck="false"></label>
      <label class="wa-field"><span>API key</span><input id="aiKey" type="password" placeholder="gsk_... (free at console.groq.com)" autocomplete="off" spellcheck="false"></label>
      <label class="wa-field"><span>Image model (optional — leave blank for free drawing)</span><input id="aiImgModel" placeholder="blank = free Pollinations" value="${esc((cfg && cfg.imageModel) || '')}" autocomplete="off" spellcheck="false"></label>
      <label class="wa-field"><span>Voice note model (optional, default ${esc((cfg && cfg.sttDefault) || 'whisper-1')}): lets the AI understand voice notes</span><input id="aiSttModel" placeholder="${esc((cfg && cfg.sttDefault) || 'whisper-1')}" value="${esc((cfg && cfg.sttModel) || '')}" autocomplete="off" spellcheck="false"></label>
      <label class="wa-field"><span>Voice reply model (optional${cfg && cfg.ttsDefault ? ', e.g. ' + esc(cfg.ttsDefault) : ''}): lets the AI answer with a voice note</span><input id="aiTtsModel" placeholder="${esc((cfg && cfg.ttsDefault) || 'tts-1')}" value="${esc((cfg && cfg.ttsModel) || '')}" autocomplete="off" spellcheck="false"></label>
      <label class="wa-field"><span>Voice (optional, default ${esc((cfg && cfg.voiceDefault) || 'alloy')})</span><input id="aiTtsVoice" placeholder="${esc((cfg && cfg.voiceDefault) || 'alloy')}" value="${esc((cfg && cfg.ttsVoice) || '')}" autocomplete="off" spellcheck="false"></label>
      <p class="wa-note">Pictures people send are read with the main model above, so pick one that can see images (for example <code>openai/gpt-4o</code> on OpenRouter, or <code>meta-llama/llama-4-scout-17b-16e-instruct</code> on Groq). Leave the voice note model blank and it uses the provider's default. <b>Drawing needs no key</b>: with the image model blank the AI draws with the free Pollinations service. If a paid image model runs out of credit, drawing falls back to free automatically.</p>
      <div class="wa-ai-act"><button class="wa-btn" id="aiSave">Save provider</button>${cfg && cfg.configured ? '<button class="wa-btn ghost" id="aiRemove">Remove key</button>' : ''}</div>
      <p class="wa-note">Works with Groq, OpenAI, Together, OpenRouter, Fireworks, vLLM, LM Studio and anything else that speaks <code>/chat/completions</code>. https is required; http is allowed only for a local model on 127.0.0.1.</p>
    </section>`;
  }

  function wireSettings(box, redraw) {
    const save = async () => {
      const body = {
        baseUrl: (box.querySelector('#aiUrl') || {}).value || '',
        model: (box.querySelector('#aiModel') || {}).value || '',
        apiKey: (box.querySelector('#aiKey') || {}).value || '',
        imageModel: (box.querySelector('#aiImgModel') || {}).value || '',
        sttModel: (box.querySelector('#aiSttModel') || {}).value || '',
        ttsModel: (box.querySelector('#aiTtsModel') || {}).value || '',
        ttsVoice: (box.querySelector('#aiTtsVoice') || {}).value || '',
      };
      const btn = box.querySelector('#aiSave');
      if (btn) { btn.disabled = true; btn.textContent = 'Saving...'; }
      try {
        cfg = await C.api('/api/ai/settings', { method: 'POST', body });
        C.toast(cfg.configured ? 'AI provider saved' : 'Saved');
        redraw();
      } catch (e) {
        C.toast(e.message, 'err');
        if (btn) { btn.disabled = false; btn.textContent = 'Save provider'; }
      }
    };
    const s = box.querySelector('#aiSave'); if (s) s.onclick = save;
    // One-click presets. Groq is first because its free tier needs no card.
    const PRESETS = {
      groq: { url: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b', img: '', stt: 'whisper-large-v3', tts: 'canopylabs/orpheus-v1-english', voice: 'autumn' },
      openrouter: { url: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o', img: 'bytedance-seed/seedream-4.5', stt: 'openai/whisper-large-v3', tts: 'mistralai/voxtral-mini-tts-2603', voice: 'en_paul_neutral' },
      openai: { url: 'https://api.openai.com/v1', model: 'gpt-4o-mini', img: '', stt: 'whisper-1', tts: 'gpt-4o-mini-tts', voice: 'alloy' },
    };
    box.querySelectorAll('[data-preset]').forEach((b) => {
      b.onclick = () => {
        const p = PRESETS[b.dataset.preset]; if (!p) return;
        const set = (id, v) => { const el = box.querySelector(id); if (el) el.value = v; };
        set('#aiUrl', p.url); set('#aiModel', p.model); set('#aiImgModel', p.img);
        set('#aiSttModel', p.stt); set('#aiTtsModel', p.tts); set('#aiTtsVoice', p.voice);
        const k = box.querySelector('#aiKey'); if (k) k.focus();
        C.toast(b.dataset.preset === 'groq' ? 'Groq free preset filled — paste your free key' : 'Preset filled — paste your key');
      };
    });
    const e2 = box.querySelector('#aiEdit'); if (e2) e2.onclick = () => { cfg = Object.assign({}, cfg, { configured: false }); redraw(); };
    const r = box.querySelector('#aiRemove');
    if (r) r.onclick = async () => {
      if (!confirm('Remove the saved AI key? The AI buttons stop working until you add it again.')) return;
      try { cfg = await C.api('/api/ai/settings', { method: 'POST', body: { clear: true } }); C.toast('Key removed'); redraw(); }
      catch (e) { C.toast(e.message, 'err'); }
    };
  }

  /* ------------------------------------------------------------------ actions */

  function insertDraft(text) {
    const ta = document.getElementById('waText');
    if (!ta) return C.toast('Open a chat first', 'err');
    ta.value = text;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.focus();
    C.toast('Added to your message box');
  }

  async function run(box, action, extra) {
    const body = Object.assign({ action, jid: C.S.jid }, extra || {});
    return C.api(C.base + '/ai', { method: 'POST', body });
  }

  function peopleBlock() {
    if (!people || (!people.known && !people.asked)) return '<p class="wa-note">Nobody has answered yet. New contacts are greeted, then asked about themselves one playful question at a time. Everything is optional for them.</p>';
    const chips = (o) => Object.entries(o || {}).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, n]) => `<span class="wap-count">${esc(k)} ${n}</span>`).join(' ');
    const rows = (people.people || []).filter((p) => p.name || p.role || p.age || p.city || p.country).slice(0, 8)
      .map((p) => {
        const bits = [p.role, p.age ? p.age + ' yrs' : '', [p.city, p.country].filter(Boolean).join(', ')].filter(Boolean).map(esc).join(' &middot; ');
        return `<div class="wa-note"><b>${esc(p.name || '+' + p.number)}</b>${p.name ? ' (+' + esc(p.number) + ')' : ''}: ${bits}${p.status === 'asked' ? ' <i>(still chatting)</i>' : ''}</div>`;
      }).join('');
    return `<div class="wa-ai-label">Who is writing: ${people.known} finished, ${people.asked} in progress${people.avgAge ? ', average age ' + people.avgAge : ''}</div>
      <div>${chips(people.counts)}</div><div>${chips(people.places)}</div>${rows}
      <div class="wa-ai-act"><button class="wa-btn ghost sm" id="aiPeopleClear">Forget these answers</button></div>`;
  }

  function open() {
    const d = dlg('<h3>AI assistant</h3><div class="chat-empty">Loading...</div>');
    const box = d.querySelector('.wa-dialog');
    box.classList.add('wa-ai-dialog');

    const draw = () => {
      const hasChat = !!C.S.jid;
      box.innerHTML = `
        <div class="wa-gal-head"><h3>AI assistant</h3><button class="wa-icon-btn" data-x title="Close">&#10005;</button></div>
        ${settingsBlock()}
        ${cfg && cfg.configured ? `<section class="wa-ai-sec" id="aiAutoSec">
          <h4>Auto-respond <span class="wap-count">${ar && ar.enabled ? 'ON' : 'off'}</span></h4>
          <div class="wa-row" style="display:flex;align-items:center;justify-content:space-between;gap:12px">
            <span>Let the AI answer new customer messages by itself</span>
            <label class="wa-switch"><input type="checkbox" id="aiAutoOn" ${ar && ar.enabled ? 'checked' : ''}><i></i></label>
          </div>
          <label class="wa-field"><span>Voice notes back${cfg && cfg.ttsModel ? '' : ' (add a voice reply model in the provider settings first)'}</span>
            <select id="aiVoiceReply">
              ${[['mirror', 'Answer a voice note with a voice note'], ['always', 'Always answer with a voice note'], ['off', 'Never, text only']].map(([v, l]) => `<option value="${v}" ${((ar && ar.voiceReply) || 'mirror') === v ? 'selected' : ''}>${l}</option>`).join('')}
            </select>
          </label>
          <h4 style="margin-top:12px">Personality</h4>
          <div id="aiPersonas" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px">
            ${personaList.map((p) => `<button type="button" class="wa-btn ${((ar && ar.persona) || 'ladybug') === p.id ? '' : 'ghost'}" data-p="${esc(p.id)}" style="text-align:left;white-space:normal;line-height:1.25">
              <span style="font-size:20px">${esc(p.emoji)}</span> <b>${esc(p.label)}</b><br><small>${esc(p.tagline)}</small></button>`).join('')}
          </div>
          ${(() => { const cur = personaList.find((p) => p.id === ((ar && ar.persona) || 'ladybug')); return cur ? `<p class="wa-note">Sounds like: &ldquo;${esc(cur.sample)}&rdquo;${cur.romantic ? '<br><b>Adults only, PG.</b> It stays a friendly chat until the person tells Ladybug they are 18 or older (it asks their age), never gets explicit, and always says it is an AI if asked.' : ''}</p>` : ''; })()}
          <label class="wa-field"><span>Its name (optional, default Ladybug)</span>
            <input id="aiPersonaName" maxlength="30" placeholder="Ladybug" value="${esc((ar && ar.personaName) || '')}">
          </label>
          <label class="wa-field"><span>Optional: what should it know? (prices, hours, delivery, tone). Leave empty and just switch it on.</span>
            <textarea id="aiAutoInstr" rows="5" maxlength="1500" placeholder="We sell perfumes in Harare. Delivery $3 within the city, free over $40. Open Mon-Sat 8am-5pm. Payment by EcoCash or cash on delivery.">${esc((ar && ar.instructions) || '')}</textarea>
          </label>
          <div class="wa-row" style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:10px">
            <span>Get to know first-time contacts (fun, one question at a time)</span>
            <label class="wa-switch"><input type="checkbox" id="aiAskWho" ${!ar || ar.askWho !== false ? 'checked' : ''}><i></i></label>
          </div>
          <div class="wa-ai-act" id="aiFields" style="flex-wrap:wrap;gap:10px 16px">
            ${[['name', 'Name'], ['role', 'Student / business / ...'], ['age', 'Age'], ['location', 'City or country']].map(([k, l]) => `<label class="wa-check"><input type="checkbox" data-f="${k}" ${!ar || !Array.isArray(ar.fields) || ar.fields.includes(k) ? 'checked' : ''}> ${l}</label>`).join('')}
          </div>
          <label class="wa-field"><span>Options it offers for "who are you" (comma separated)</span>
            <input id="aiRoles" maxlength="200" value="${esc(((ar && ar.roles) || ['student', 'business owner', 'customer', 'other']).join(', '))}">
          </label>
          ${peopleBlock()}
          <div class="wa-ai-act"><button class="wa-btn" id="aiAutoSave">Save auto-respond</button></div>
          <p class="wa-note">Nothing to fill in: switch it on and Ladybug starts replying. Direct chats only, never groups. Your keyword rules and flows run first. It replies to everything, including voice notes and photos. If the AI provider fails, the built-in brain or your away message answers instead. Reply to a chat yourself and the bot stands down there. Each reply uses your AI provider key.</p>
        </section>` : ''}
        ${cfg && cfg.configured ? `<section class="wa-ai-sec">
          <h4>This chat ${hasChat ? '<span class="wap-count">' + esc(chatName()) + '</span>' : ''}</h4>
          ${hasChat ? '' : '<p class="wa-note bad">Open a conversation to use these.</p>'}
          <div class="wa-ai-act">
            <button class="wa-btn" id="aiReply" ${hasChat ? '' : 'disabled'}>Suggest replies</button>
            <button class="wa-btn ghost" id="aiSum" ${hasChat ? '' : 'disabled'}>Summarise chat</button>
          </div>
          <div class="wa-ai-out" id="aiOut"></div>
          <div class="wa-ai-rewrite">
            <label class="wa-field inline"><span>Rewrite my draft</span>
              <select id="aiTone">${TONES.map((t) => `<option value="${t}">${t}</option>`).join('')}</select>
            </label>
            <button class="wa-btn ghost sm" id="aiRw">Rewrite</button>
          </div>
          <div class="wa-ai-rewrite">
            <label class="wa-field inline"><span>Translate my draft</span>
              <select id="aiLang">${LANGS.map((l) => `<option value="${esc(l)}">${esc(l)}</option>`).join('')}</select>
            </label>
            <button class="wa-btn ghost sm" id="aiTr">Translate</button>
          </div>
          <p class="wa-note">Only the messages in this chat are sent, and only when you press one of these buttons.</p>
        </section>` : ''}
        <div class="wa-dialog-act"><button class="wa-btn" data-x>Done</button></div>`;

      box.querySelectorAll('[data-x]').forEach((b) => { b.onclick = () => d.remove(); });
      wireSettings(box, draw);

      const autoSave = async (extra) => {
        const on = box.querySelector('#aiAutoOn');
        const ins = box.querySelector('#aiAutoInstr');
        const ask = box.querySelector('#aiAskWho');
        const roles = box.querySelector('#aiRoles');
        const body = { aiReply: Object.assign({}, ar || {}, { enabled: !!(on && on.checked), instructions: ins ? ins.value : '', askWho: ask ? ask.checked : true, persona: (ar && ar.persona) || 'ladybug', voiceReply: (box.querySelector('#aiVoiceReply') || {}).value || 'mirror', personaName: (box.querySelector('#aiPersonaName') || {}).value || '', fields: Array.from(box.querySelectorAll('#aiFields [data-f]')).filter((x) => x.checked).map((x) => x.dataset.f), roles: roles ? roles.value : '' }, extra || {}) };
        const r = await C.api(C.base + '/automation', { method: 'POST', body });
        ar = (r.saved && r.saved.aiReply) || null;
        return r;
      };
      const aOn = box.querySelector('#aiAutoOn');
      if (aOn) aOn.onchange = async () => {
        try {
          const r = await autoSave();
          C.toast(ar && ar.enabled ? (r.applied ? 'AI auto-respond is ON' : 'AI auto-respond saved. It starts when the bot starts.') : 'AI auto-respond is off');
          draw();
        } catch (e) { aOn.checked = !aOn.checked; C.toast(e.message, 'err'); }
      };
      box.querySelectorAll('#aiPersonas [data-p]').forEach((b) => {
        b.onclick = async () => {
          try {
            await autoSave({ persona: b.dataset.p });
            C.toast('Personality: ' + b.textContent.trim().split('\n')[0].replace(/\s+/g, ' '));
            draw();
          } catch (e) { C.toast(e.message, 'err'); }
        };
      });
      const pc = box.querySelector('#aiPeopleClear');
      if (pc) pc.onclick = async () => {
        if (!confirm('Forget who these people said they were? They will be asked again next time they write.')) return;
        try { await C.api(C.base + '/ai/people/clear', { method: 'POST', body: {} }); people = null; C.toast('Cleared'); draw(); } catch (e) { C.toast(e.message, 'err'); }
      };
      const aSave = box.querySelector('#aiAutoSave');
      if (aSave) aSave.onclick = async () => {
        aSave.disabled = true;
        try { await autoSave(); C.toast('Saved'); } catch (e) { C.toast(e.message, 'err'); }
        aSave.disabled = false;
      };

      const out = box.querySelector('#aiOut');
      const busy = (btn, label) => { if (btn) { btn.disabled = true; btn.dataset.old = btn.textContent; btn.textContent = label; } };
      const done = (btn) => { if (btn) { btn.disabled = false; btn.textContent = btn.dataset.old || btn.textContent; } };

      const rep = box.querySelector('#aiReply');
      if (rep) rep.onclick = async () => {
        busy(rep, 'Thinking...');
        out.innerHTML = '<div class="wa-ai-wait">Writing suggestions...</div>';
        try {
          const r = await run(box, 'reply', { count: 3 });
          out.innerHTML = `<div class="wa-ai-label">Tap one to put it in the message box</div>` +
            r.replies.map((t) => `<button class="wa-ai-chip" data-t="${esc(t)}">${esc(t)}</button>`).join('') +
            `<div class="wa-ai-meta">${esc(r.model || '')}${r.sampled ? ' &middot; ' + r.sampled + ' messages read' : ''}</div>`;
          out.querySelectorAll('[data-t]').forEach((b) => { b.onclick = () => insertDraft(b.dataset.t); });
        } catch (e) { out.innerHTML = `<div class="wa-ai-err">${esc(e.message)}</div>`; }
        done(rep);
      };

      const sum = box.querySelector('#aiSum');
      if (sum) sum.onclick = async () => {
        busy(sum, 'Reading...');
        out.innerHTML = '<div class="wa-ai-wait">Summarising...</div>';
        try {
          const r = await run(box, 'summarize');
          out.innerHTML = `<div class="wa-ai-sum">${esc(r.text).replace(/\n/g, '<br>')}</div>
            <div class="wa-ai-act"><button class="wa-btn ghost sm" id="aiCopy">Copy</button></div>
            <div class="wa-ai-meta">${esc(r.model || '')}${r.sampled ? ' &middot; ' + r.sampled + ' messages read' : ''}</div>`;
          const cp = out.querySelector('#aiCopy');
          if (cp) cp.onclick = () => { navigator.clipboard.writeText(r.text).then(() => C.toast('Copied'), () => C.toast('Copy failed', 'err')); };
        } catch (e) { out.innerHTML = `<div class="wa-ai-err">${esc(e.message)}</div>`; }
        done(sum);
      };

      const tr = box.querySelector('#aiTr');
      if (tr) tr.onclick = async () => {
        const ta = document.getElementById('waText');
        const text = ta ? ta.value.trim() : '';
        if (!text) return C.toast('Type a draft in the message box first', 'err');
        busy(tr, 'Translating...');
        try {
          const r = await run(box, 'translate', { text, target: box.querySelector('#aiLang').value });
          out.innerHTML = `<div class="wa-ai-label">Translated to ${esc(r.target)}</div><div class="wa-ai-sum">${esc(r.text).replace(/\n/g, '<br>')}</div>
            <div class="wa-ai-act"><button class="wa-btn sm" id="aiUse">Use this</button><button class="wa-btn ghost sm" id="aiCopy">Copy</button></div>
            <div class="wa-ai-meta">${esc(r.model || '')}</div>`;
          out.querySelector('#aiUse').onclick = () => insertDraft(r.text);
          out.querySelector('#aiCopy').onclick = () => { navigator.clipboard.writeText(r.text).then(() => C.toast('Copied'), () => C.toast('Copy failed', 'err')); };
        } catch (e) { out.innerHTML = `<div class="wa-ai-err">${esc(e.message)}</div>`; }
        done(tr);
      };

      const rw = box.querySelector('#aiRw');
      if (rw) rw.onclick = async () => {
        const ta = document.getElementById('waText');
        const text = ta ? ta.value.trim() : '';
        if (!text) return C.toast('Type a draft in the message box first', 'err');
        busy(rw, 'Rewriting...');
        try {
          const r = await run(box, 'rewrite', { text, tone: box.querySelector('#aiTone').value });
          out.innerHTML = `<div class="wa-ai-label">${esc(r.tone)}</div><div class="wa-ai-sum">${esc(r.text).replace(/\n/g, '<br>')}</div>
            <div class="wa-ai-act"><button class="wa-btn sm" id="aiUse">Use this</button></div>`;
          out.querySelector('#aiUse').onclick = () => insertDraft(r.text);
        } catch (e) { out.innerHTML = `<div class="wa-ai-err">${esc(e.message)}</div>`; }
        done(rw);
      };
    };

    Promise.all([
      C.api('/api/ai/settings'),
      C.api(C.base + '/automation').catch(() => null),
      C.api(C.base + '/ai/people').catch(() => null),
      C.api('/api/ai/personas').catch(() => ({ personas: [] })),
    ]).then(([r, a, pe, pl]) => { people = pe; personaList = (pl && pl.personas) || []; cfg = r; ar = (a && (a.aiReply || (a.saved && a.saved.aiReply))) || null; draw(); })
      .catch((e) => { box.innerHTML = `<div class="wa-gal-head"><h3>AI assistant</h3><button class="wa-icon-btn" data-x>&#10005;</button></div><div class="chat-empty">${esc(e.message)}</div>`; box.querySelectorAll('[data-x]').forEach((b) => { b.onclick = () => d.remove(); }); });
  }

  /* ------------------------------------------------------------------ voice transcription */

  function transcribe(id) {
    const m = (C.S.msgs || []).find((x) => x.id === id);
    if (!m) return C.toast('That voice note is no longer in view', 'err');
    const d = dlg(`<h3>Transcribe voice note</h3><div class="chat-empty">Fetching the audio...</div>`);
    const box = d.querySelector('.wa-dialog');
    box.classList.add('wa-ai-dialog');
    (async () => {
      try {
        const media = await C.api(`${C.base}/media?jid=${encodeURIComponent(C.S.jid)}&id=${encodeURIComponent(id)}`);
        const data = media && (media.data || media.base64);
        if (!data) throw new Error('This voice note could not be downloaded (it may have expired).');
        box.innerHTML = `<div class="wa-gal-head"><h3>Transcribe voice note</h3><button class="wa-icon-btn" data-x>&#10005;</button></div><div class="chat-empty">Listening...</div>`;
        box.querySelectorAll('[data-x]').forEach((b) => { b.onclick = () => d.remove(); });
        const r = await C.api(C.base + '/ai', { method: 'POST', body: { action: 'transcribe', data, mime: (media && media.mime) || 'audio/ogg', name: 'voice.ogg' } });
        box.innerHTML = `<div class="wa-gal-head"><h3>Transcribe voice note</h3><button class="wa-icon-btn" data-x>&#10005;</button></div>
          <div class="wa-ai-sum">${esc(r.text).replace(/\n/g, '<br>')}</div>
          <div class="wa-dialog-act"><button class="wa-btn ghost" id="aiTrCopy">Copy</button><button class="wa-btn" data-x>Done</button></div>
          <div class="wa-ai-meta">${esc(r.model || '')}</div>`;
        box.querySelectorAll('[data-x]').forEach((b) => { b.onclick = () => d.remove(); });
        box.querySelector('#aiTrCopy').onclick = () => navigator.clipboard.writeText(r.text).then(() => C.toast('Copied'), () => C.toast('Copy failed', 'err'));
      } catch (e) {
        box.innerHTML = `<div class="wa-gal-head"><h3>Transcribe voice note</h3><button class="wa-icon-btn" data-x>&#10005;</button></div><div class="wa-ai-err">${esc(e.message)}</div>`;
        box.querySelectorAll('[data-x]').forEach((b) => { b.onclick = () => d.remove(); });
      }
    })();
  }

  /** Adds the "AI text" button under incoming voice notes, and keeps it out of the way otherwise. */
  function decorate(root) {
    if (!root || !cfg || !cfg.configured) return;
    root.querySelectorAll('.wa-voice[data-voice]').forEach((el) => {
      if (el.querySelector('.wa-ai-tr')) return;
      const id = el.dataset.voice;
      const m = (C.S.msgs || []).find((x) => x.id === id);
      if (!m || m.fromMe) return;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'wa-ai-tr';
      b.title = 'Transcribe this voice note with your AI provider';
      b.textContent = 'AI text';
      b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); transcribe(id); };
      el.appendChild(b);
    });
  }

  function init(ctx) {
    C = ctx;
    const rail = document.querySelector('.wa-rail');
    if (rail && !document.getElementById('waAiBtn')) {
      const b = document.createElement('button');
      b.className = 'wa-rail-btn'; b.id = 'waAiBtn'; b.title = 'AI assistant (replies, summary, rewrite, translate, transcription)';
      b.innerHTML = SPARK;
      b.onclick = open;
      rail.insertBefore(b, rail.querySelector('.wa-rail-grow'));
    }
    // Refresh the cached settings once, so voice bubbles can be decorated without opening the panel.
    C.api('/api/ai/settings').then((r) => { cfg = r; decorate(document.getElementById('waThread')); }).catch(() => {});
    if (window.WAX && typeof window.WAX.afterPaint === 'function') {
      const after = window.WAX.afterPaint;
      window.WAX.afterPaint = function (root) { try { after.apply(this, arguments); } catch (e) { /* ignore */ } decorate(root); };
    }
  }

  window.WAAI = { init, open, transcribe, decorate };
})();
