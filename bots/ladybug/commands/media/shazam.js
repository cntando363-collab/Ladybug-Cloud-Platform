/**
 * Shazam Command - identify a song from a voice note, audio, video or link.
 *
 *   .shazam                 reply to an audio / voice note / video
 *   .shazam 30              ...listen from second 30
 *   .shazam <url>           identify from a public audio/video link
 *   .shazam status          is the Shazam service configured?
 *
 * Talks to the Ladybug API (https://lbapis.opik.net):
 *   POST /v1/shazam/recognize   multipart: file | url, retries, start
 *   GET  /v1/shazam/status
 * Auth: X-API-Key header.
 *
 * Configure on the bot's environment:
 *   LB_API_URL=https://lbapis.opik.net   (default)
 *   LB_API_KEY=...                       (required)
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { downloadMediaMessage } = require('@whiskeysockets/baileys');
const config = require('../../config');
const theme = require('../../utils/ladybugTheme');
const { getTempDir, deleteTempFiles } = require('../../utils/tempManager');

const API_URL = String(process.env.LB_API_URL || config.lbApiUrl || 'https://lbapis.opik.net').replace(/\/$/, '');
const API_KEY = String(process.env.LB_API_KEY || config.lbApiKey || '').trim();

const MAX_INPUT_BYTES = 50 * 1024 * 1024; // refuse to download anything bigger
const CLIP_SECONDS = 20; // Shazam only needs a few seconds; keep uploads small
const REQUEST_TIMEOUT_MS = 90 * 1000;

function getFfmpeg() {
  try {
    return require('../../utils/ffmpeg').getFfmpegPath() || 'ffmpeg';
  } catch (_) {
    return 'ffmpeg';
  }
}

/** Cut a short mono mp3 clip starting at `start` seconds. Resolves false on any failure. */
function makeClip(input, output, start) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (!done) {
        done = true;
        resolve(ok);
      }
    };
    try {
      const args = ['-y', '-ss', String(start || 0), '-i', input, '-t', String(CLIP_SECONDS), '-vn', '-ac', '1', '-ar', '44100', '-b:a', '128k', output];
      const proc = spawn(getFfmpeg(), args, { stdio: 'ignore', windowsHide: true });
      const timer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch (_) { /* ignore */ }
        finish(false);
      }, 60 * 1000);
      proc.on('error', () => { clearTimeout(timer); finish(false); });
      proc.on('close', (code) => {
        clearTimeout(timer);
        finish(code === 0 && fs.existsSync(output) && fs.statSync(output).size > 1000);
      });
    } catch (_) {
      finish(false);
    }
  });
}

