/**
 * ChatGPT Command - ask GPT-4o through the Ladybug API.
 *
 *   .chatgpt what is a ladybug's lifespan?
 *   .chatgpt --web who won the last F1 race?      (live web access)
 *   .chatgpt --model=gpt-4o-mini write a haiku
 *   (reply to any message with .chatgpt summarize this)
 *
 * Uses POST /v1/chatgpt42/chat. Falls back to the older .ai provider if the
 * Ladybug API is not configured or fails.
 */

const lb = require('../../utils/lbapi');
const APIs = require('../../utils/api');
const config = require('../../config');
const theme = require('../../utils/ladybugTheme');

const SYSTEM = 'You are Ladybug Mini, a helpful WhatsApp assistant. Reply in the same language as the user. Keep answers clear and reasonably short; use plain text, with *bold* only for emphasis.';
const MAX_CHUNK = 3500;

function chunk(text) {
  const parts = [];
  let rest = String(text).trim();
  while (rest.length > MAX_CHUNK) {
    let cut = rest.lastIndexOf('\n', MAX_CHUNK);
    if (cut < MAX_CHUNK / 2) cut = rest.lastIndexOf(' ', MAX_CHUNK);
    if (cut < MAX_CHUNK / 2) cut = MAX_CHUNK;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

function quotedText(msg) {
  const q = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
  if (!q) return '';
  return q.conversation || q.extendedTextMessage?.text || q.imageMessage?.caption || q.videoMessage?.caption || '';
}

module.exports = {
  name: 'chatgpt',
  aliases: ['gpt', 'gpt4', 'gpt4o', 'openai'],
  category: 'ai',
  description: 'Ask ChatGPT (GPT-4o) anything',
  usage: '.chatgpt <question> [--web] [--model=gpt-4o-mini]',

  async execute(sock, msg, args, extra) {
    const chatId = extra?.from || msg.key.remoteJid;
    const reply = extra?.reply || ((text) => sock.sendMessage(chatId, { text }, { quoted: msg }));
    const react = (emoji) => sock.sendMessage(chatId, { react: { text: emoji, key: msg.key } }).catch(() => {});
    const prefix = config.prefix || '.';

    let web = false;
    let model;
    const words = [];
    for (const a of args) {
      if (/^--web$/i.test(a)) web = true;
      else if (/^--model=/i.test(a)) model = a.split('=')[1];
      else words.push(a);
    }

    let question = words.join(' ').trim();
    const context = quotedText(msg);
    if (!question && !context) {
      return reply(`${theme.ICON.bug} Ask me something:\n${prefix}chatgpt What is the capital of France?\n\n_Add *--web* for live web results, or reply to a message with ${prefix}chatgpt to ask about it._`);
    }
    // A reply plus a question = "about this message".
    const prompt = context && question ? `${question}\n\n"""\n${context}\n"""` : (question || context);

    await react('💭');
    try {
      let answer = '';
      let apiError = '';
      if (lb.enabled()) {
        const res = await lb.request('/v1/chatgpt42/chat', {
          method: 'POST',
          form: { prompt, system: SYSTEM, model, web_access: web ? 'true' : undefined },
          timeout: 90000,
        });
        if (res.ok) answer = res.data?.text || res.data?.raw?.result || '';
        else {
          apiError = lb.errorText(res);
          console.error('chatgpt API:', res.status, JSON.stringify(res.data).slice(0, 200));
        }
      }

      if (!answer) {
        // Fallback provider so the command keeps working if the API hiccups.
        try {
          const old = await APIs.chatAI(prompt);
          answer = old.response || old.msg || old.data?.msg || '';
          if (typeof answer !== 'string') answer = '';
        } catch (_) {
          answer = '';
        }
      }

      if (!answer.trim()) {
        await react('❌');
        return reply(`${theme.ICON.cross} ${apiError || 'I got an empty answer. Try rephrasing the question.'}`);
      }

      for (const part of chunk(answer)) await reply(part);
      await react('✅');
    } catch (error) {
      console.error('ChatGPT command error:', error);
      await react('❌');
      await reply(`${theme.ICON.cross} ${error?.name === 'AbortError' ? 'ChatGPT took too long to answer. Try again.' : 'Something went wrong. Try again in a moment.'}`);
    }
  },
};
