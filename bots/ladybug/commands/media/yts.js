/**
 * YouTube Search Command
 *
 *   .yts lofi hip hop            top 5 results
 *   .yts 10 lofi hip hop         top 10 (max 10)
 *
 * Uses GET /v1/yt/search on the Ladybug API. Pick a result and download it
 * with .song <title or link> (audio) or .video <title or link>.
 */

const lb = require('../../utils/lbapi');
const config = require('../../config');
const theme = require('../../utils/ladybugTheme');

function views(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '';
  if (v >= 1e9) return `${(v / 1e9).toFixed(1)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(v);
}

module.exports = {
  name: 'yts',
  aliases: ['ytsearch', 'youtubesearch', 'yt'],
  category: 'media',
  description: 'Search YouTube and list the top results',
  usage: '.yts [count] <search words>',

  async execute(sock, msg, args, extra) {
    const chatId = extra?.from || msg.key.remoteJid;
    const reply = extra?.reply || ((text) => sock.sendMessage(chatId, { text }, { quoted: msg }));
    const react = (emoji) => sock.sendMessage(chatId, { react: { text: emoji, key: msg.key } }).catch(() => {});
    const prefix = config.prefix || '.';

    const words = [...args];
    let limit = 5;
    if (words.length > 1 && /^\d{1,2}$/.test(words[0])) {
      limit = Math.min(Math.max(parseInt(words.shift(), 10), 1), 10);
    }
    const query = words.join(' ').trim();

    if (!query) {
      return reply(`${theme.ICON.bug} What should I search for?\n${prefix}yts lofi hip hop\n${prefix}yts 10 lofi hip hop _(up to 10 results)_`);
    }
    if (!lb.enabled()) {
      return reply(`${theme.ICON.warn} YouTube search is not set up yet. The owner needs to add *LB_API_KEY* to the bot's environment.`);
    }

    await react('🔎');
    try {
      const res = await lb.request('/v1/yt/search', { query: { query, limit } });
      if (!res.ok) {
        await react('❌');
        return reply(`${theme.ICON.cross} ${lb.errorText(res)}`);
      }

      const results = (res.data?.results || []).slice(0, limit);
      if (!results.length) {
        await react('❌');
        return reply(`${theme.ICON.cross} No results for *${query}*.`);
      }

      let text = `${theme.header('YouTube Search')}\n`;
      text += `${theme.row('🔎', 'Query', query)}\n`;
      text += `${theme.divider()}\n`;
      results.forEach((r, i) => {
        const meta = [r.duration && `⏱️ ${r.duration}`, views(r.views) && `👁️ ${views(r.views)} views`].filter(Boolean).join(' • ');
        text += `${theme.line(`*${i + 1}.* ${r.title}`)}\n`;
        if (meta) text += `${theme.line(`    ${meta}`)}\n`;
        text += `${theme.line(`    ${r.url}`)}\n`;
      });
      text += theme.footer(`_Download: ${prefix}song <link>  or  ${prefix}video <link>_`);

      const thumb = results[0].thumbnail;
      if (thumb && text.length <= 1000) {
        await sock.sendMessage(chatId, { image: { url: thumb }, caption: text }, { quoted: msg }).catch(() => reply(text));
      } else {
        await reply(text);
      }
      await react('✅');
    } catch (error) {
      console.error('YouTube search error:', error);
      await react('❌');
      await reply(`${theme.ICON.cross} ${error?.name === 'AbortError' ? 'YouTube search took too long. Try again.' : 'Something went wrong while searching.'}`);
    }
  },
};
