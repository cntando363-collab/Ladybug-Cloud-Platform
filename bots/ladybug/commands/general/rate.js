/**
 * Rate Command — `.rate`
 * Made under Ntandomods
 *
 * One tap to tell the owner how the bot (and the place behind it) is doing:
 *
 *   .rate 5
 *   .rate 4 fast replies, menu could be clearer
 *   .rate ⭐⭐⭐⭐⭐ love it
 *
 * The rating is stored with the other reports (kind "rating", reference RTG-xxxx),
 * lands in the owner's Activity feed in the web console, is passed on to the owner
 * in WhatsApp, and the bot answers the person straight away. The answer depends on
 * the score: a thank-you (and, if the owner set LADYBUG_REVIEW_URL, a nudge to leave
 * a public review) for 4-5 stars, a plain apology and an open door for 1-2.
 *
 * `.rate` used to be an alias of `.feedback`; free-text feedback still lives there.
 */

const theme = require('../../utils/ladybugTheme');
const reports = require('../../utils/reports');
const config = require('../../config');

const MAX_COMMENT = 600;
const THROTTLE_MS = 30 * 1000;
const lastRated = new Map(); // sender -> ts, memory only

const WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5 };

/** Stars as text: ★★★★☆ */
function starRow(n) {
  const s = Math.max(0, Math.min(5, Math.round(Number(n) || 0)));
  return '★'.repeat(s) + '☆'.repeat(5 - s);
}

function asStars(token) {
  const t = String(token || '').trim().toLowerCase();
  if (!t) return 0;
  const emoji = (t.match(/[⭐★🌟]/gu) || []).length;
  if (emoji && t.replace(/[⭐★🌟☆️\s]/gu, '') === '') return Math.min(5, emoji);
  const m = /^([1-5])(?:\s*(?:\/\s*5|stars?|⭐|★))?$/.exec(t);
  if (m) return Number(m[1]);
  if (WORDS[t]) return WORDS[t];
  return 0;
}

/**
 * Pulls the score and the comment out of the words after `.rate`.
 * The score may come first ("5 great") or last ("great bot 5").
 * @param {string[]} args
 * @returns {{stars:number, comment:string}}
 */
function parse(args) {
  const words = (Array.isArray(args) ? args : []).map((w) => String(w)).filter(Boolean);
  if (!words.length) return { stars: 0, comment: '' };

  // "5/5" and "4 stars" are one or two tokens; try the longest lead first.
  const lead2 = asStars(words.slice(0, 2).join(' '));
  if (words.length > 1 && lead2) return { stars: lead2, comment: words.slice(2).join(' ') };
  const lead = asStars(words[0]);
  if (lead) return { stars: lead, comment: words.slice(1).join(' ') };

  const tail = asStars(words[words.length - 1]);
  if (tail) return { stars: tail, comment: words.slice(0, -1).join(' ') };
  return { stars: 0, comment: words.join(' ') };
}

/** The bot's answer to a finished rating. Pure, so it can be tested without a phone. */
function autoReply(stars, name, reviewUrl) {
  const who = name ? ` ${String(name).split(/\s+/)[0]}` : '';
  if (stars >= 5) {
    const ask = reviewUrl ? `\nIf you have a minute, a public review helps a lot: ${reviewUrl}` : '';
    return `Wow, thank you${who}! 5 stars made my day. 🐞💚${ask}`;
  }
  if (stars === 4) {
    const ask = reviewUrl ? `\nA public review would help us even more: ${reviewUrl}` : '';
    return `Thank you${who}, 4 stars is great to see! Tell me what would make it a 5 with *.feedback* and I will pass it on.${ask}`;
  }
  if (stars === 3) {
    return `Thanks for being honest${who}. 3 stars means we have work to do. What would you change? Send it with *.feedback* and the owner will read it.`;
  }
  return `I am sorry${who}, that is not the experience we want you to have. Please tell me what went wrong with *.feedback* (or *.bug*) and the owner will look at it personally.`;
}