/** Find the audio/video message: the quoted one first, then the command message itself. */
function findMedia(msg) {
  const ctx = msg.message?.extendedTextMessage?.contextInfo
    || msg.message?.audioMessage?.contextInfo
    || msg.message?.videoMessage?.contextInfo
    || msg.message?.documentMessage?.contextInfo;

  const candidates = [];
  if (ctx?.quotedMessage) {
    candidates.push({
      key: { remoteJid: msg.key.remoteJid, id: ctx.stanzaId, participant: ctx.participant },
      message: ctx.quotedMessage,
    });
  }
  candidates.push(msg);

  for (const target of candidates) {
    const m = target.message || {};
    const media = m.audioMessage || m.videoMessage || m.ptvMessage
      || (m.documentMessage && /^(audio|video)\//.test(m.documentMessage.mimetype || '') ? m.documentMessage : null);
    if (media) return { target, media };
  }
  return null;
}

async function apiFetch(pathname, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${API_URL}${pathname}`, {
      ...init,
      headers: { 'X-API-Key': API_KEY, Accept: 'application/json', ...(init.headers || {}) },
      signal: controller.signal,
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (_) { data = { raw: text.slice(0, 300) }; }
    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

function errorText(res) {
  const d = res?.data || {};
  const detail = typeof d.detail === 'string' ? d.detail : d.error || d.message || '';
  if (res.status === 401 || res.status === 403) return 'The Shazam API key was rejected. Ask the owner to check LB_API_KEY.';
  if (res.status === 429) return 'Shazam is rate limited right now. Try again in a minute.';
  if (res.status === 413) return 'That file is too large. Send a shorter clip.';
  if (res.status === 422) return 'The API could not read that file. Try a clearer or shorter clip.';
  return detail ? String(detail).slice(0, 200) : `Shazam service error (HTTP ${res.status}).`;
}

/** Normalise the response. Handles the Ladybug API shape, plus raw/wrapped Shazam shapes as a fallback. */
function parseResult(data) {
  // Ladybug API shape: { success, matched, title, artist, album, label, released, genre, cover, shazam_url, apple_music, spotify }
  if (data && typeof data === 'object' && data.matched === false) return null;
  if (data && data.title && data.artist) {
    const spot = data.spotify || data.spotify_url || '';
    return {
      title: data.title,
      artist: data.artist,
      album: data.album || '',
      label: data.label || '',
      released: data.released || '',
      genre: data.genre || '',
      cover: data.cover || '',
      link: data.shazam_url || '',
      spotify: /^https?:/.test(spot) ? spot : '',
      appleMusic: /^https?:\/\/music\.apple\.com/.test(data.apple_music || '') ? data.apple_music : '',
    };
  }
  const root = data?.result || data?.data || data || {};
  const track = root.track || root.result?.track || (root.title ? root : null);
  if (!track || !(track.title || track.name)) return null;

  const meta = {};
  for (const section of track.sections || []) {
    for (const item of section.metadata || []) {
      if (item?.title) meta[String(item.title).toLowerCase()] = item.text;
    }
  }

  const providers = track.hub?.providers || [];
  const spotify = providers.find((p) => /spotify/i.test(p.type || ''))?.actions?.find((a) => a.uri)?.uri;
  const appleMusic = track.hub?.options?.flatMap((o) => o.actions || []).find((a) => /music\.apple\.com/.test(a.uri || ''))?.uri;

  return {
    title: track.title || track.name,
    artist: track.subtitle || track.artist || track.artists?.[0]?.name || 'Unknown artist',
    album: meta.album || track.album || '',
    label: meta.label || '',
    released: meta.released || track.release_date || '',
    genre: track.genres?.primary || track.genre || '',
    cover: track.images?.coverarthq || track.images?.coverart || track.image || track.cover || '',
    link: track.share?.href || track.url || (track.key ? `https://www.shazam.com/track/${track.key}` : ''),
    spotify: spotify && /^https?:/.test(spotify) ? spotify : '',
    appleMusic: appleMusic || '',
  };
}

function formatResult(t) {
  let text = `${theme.header('Shazam')}\n`;
  text += `${theme.row('🎵', 'Title', t.title)}\n`;
  text += `${theme.row('👤', 'Artist', t.artist)}\n`;
  if (t.album) text += `${theme.row('💿', 'Album', t.album)}\n`;
  if (t.genre) text += `${theme.row('🎼', 'Genre', t.genre)}\n`;
  if (t.released) text += `${theme.row('📅', 'Released', t.released)}\n`;
  if (t.label) text += `${theme.row('🏷️', 'Label', t.label)}\n`;
  if (t.link || t.spotify || t.appleMusic) text += `${theme.divider()}\n`;
  if (t.link) text += `${theme.row('🔗', 'Shazam', t.link)}\n`;
  if (t.spotify) text += `${theme.row('🟢', 'Spotify', t.spotify)}\n`;
  if (t.appleMusic) text += `${theme.row('🍎', 'Apple Music', t.appleMusic)}\n`;
  text += theme.footer(`_Want the song? Try ${config.prefix}song ${t.title} ${t.artist}_`);
  return text;
}

