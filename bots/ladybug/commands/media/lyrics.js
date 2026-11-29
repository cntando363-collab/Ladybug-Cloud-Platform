/**
 * Lyrics Finder
 */

const axios = require('axios');
const config = require('../../config');
const lb = require('../../utils/lbapi');

module.exports = {
  name: 'lyrics',
  aliases: ['lyric', 'lirik'],
  category: 'media',
  description: 'Get lyrics of a song (Genius)',
  usage: '<song name>',
  
  async execute(sock, msg, args) {
    try {
      if (args.length === 0) {
        return await sock.sendMessage(msg.key.remoteJid, { 
          text: `❌ Please provide a song name!\n\nExample: ${config.prefix}lyrics Despacito` 
        });
      }
      
      const query = args.join(' ');
      
      let lyricsData = null;

      // Primary: Ladybug API (Genius). Falls through to the older providers below.
      if (lb.enabled()) {
        try {
          const res = await lb.request('/v1/genius/lyrics', { query: { q: query, text_format: 'plain' } });
          const d = res.data || {};
          const text = d.plain || d.lyrics || '';
          if (res.ok && text) {
            lyricsData = {
              title: d.title,
              artist: d.artist,
              album: d.album,
              released: d.release_date,
              url: d.url,
              lyrics: String(text).trim(),
              thumbnail: d.image
            };
          }
        } catch (err) {
          console.log('Ladybug lyrics API failed, trying next...');
        }
      }

      // API 1: Vreden
      try {
        const response = await axios.get(`https://api.vreden.my.id/api/lyrics?query=${encodeURIComponent(query)}`);
        if (response.data && response.data.result) {
          lyricsData = {
            title: response.data.result.title,
            artist: response.data.result.artist,
            lyrics: response.data.result.lyrics,
            thumbnail: response.data.result.thumbnail
          };
        }
      } catch (err) {
        console.log('Vreden API failed, trying next...');
      }
      
      // API 2: Siputzx (fallback)
      if (!lyricsData) {
        try {
          const response = await axios.get(`https://api.siputzx.my.id/api/s/lyrics?query=${encodeURIComponent(query)}`);
          if (response.data && response.data.status && response.data.data) {
            lyricsData = {
              title: response.data.data.title,
              artist: response.data.data.artist,
              lyrics: response.data.data.lyrics,
              thumbnail: response.data.data.image
            };
          }
        } catch (err) {
          console.log('Siputzx API failed');
        }
      }
      
      if (!lyricsData) {
        return await sock.sendMessage(msg.key.remoteJid, { 
          text: '❌ Could not find lyrics for this song!' 
        });
      }
      
      // Header (with cover art when we have it), then the lyrics in WhatsApp-sized chunks
      let header = `🎵 *${lyricsData.title}*\n` +
                   `👤 *Artist:* ${lyricsData.artist}\n`;
      if (lyricsData.album) header += `💿 *Album:* ${lyricsData.album}\n`;
      if (lyricsData.released) header += `📅 *Released:* ${lyricsData.released}\n`;
      if (lyricsData.url) header += `🔗 ${lyricsData.url}\n`;

      const chunks = [];
      let rest = String(lyricsData.lyrics || '').trim();
      const MAX = 3500;
      while (rest.length > MAX) {
        let cut = rest.lastIndexOf('\n\n', MAX);
        if (cut < MAX / 2) cut = rest.lastIndexOf('\n', MAX);
        if (cut < MAX / 2) cut = MAX;
        chunks.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
      }
      if (rest) chunks.push(rest);

      const footer = `\n\n_Fetched by ${config.botName}_`;
      const first = `${header}\n📝 *Lyrics:*\n${chunks.shift() || ''}${chunks.length ? '' : footer}`;

      if (lyricsData.thumbnail && first.length <= 1000) {
        await sock.sendMessage(msg.key.remoteJid, { image: { url: lyricsData.thumbnail }, caption: first });
      } else {
        if (lyricsData.thumbnail) {
          await sock.sendMessage(msg.key.remoteJid, { image: { url: lyricsData.thumbnail }, caption: header }).catch(() => {});
          await sock.sendMessage(msg.key.remoteJid, { text: `📝 *Lyrics:*\n${first.split('📝 *Lyrics:*\n')[1]}` });
        } else {
          await sock.sendMessage(msg.key.remoteJid, { text: first });
        }
      }
      for (let i = 0; i < chunks.length; i++) {
        await sock.sendMessage(msg.key.remoteJid, { text: chunks[i] + (i === chunks.length - 1 ? footer : '') });
      }

    } catch (error) {
      console.error('Lyrics command error:', error);
      await sock.sendMessage(msg.key.remoteJid, { 
        text: '❌ An error occurred while fetching lyrics!' 
      });
    }
  }
};