function ownerJids() {
  const list = Array.isArray(config.ownerNumber) ? config.ownerNumber : [];
  return list.map((n) => String(n).replace(/\D/g, '')).filter(Boolean).map((n) => `${n}@s.whatsapp.net`);
}

function help() {
  const stats = reports.ratingStats();
  let out = `${theme.header('Rate us')}\n`;
  out += `${theme.line(`${theme.ICON.sparkle} How are we doing? Give us 1 to 5 stars.`)}\n`;
  out += `${theme.divider()}\n`;
  out += `${theme.row(theme.ICON.leaf, 'Quick', '*.rate 5*')}\n`;
  out += `${theme.row(theme.ICON.leaf, 'With a note', '*.rate 4 fast, but the menu is long*')}\n`;
  if (stats.count) {
    out += `${theme.divider()}\n`;
    out += `${theme.row(theme.ICON.chart, 'So far', `${starRow(Math.round(stats.average))} ${stats.average}/5 from ${stats.count} rating${stats.count === 1 ? '' : 's'}`)}\n`;
  }
  out += theme.footer();
  return out;
}

module.exports = {
  name: 'rate',
  aliases: ['rateus', 'rating', 'stars'],
  category: 'general',
  description: 'Rate the bot from 1 to 5 stars',
  usage: '.rate <1-5> [comment]',

  parse,
  autoReply,
  starRow,

  async execute(sock, msg, args, extra) {
    try {
      const { stars, comment } = parse(args);
      if (!stars) {
        return extra.reply(help());
      }

      const key = extra.sender || extra.from;
      const prev = lastRated.get(key) || 0;
      if (Date.now() - prev < THROTTLE_MS) {
        return extra.reply(`${theme.ICON.clock} *Easy there.* Your last rating just went through. Give it a moment before sending another.`);
      }
      lastRated.set(key, Date.now());
      if (lastRated.size > 500) lastRated.delete(lastRated.keys().next().value);

      const note = reports.clean(comment, MAX_COMMENT);
      let saved;
      try {
        saved = reports.add({
          kind: 'rating',
          stars,
          text: note ? `${stars}/5 - ${note}` : `${stars}/5`,
          from: extra.from,
          sender: extra.sender,
          name: extra.pushName || '',
          group: extra.isGroup && extra.groupMetadata ? extra.groupMetadata.subject : '',
        });
      } catch (e) {
        lastRated.delete(key);
        return extra.reply(`${theme.ICON.cross} *Could not save that rating:* ${e.message}`);
      }

      if (extra.react) Promise.resolve(extra.react(stars >= 4 ? '💚' : stars === 3 ? '🙏' : '🫶')).catch(() => {});

      // Tell the owner in WhatsApp too, so a bad score is seen the minute it happens.
      const where = extra.isGroup && extra.groupMetadata ? ` in ${extra.groupMetadata.subject}` : '';
      const who = extra.pushName || '+' + String(extra.sender || '').split('@')[0].split(':')[0];
      const alert = `${theme.ICON.bug} *New rating ${saved.id}*\n${starRow(stars)} ${stars}/5\nFrom ${who}${where}${note ? `\n"${note}"` : ''}`;
      for (const jid of ownerJids()) {
        if (jid === extra.from) continue; // the owner rated themselves: no echo
        Promise.resolve(sock.sendMessage(jid, { text: alert })).catch(() => {});
      }

      const stats = reports.ratingStats();
      let out = `${theme.header('Thank you')}\n`;
      out += `${theme.line(autoReply(stars, extra.pushName, process.env.LADYBUG_REVIEW_URL || ''))}\n`;
      out += `${theme.divider()}\n`;
      out += `${theme.row(theme.ICON.sparkle, 'You gave', `${starRow(stars)} ${stars}/5`)}\n`;
      out += `${theme.row(theme.ICON.chart, 'Average', `${stats.average}/5 from ${stats.count}`)}\n`;
      out += `${theme.row(theme.ICON.tag, 'Reference', `*${saved.id}*`)}\n`;
      out += theme.footer();
      await extra.reply(out);
    } catch (error) {
      await extra.reply(`${theme.ICON.cross} *Could not record that rating:* ${error.message}`);
    }
  },
};
