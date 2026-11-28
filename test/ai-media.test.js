/**
 * AI auto-respond with pictures, voice notes and image generation.
 * Run: node test/ai-media.test.js
 * The provider is a local HTTP stub: no network, no key.
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const http = require('http');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ladybug-media-test-'));

const ai = require('../lib/wa-ai');
const book = require('../lib/wa-book');
const bots = require('../lib/bots');

(async () => {
  let pass = 0, fail = 0;
  const ok = (n, c, x) => { if (c) { pass++; console.log('  \u2713 ' + n); } else { fail++; console.log('  \u2717 ' + n + (x ? ' -> ' + x : '')); } };

  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const seen = { chat: [], images: [], audio: 0, audioModel: '', speech: [], active: 0, maxActive: 0 };
  let speechAs = 'ogg';
  let reply = 'Nice picture!';
  let rejectVision = false;
  let imageAs = 'b64';
  let port = 0;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/v1/chat/completions') {
        const body = JSON.parse(buf.toString('utf8'));
        seen.chat.push(body);
        const user = body.messages[body.messages.length - 1].content;
        if (rejectVision && Array.isArray(user)) { res.statusCode = 400; return res.end(JSON.stringify({ error: { message: 'image input not supported' } })); }
        return res.end(JSON.stringify({ model: 'stub', choices: [{ message: { content: reply } }], usage: {} }));
      }
      if (req.url === '/v1/audio/transcriptions') {
        seen.audio++;
        if (/application\/json/.test(String(req.headers['content-type'] || ''))) {
          // OpenRouter style: { model, input_audio: { data, format } }
          const body = JSON.parse(buf.toString('utf8'));
          seen.audioModel = body.model;
          seen.audioFormat = body.input_audio && body.input_audio.format;
          seen.audioBytes = body.input_audio && Buffer.from(body.input_audio.data, 'base64').length;
          return res.end(JSON.stringify({ text: 'Please send me the price list' }));
        }
        const m = /name="model"\r\n\r\n([^\r]+)/.exec(buf.toString('latin1'));
        seen.audioModel = m ? m[1] : '';
        return res.end(JSON.stringify({ text: 'Please send me the price list' }));
      }
      if (req.url === '/v1/images') {
        // OpenRouter style: { model, prompt, response_format, aspect_ratio }
        const body = JSON.parse(buf.toString('utf8'));
        seen.images.push(body);
        if (imageAs === 'url') return res.end(JSON.stringify({ created: 1, data: [{ media_type: 'image/png', url: `http://127.0.0.1:${port}/files/pic.png` }] }));
        if (imageAs === 'fail') { res.statusCode = 402; return res.end(JSON.stringify({ error: { code: 402, message: 'Insufficient credits' } })); }
        return res.end(JSON.stringify({ created: 1, data: [{ media_type: 'image/png', b64_json: PNG.toString('base64') }] }));
      }
      if (req.url === '/v1/images/generations') {
        const body = JSON.parse(buf.toString('utf8'));
        seen.images.push(body);
        if (imageAs === 'url') return res.end(JSON.stringify({ data: [{ url: `http://127.0.0.1:${port}/files/pic.png` }] }));
        if (imageAs === 'fail') { res.statusCode = 500; return res.end(JSON.stringify({ error: { message: 'boom' } })); }
        return res.end(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }));
      }
      if (req.url === '/v1/audio/speech') {
        const body = JSON.parse(buf.toString('utf8'));
        seen.speech.push(body);
        seen.active++; seen.maxActive = Math.max(seen.maxActive, seen.active);
        return setTimeout(() => {
          seen.active--;
          if (speechAs === 'fail') { res.statusCode = 500; res.setHeader('Content-Type', 'application/json'); return res.end('{"error":{"message":"tts down"}}'); }
          res.setHeader('Content-Type', 'audio/ogg');
          if (speechAs === 'mp3') return res.end(Buffer.concat([Buffer.from('ID3'), Buffer.alloc(40, 1)]));
          if (speechAs === 'wav') return res.end(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(44, 2)]));
          if (speechAs === 'junk') return res.end(Buffer.from('<html>nope</html>'));
          res.end(Buffer.concat([Buffer.from('OggS'), Buffer.alloc(60, 7)]));
        }, 40);
      }
      if (req.url.startsWith('/free/')) { res.setHeader('Content-Type', 'image/png'); return res.end(PNG); }
      if (req.url === '/files/pic.png') { res.setHeader('Content-Type', 'image/png'); return res.end(PNG); }
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  port = srv.address().port;
  const base = `http://127.0.0.1:${port}/v1`;
  process.env.LADYBUG_FREE_IMAGE = `http://127.0.0.1:${port}/free/`;
  const hist = [{ fromMe: false, text: 'hi' }, { fromMe: true, text: 'Hey!' }, { fromMe: false, text: '[image received]' }];
  const lastUser = () => seen.chat[seen.chat.length - 1].messages[1].content;
  const lastSys = () => seen.chat[seen.chat.length - 1].messages[0].content;

  console.log('\nsettings');
  let st = await ai.save('m1', { baseUrl: base, model: 'vision-1', apiKey: 'sk-test-12345678' });
  ok('image model defaults to empty', st.imageModel === '');
  ok('voice notes default to the provider transcription model', st.sttModel === 'whisper-1' && st.sttDefault === 'whisper-1', st.sttModel);
  ok('the provider is reported and vision is detected', st.provider === 'openai' && st.vision === false);
  st = await ai.save('m1', { baseUrl: base, model: 'vision-1', apiKey: '', imageModel: 'img-1', sttModel: 'stt-1' });
  ok('image and voice models are saved', st.imageModel === 'img-1' && st.sttModel === 'stt-1');
  st = await ai.save('m1', { baseUrl: base, model: 'vision-1', apiKey: '' });
  ok('leaving them out keeps the saved values', st.imageModel === 'img-1' && st.sttModel === 'stt-1');
  ok('the key is still never returned', !JSON.stringify(st).includes('sk-test-12345678'));

  console.log('\npictures');
  const media = { kind: 'image', mime: 'image/png', data: PNG.toString('base64') };
  reply = 'That looks like a tiny pixel.';
  let out = await ai.autoReply('m1', hist, '', { media });
  ok('the picture is attached to the last message', Array.isArray(lastUser()) && lastUser().some((p) => p.type === 'image_url' && p.image_url.url.startsWith('data:image/png;base64,')));
  ok('the model is told it can see', /you can see it/.test(lastSys()));
  ok('the reply comes back and saw=true', out.text === reply && out.saw === true);
  rejectVision = true;
  out = await ai.autoReply('m1', hist, '', { media });
  ok('a model without vision falls back to text only', typeof lastUser() === 'string' && out.saw === false && !!out.text);
  ok('the fallback prompt does not claim it can see', !/you can see it/.test(lastSys()));
  rejectVision = false;
  out = await ai.autoReply('m1', hist, '', { media: { kind: 'image', mime: 'application/x-evil', data: 'AAAA' } });
  ok('an unsupported picture type is ignored', typeof lastUser() === 'string' && out.saw === false);

  console.log('\nvoice notes');
  reply = 'Sure, sending it now.';
  out = await ai.autoReply('m1', [{ fromMe: false, text: '[voice received]' }], '', { media: { kind: 'voice', mime: 'audio/ogg', data: Buffer.from('fake-ogg').toString('base64') } });
  ok('the voice note was transcribed with the speech model', seen.audio === 1 && seen.audioModel === 'stt-1', seen.audioModel);
  ok('the spoken words reach the model', /Please send me the price list/.test(lastUser()));
  ok('the model is told it was a voice note', /was a voice note/.test(lastSys()) && out.heard === true);

  console.log('\ndrawing pictures');
  reply = 'Here is your ladybug! [[IMAGE: a red ladybug on a green leaf, macro photo]]';
  out = await ai.autoReply('m1', [{ fromMe: false, text: 'draw me a ladybug' }], '', {});
  ok('the model is told it can draw', /You CAN create pictures/.test(lastSys()));
  ok('the provider is asked for the picture', seen.images.length === 1 && seen.images[0].model === 'img-1' && /red ladybug/.test(seen.images[0].prompt));
  ok('the picture comes back as base64 png', out.image && out.image.mime === 'image/png' && Buffer.from(out.image.data, 'base64').equals(PNG));
  ok('the tag is removed from the caption', out.text === 'Here is your ladybug!');
  imageAs = 'url';
  out = await ai.autoReply('m1', [{ fromMe: false, text: 'draw me a ladybug' }], '', {});
  ok('a provider that answers with a URL works too', out.image && Buffer.from(out.image.data, 'base64').equals(PNG));
  imageAs = 'fail';
  out = await ai.autoReply('m1', [{ fromMe: false, text: 'draw me a ladybug' }], '', {});
  ok('a failed drawing keeps the text and flags the error', !out.image && !!out.imageError && out.text === 'Here is your ladybug!');
  reply = '[[IMAGE: a cat]]';
  out = await ai.autoReply('m1', [{ fromMe: false, text: 'draw a cat' }], '', {});
  ok('a tag with no caption still gets a human line when it fails', !!out.text && !/\[\[/.test(out.text));
  imageAs = 'b64';
  out = await ai.autoReply('m1', [{ fromMe: false, text: 'draw a cat' }], '', { canDraw: false });
  ok('drawing can be switched off per request (hourly cap)', !out.image && /cannot create pictures/.test(lastSys()));

  await ai.save('m2', { baseUrl: base, model: 'vision-1', apiKey: 'sk-test-12345678' });
  reply = 'Sure! [[IMAGE: a dog]]';
  const before = seen.images.length;
  out = await ai.autoReply('m2', [{ fromMe: false, text: 'draw a dog' }], '', {});
  ok('without an image model the free service draws and the tag never leaks', !!out.image && out.image.free === true && !/\[\[/.test(out.text));
  ok('without an image model the AI is still allowed to draw', /CAN create pictures/i.test(lastSys()));
  let free = null;
  try { free = await ai.generateImage('m2', 'a dog'); } catch (e) { free = e; }
  ok('generateImage without a model draws for free instead of failing', free && free.free === true && free.mime === 'image/png', free && free.message);

  console.log('\nbot -> platform');
  book.setAuto('bm', { aiReply: { enabled: true, askWho: false } });
  const ask = (m) => new Promise((resolve) => {
    bots._answerAiRequest({ botId: 'bm' }, { userId: 'm1' }, { connected: true, send: (x) => resolve(x) }, Object.assign({ id: 'r', jid: '263771111111@s.whatsapp.net' }, m));
  });
  reply = 'Lovely! [[IMAGE: a sunset over Harare]]';
  let r = await ask({ history: [{ fromMe: false, text: 'draw a sunset' }] });
  ok('the platform returns the text and the picture', r.type === 'ai-response' && r.text === 'Lovely!' && r.image && r.image.data);
  reply = 'I see a pixel.';
  r = await ask({ history: [{ fromMe: false, text: '[image received]' }], media });
  ok('a downloaded picture is passed to the model', Array.isArray(lastUser()) && r.text === 'I see a pixel.');
  r = await ask({ history: [{ fromMe: false, text: '[image received]' }], media: { kind: 'image', mime: 'image/png', data: 'not base64 !!' } });
  ok('malformed media is dropped, not trusted', typeof lastUser() === 'string' && !!r.text);
  r = await ask({ history: [{ fromMe: false, text: '[image received]' }], media: { kind: 'video', mime: 'video/mp4', data: 'AAAA' } });
  ok('other media kinds are never forwarded', typeof lastUser() === 'string');
  // The hourly picture cap: 20 per bot.
  reply = 'Here! [[IMAGE: a star]]';
  const have = seen.images.length;
  let got = 0;
  for (let i = 0; i < 22; i++) { const x = await ask({ history: [{ fromMe: false, text: 'draw a star' }] }); if (x.image) got++; }
  ok('picture generation is capped per bot per hour', got <= 19 && got >= 1 && seen.images.length - have === got, `got ${got}`);

  console.log('\nvoice replies');
  ok('speakable strips links, emoji and markdown', ai.speakable('*Hi* \u{1F41E} see https://x.co/a now_ok') === 'Hi see now ok', ai.speakable('*Hi* \u{1F41E} see https://x.co/a now_ok'));
  let sp = null; threw = false;
  try { await ai.speak('m2', 'hello there'); } catch (e) { threw = e.status === 409; }
  ok('speaking without a voice model answers 409', threw);
  await ai.save('m1', { baseUrl: base, model: 'vision-1', apiKey: '', ttsModel: 'tts-1', ttsVoice: 'nova' });
  ok('voice settings are saved and the key is kept', ai.settings('m1').ttsModel === 'tts-1' && ai.settings('m1').ttsVoice === 'nova');
  sp = await ai.speak('m1', 'Hello there, see you at five.');
  ok('an ogg file comes back as a voice note', sp.ptt === true && /ogg/.test(sp.mime) && Buffer.from(sp.data, 'base64').slice(0, 4).toString() === 'OggS');
  ok('the provider got the model, voice and opus format', seen.speech[0].model === 'tts-1' && seen.speech[0].voice === 'nova' && seen.speech[0].response_format === 'opus');
  speechAs = 'mp3'; sp = await ai.speak('m1', 'Hello there');
  ok('an mp3 answer goes out as a plain audio file', sp.ptt === false && sp.mime === 'audio/mpeg');
  speechAs = 'junk'; threw = false;
  try { await ai.speak('m1', 'Hello there'); } catch (e) { threw = /cannot play/.test(e.message); }
  ok('audio WhatsApp cannot play is refused', threw);
  speechAs = 'ogg';

  console.log('\nvoice replies through the platform');
  book.setAuto('bv', { aiReply: { enabled: true, askWho: false } });
  ok('voice replies default to mirror', book.autoFor('bv').aiReply.voiceReply === 'mirror');
  ok('junk voiceReply values fall back to mirror', book.cleanAiReply({ voiceReply: 'loud' }).voiceReply === 'mirror' && book.cleanAiReply({ voiceReply: 'off' }).voiceReply === 'off');
  const askV = (m) => new Promise((resolve) => {
    bots._answerAiRequest({ botId: 'bv' }, { userId: 'm1' }, { connected: true, send: (x) => resolve(x) }, Object.assign({ id: 'v', jid: '263772222222@s.whatsapp.net' }, m));
  });
  reply = 'Sure, the price list is on its way.';
  let v = await askV({ history: [{ fromMe: false, text: '[voice received]' }], kind: 'voice' });
  ok('a voice note is answered with a voice note (text kept as the fallback)', v.audio && v.audio.ptt === true && v.text === reply);
  v = await askV({ history: [{ fromMe: false, text: 'how much?' }], kind: undefined });
  ok('typed message in mirror mode gets text only', !v.audio && v.text === reply);
  book.setAuto('bv', { aiReply: { enabled: true, askWho: false, voiceReply: 'always' } });
  v = await askV({ history: [{ fromMe: false, text: 'how much?' }] });
  ok('always mode speaks every reply', !!v.audio);
  book.setAuto('bv', { aiReply: { enabled: true, askWho: false, voiceReply: 'off' } });
  v = await askV({ history: [{ fromMe: false, text: '[voice received]' }], kind: 'voice' });
  ok('off mode never speaks', !v.audio && !!v.text);
  book.setAuto('bv', { aiReply: { enabled: true, askWho: false, voiceReply: 'always' } });
  speechAs = 'fail';
  v = await askV({ history: [{ fromMe: false, text: 'how much?' }] });
  ok('a failing voice provider falls back to text', !v.audio && v.text === reply);
  speechAs = 'ogg';
  reply = 'x'.repeat(590) + ' end';
  v = await askV({ history: [{ fromMe: false, text: 'long one' }] });
  ok('very long replies stay text', !v.audio);
  reply = 'Short answer.';
  seen.maxActive = 0;
  const batch = await Promise.all([1, 2, 3, 4].map((i) => askV({ history: [{ fromMe: false, text: 'q' + i }] })));
  ok('four simultaneous voice replies all come out', batch.every((x) => !!x.audio));
  ok('but the voice provider only ever handles ONE at a time', seen.maxActive === 1, 'max concurrent ' + seen.maxActive);

  console.log('\nopenrouter');
  // OpenRouter namespaces model ids and uses its own paths/bodies. The stub stands in for
  // openrouter.ai so nothing leaves the machine.
  const realFetch = global.fetch;
  global.fetch = (url, opts) => {
    const u = String(url);
    const OR = 'https://openrouter.ai/api/v1';
    if (u.startsWith(OR)) return realFetch(base + u.slice(OR.length), opts);
    return realFetch(url, opts);
  };
  ok('openrouter is recognised from the base URL', ai.providerOf({ baseUrl: 'https://openrouter.ai/api/v1' }) === 'openrouter' && ai.providerOf({ baseUrl: 'https://api.openai.com/v1' }) === 'openai');
  ok('openrouter gets a namespaced transcription model by default', ai.sttModelFor({ baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o' }) === 'openai/whisper-large-v3');
  ok('vision models are recognised by name', ai.seesPictures('openai/gpt-4o') && ai.seesPictures('google/gemini-2.5-flash') && !ai.seesPictures('meta-llama/llama-3.1-8b-instruct'));
  ok('audio containers map to the names providers expect', ai.audioFormat('audio/ogg; codecs=opus') === 'ogg' && ai.audioFormat('audio/mpeg') === 'mp3' && ai.audioFormat('audio/mp4') === 'm4a');
  // Config written straight into the store: the stub host is not openrouter.ai, so save() would reject it.
  require('../lib/store').data.ai = require('../lib/store').data.ai || {};
  require('../lib/store').data.ai.or = { baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o', apiKey: 'sk-or-v1-test1234', imageModel: 'bytedance-seed/seedream-4.5', sttModel: '', ttsModel: 'mistralai/voxtral-mini-tts-2603', ttsVoice: '', updatedAt: Date.now() };
  st = ai.settings('or');
  ok('the console is told it can see pictures', st.vision === true && st.provider === 'openrouter');
  ok('openrouter defaults are offered to the console', st.sttModel === 'openai/whisper-large-v3' && st.imageDefault === 'bytedance-seed/seedream-4.5' && st.voiceDefault === 'en_paul_neutral');
  seen.audioFormat = '';
  out = await ai.autoReply('or', [{ fromMe: false, text: '[voice received]' }], '', { media: { kind: 'voice', mime: 'audio/ogg; codecs=opus', data: Buffer.from('fake-ogg').toString('base64') } });
  ok('the voice note is sent as inline base64 JSON with the bare format', seen.audioModel === 'openai/whisper-large-v3' && seen.audioFormat === 'ogg' && seen.audioBytes === 8, `${seen.audioModel} / ${seen.audioFormat}`);
  ok('the transcription still reaches the model', /Please send me the price list/.test(lastUser()) && out.heard === true);
  reply = 'Here you go! [[IMAGE: a red ladybug]]';
  const beforeOr = seen.images.length;
  out = await ai.autoReply('or', [{ fromMe: false, text: 'draw a ladybug' }], '', {});
  const orAsk = seen.images[beforeOr];
  ok('drawing uses POST /images with response_format', !!orAsk && orAsk.response_format === 'url' && orAsk.model === 'bytedance-seed/seedream-4.5' && orAsk.aspect_ratio === '1:1');
  ok('the openrouter picture comes back', out.image && out.image.mime === 'image/png' && Buffer.from(out.image.data, 'base64').equals(PNG));
  imageAs = 'fail';
  out = await ai.autoReply('or', [{ fromMe: false, text: 'draw a ladybug' }], '', {});
  ok('an out-of-credit provider still draws, using the free service', !!out.image && out.image.free === true && out.image.model === 'pollinations/flux', String(out.imageError || (out.image && out.image.model)));
  imageAs = 'b64';
  speechAs = 'mp3';
  sp = await ai.speak('or', 'Hello there');
  ok('openrouter speech asks for mp3 and a real voice', seen.speech[seen.speech.length - 1].response_format === 'mp3' && seen.speech[seen.speech.length - 1].voice === 'en_paul_neutral');
  ok('the mp3 goes out as a plain audio file', sp.ptt === false && sp.mime === 'audio/mpeg');
  speechAs = 'ogg';
  global.fetch = realFetch;

  console.log('\ngroq (free tier)');
  global.fetch = (url, opts) => {
    const u = String(url);
    const GQ = 'https://api.groq.com/openai/v1';
    if (u.startsWith(GQ)) return realFetch(base + u.slice(GQ.length), opts);
    return realFetch(url, opts);
  };
  ok('groq is recognised from the base URL', ai.providerOf({ baseUrl: 'https://api.groq.com/openai/v1' }) === 'groq');
  ok('groq offers free transcription and speech defaults', ai.sttModelFor({ baseUrl: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b' }) === 'whisper-large-v3'
    && ai.ttsModelFor({ baseUrl: 'https://api.groq.com/openai/v1' }) === 'canopylabs/orpheus-v1-english');
  ok('groq vision models are recognised', ai.seesPictures('meta-llama/llama-4-scout-17b-16e-instruct'));
  require('../lib/store').data.ai.gq = { baseUrl: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b', apiKey: 'gsk_test1234', imageModel: '', sttModel: '', ttsModel: '', ttsVoice: '', updatedAt: Date.now() };
  st = ai.settings('gq');
  ok('the console shows free voice replies and free drawing', st.provider === 'groq' && st.ttsModel === 'canopylabs/orpheus-v1-english' && st.freeImage === true);
  seen.audioModel = '';
  out = await ai.autoReply('gq', [{ fromMe: false, text: '[voice received]' }], '', { media: { kind: 'voice', mime: 'audio/ogg; codecs=opus', data: Buffer.from('fake-ogg').toString('base64') } });
  ok('groq transcription uses multipart with whisper-large-v3', seen.audioModel === 'whisper-large-v3' && out.heard === true, seen.audioModel);
  reply = 'Here you go! [[IMAGE: a red ladybug]]';
  out = await ai.autoReply('gq', [{ fromMe: false, text: 'draw a ladybug' }], '', {});
  ok('with no image model the picture is drawn for free', !!out.image && out.image.free === true && out.image.mime === 'image/png', String(out.imageError || JSON.stringify(out.image)));
  speechAs = 'wav';
  const sp2 = await ai.speak('gq', 'Hello there');
  const gqAsk = seen.speech[seen.speech.length - 1];
  ok('groq speech asks for wav and the autumn voice', gqAsk.response_format === 'wav' && gqAsk.voice === 'autumn' && gqAsk.model === 'canopylabs/orpheus-v1-english');
  ok('the wav goes out as a plain audio file', sp2.ptt === false && sp2.mime === 'audio/wav');
  speechAs = 'ogg';
  global.fetch = realFetch;

  srv.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
