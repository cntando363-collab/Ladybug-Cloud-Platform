/**
 * YTStream (RapidAPI) client.
 *
 * The MCP block people paste into Claude/Cursor is only an AI-client wrapper.
 * The bot talks to the same service over plain REST:
 *
 *   GET https://ytstream-download-youtube-videos.p.rapidapi.com/dl?id=<videoId>
 *   headers: X-RapidAPI-Key, X-RapidAPI-Host
 *
 * Response: { status, title, thumbnail[], formats[], adaptiveFormats[] }
 * Each format carries a ready-to-use googlevideo URL.
 *
 * Configure with:
 *   YTSTREAM_API_KEY=...            (required to enable)
 *   YTSTREAM_HOST=...               (optional override)
 */

const HOST = String(
  process.env.YTSTREAM_HOST || 'ytstream-download-youtube-videos.p.rapidapi.com'
).trim();
const KEY = String(process.env.YTSTREAM_API_KEY || '').trim();
const BASE = `https://${HOST}`;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// Audio itags, best first: 140 = m4a 128k, 251 = opus 160k, 250/249 = lower opus.
const AUDIO_PREFERENCE = [140, 251, 250, 249];

function enabled() {
  return Boolean(KEY && HOST);
}

function videoIdOf(input) {
  const text = String(input || '').trim();
  const patterns = [
    /(?:youtube\.com\/(?:watch\?.*?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/i,
    /^([a-zA-Z0-9_-]{11})$/,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) return match[1];
  }
  return null;
}

function thumbOf(data) {
  const list = Array.isArray(data?.thumbnail) ? data.thumbnail : [];
  const url = list[0]?.url;
  return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null;
}

function hasVideo(mimeType) {
  return /^video\//i.test(String(mimeType || ''));
}

function hasAudio(mimeType) {
  return /^audio\//i.test(String(mimeType || ''));
}

function allFormats(data) {
  const out = [];
  for (const list of [data?.formats, data?.adaptiveFormats]) {
    if (Array.isArray(list)) out.push(...list);
  }
  return out.filter((f) => f && typeof f.url === 'string' && /^https?:\/\//i.test(f.url));
}

function pickAudioUrl(data) {
  const formats = allFormats(data);
  for (const itag of AUDIO_PREFERENCE) {
    const hit = formats.find((f) => Number(f.itag) === itag && hasAudio(f.mimeType));
    if (hit) return hit.url;
  }
  const audioOnly = formats.find((f) => hasAudio(f.mimeType) && !hasVideo(f.mimeType));
  return audioOnly?.url || null;
}

function pickVideoUrl(data, quality) {
  const formats = allFormats(data).filter((f) => hasVideo(f.mimeType) && hasAudio(f.mimeType));
  if (!formats.length) {
    // Fall back to a progressive stream even if YouTube only exposed it as video-only.
    const videoOnly = allFormats(data).filter((f) => hasVideo(f.mimeType));
    if (!videoOnly.length) return null;
    videoOnly.sort((a, b) => (Number(b.height) || 0) - (Number(a.height) || 0));
    return videoOnly[0].url;
  }
  const wanted = parseInt(String(quality || '').replace(/\D/g, ''), 10) || 720;
  const heightOf = (f) => Number(f.height) || parseInt(String(f.qualityLabel || ''), 10) || 0;
  const atMost = formats
    .filter((f) => heightOf(f) && heightOf(f) <= wanted)
    .sort((a, b) => heightOf(b) - heightOf(a));
  if (atMost.length) return atMost[0].url;
  const smallest = formats.sort((a, b) => heightOf(a) - heightOf(b));
  return smallest[0].url;
}

async function fetchInfo(input) {
  if (!enabled()) throw new Error('YTStream is not configured (YTSTREAM_API_KEY missing)');
  const id = videoIdOf(input);
  if (!id) throw new Error('YTStream needs a YouTube video id or URL');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  let res;
  try {
    res = await fetch(`${BASE}/dl?id=${encodeURIComponent(id)}`, {
      signal: controller.signal,
      headers: {
        'X-RapidAPI-Key': KEY,
        'X-RapidAPI-Host': HOST,
        Accept: 'application/json',
        'User-Agent': UA,
      },
    });
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 429) throw new Error('YTStream quota reached (429)');
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  if (!res.ok || !data || data.status !== 'OK') {
    throw new Error(
      (data && (data.message || data.error)) || `YTStream HTTP ${res.status}`
    );
  }
  return data;
}

/** Audio download descriptor, shaped for commands/media/song.js */
async function audio(input) {
  const data = await fetchInfo(input);
  const download = pickAudioUrl(data);
  if (!download) throw new Error('YTStream returned no audio stream');
  return {
    download,
    title: data.title || null,
    thumbnail: thumbOf(data),
    referer: 'https://www.youtube.com/',
    // googlevideo links are usually bound to the caller's IP. We still try them, but
    // the caller must not reject them up-front the way it rejects other IP-locked CDNs.
    allowLockedCdn: true,
  };
}

/** Video download descriptor, shaped for commands/media/video.js */
async function video(input, quality = '720') {
  const data = await fetchInfo(input);
  const dl_url = pickVideoUrl(data, quality);
  if (!dl_url) throw new Error('YTStream returned no video stream');
  return {
    title: data.title || 'Video',
    dl_url,
    sourceUrl: `https://www.youtube.com/watch?v=${videoIdOf(input) || ''}`,
    allowLockedCdn: true,
  };
}

module.exports = { enabled, audio, video, fetchInfo, videoIdOf, pickAudioUrl, pickVideoUrl, HOST };