module.exports = {
  name: 'shazam',
  aliases: ['whatsong', 'findsong', 'identify', 'songid', 'recognize'],
  category: 'media',
  description: 'Identify a song from audio, a voice note, a video or a link',
  usage: '.shazam (reply to audio/video) [start second] | .shazam <url> | .shazam status',

  async execute(sock, msg, args, extra) {
    const chatId = extra?.from || msg.key.remoteJid;
    const reply = extra?.reply || ((text) => sock.sendMessage(chatId, { text }, { quoted: msg }));
    const react = (emoji) => sock.sendMessage(chatId, { react: { text: emoji, key: msg.key } }).catch(() => {});
    const prefix = config.prefix || '.';

    if (!API_KEY) {
      return reply(`${theme.ICON.warn} Shazam is not set up yet. The owner needs to add *LB_API_KEY* (Ladybug API key) to the bot's environment.`);
    }

    const tempFiles = [];
    try {
      // .shazam status
      if ((args[0] || '').toLowerCase() === 'status') {
        const res = await apiFetch('/v1/shazam/status');
        if (!res.ok) return reply(`${theme.ICON.cross} ${errorText(res)}`);
        const d = res.data || {};
        let text = `${theme.header('Shazam Status')}\n`;
        text += `${theme.row(theme.ICON.net, 'API', API_URL.replace(/^https?:\/\//, ''))}\n`;
        text += `${theme.row(theme.ICON.ok, 'Enabled', d.enabled && d.configured ? 'yes' : 'no')}\n`;
        if (d.usable !== undefined) text += `${theme.row(theme.ICON.bolt, 'Usable keys', `${d.usable}/${d.keys ?? d.usable}`)}\n`;
        if (d.max_mb) text += `${theme.row(theme.ICON.disk, 'Max audio', `${d.max_mb} MB`)}\n`;
        if (d.max_video_mb) text += `${theme.row(theme.ICON.disk, 'Max video', `${d.max_video_mb} MB`)}\n`;
        text += theme.footer();
        return reply(text);
      }

      // Parse args: an optional URL and an optional start second.
      const url = args.find((a) => /^https?:\/\//i.test(a));
      const startArg = args.find((a) => /^\d+(\.\d+)?$/.test(a));
      const start = Math.min(Math.max(startArg ? parseFloat(startArg) : 0, 0), 3600);

      let res;
      await react('🎧');

      if (url) {
        const qs = new URLSearchParams({ url, retries: '2', start: String(start) });
        res = await apiFetch(`/v1/shazam/recognize?${qs}`);
      } else {
        const found = findMedia(msg);
        if (!found) {
          await react('❌');
          return reply(
            `${theme.ICON.bug} Reply to an *audio*, *voice note* or *video* with *${prefix}shazam*, or send a link:\n` +
            `${prefix}shazam https://example.com/clip.mp3\n\n` +
            `_Tip: ${prefix}shazam 30 listens from second 30._`
          );
        }

        const declared = Number(found.media.fileLength || 0);
        if (declared > MAX_INPUT_BYTES) {
          await react('❌');
          return reply(`${theme.ICON.cross} That file is too big (max ${theme.humanBytes(MAX_INPUT_BYTES)}). Send a shorter clip.`);
        }

        const buffer = await downloadMediaMessage(found.target, 'buffer', {}, {
          logger: undefined,
          reuploadRequest: sock.updateMediaMessage,
        });
        if (!buffer || !buffer.length) throw new Error('Could not download the media');
        if (buffer.length > MAX_INPUT_BYTES) {
          await react('❌');
          return reply(`${theme.ICON.cross} That file is too big (max ${theme.humanBytes(MAX_INPUT_BYTES)}). Send a shorter clip.`);
        }

        // Trim to a short clip so the upload is small and fast; fall back to the raw bytes.
        const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const input = path.join(getTempDir(), `shz_in_${stamp}`);
        const output = path.join(getTempDir(), `shz_out_${stamp}.mp3`);
        tempFiles.push(input, output);
        fs.writeFileSync(input, buffer);

        let upload = { data: buffer, name: 'clip', type: found.media.mimetype || 'application/octet-stream', start };
        if (await makeClip(input, output, start)) {
          upload = { data: fs.readFileSync(output), name: 'clip.mp3', type: 'audio/mpeg', start: 0 };
        }

        const form = new FormData();
        form.append('file', new Blob([upload.data], { type: upload.type }), upload.name);
        form.append('retries', '2');
        form.append('start', String(upload.start));
        res = await apiFetch('/v1/shazam/recognize', { method: 'POST', body: form });
      }

      if (!res.ok) {
        await react('❌');
        return reply(`${theme.ICON.cross} ${errorText(res)}`);
      }

      const song = parseResult(res.data);
      if (!song) {
        await react('❌');
        return reply(
          `${theme.ICON.cross} I could not recognise that one.\n` +
          `Try a clip with clear music (10-20 seconds, less talking), or pick another part: *${prefix}shazam 30*`
        );
      }

      const caption = formatResult(song);
      if (song.cover) {
        await sock.sendMessage(chatId, { image: { url: song.cover }, caption }, { quoted: msg })
          .catch(() => reply(caption));
      } else {
        await reply(caption);
      }
      await react('✅');
    } catch (error) {
      console.error('Shazam command error:', error);
      await react('❌');
      const timedOut = error?.name === 'AbortError';
      await reply(`${theme.ICON.cross} ${timedOut ? 'Shazam took too long to answer. Try again.' : 'Something went wrong while identifying the song.'}`);
    } finally {
      deleteTempFiles(tempFiles);
    }
  },
};
