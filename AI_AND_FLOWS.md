# ✨ AI Assistant & 🧭 Chatbot Flow Builder

Two new tools in the Ladybug WhatsApp Web console. Both live in the left rail of
`#/wa` (and in the installed app's features sheet), and both are opt-in — nothing
runs, and no message leaves your server, until you turn them on.

---

## 1. AI assistant (bring your own key)

**Rail button:** ✨ · **Deep link:** `#/wa?tool=ai` · **Module:** `public/js/wa-ai.js`

The console's promise is that message content stays on your own server. Shipping a
platform-wide AI key would break that promise, so this feature only ever runs
against a provider **you** choose, with a key **you** paste in. If no provider is
configured the endpoints answer `409` and the panel shows a setup form instead of
buttons that would fail.

### What it does

| Action | Where | What happens |
| --- | --- | --- |
| **Suggest replies** | AI panel, current chat | Reads the last ~30 messages, asks the model for three short, ready-to-send replies, shows them as chips. Tapping one puts it in the composer — nothing is sent for you. |
| **Summarise** | AI panel, current chat | Returns a fixed-shape summary: `Summary`, `Open questions`, `Promises or deadlines`, `Next step`. Good for catching up on a long thread or a group. |
| **Rewrite / change tone** | AI panel, current chat | Rewrites whatever is already in the composer. Tones: shorter, friendlier, more formal, more apologetic, more confident. |
| **Translate draft** | AI panel, current chat | Translates whatever is in the message box into Shona, Ndebele, Portuguese, French, Swahili, Spanish, Chichewa, Afrikaans, German or English (the default for any other value). Shows the result with **Use this** and **Copy**; nothing is sent for you. |
| **Transcribe voice note** | Any incoming voice bubble | A small **AI text** pill appears under the player; one tap turns the audio into text in a dialog you can copy. |

### Provider setup

Any OpenAI-compatible API works — OpenAI, Groq, Together, OpenRouter, Fireworks,
DeepInfra, vLLM, LM Studio, Ollama's OpenAI shim, or your own gateway:

```
POST {baseUrl}/chat/completions      { model, messages, temperature, max_tokens }
POST {baseUrl}/audio/transcriptions  multipart: file + model
```

Enter the base URL (e.g. `https://api.openai.com/v1`), the model name (e.g.
`gpt-4o-mini`) and the key. The key is stored server-side and only ever returned
**masked** (`sk-…abcd`); the browser never receives it again. Leaving the key field
blank on a later save keeps the stored key; **Remove provider** deletes it entirely.

### Free options (no card, no credit)

Everything the assistant does can be run without paying. The AI panel has one-click
presets for the three common providers; **Groq · free** is first for a reason.

| Ability | Free route | What to set |
| --- | --- | --- |
| Chat, picture reading | Groq free tier | Base URL `https://api.groq.com/openai/v1`, model `openai/gpt-oss-120b` (or a Llama 4 model for vision), free key from console.groq.com |
| Voice notes → text | Groq `whisper-large-v3` | Leave **Voice note model** blank; the default is applied |
| Voice replies | Groq `canopylabs/orpheus-v1-english` | Leave **Voice reply model** blank; voice `autumn` is the default |
| Drawing pictures | Pollinations, key-free | Leave **Image model** blank |

Groq's free tier is rate-limited (requests per minute and per day) rather than
credit-limited, so a busy bot may occasionally wait; the AI falls back to text when a
voice or picture call fails. `LADYBUG_FREE_IMAGE` can point drawing at your own
key-free renderer instead of Pollinations. Nothing on this list needs a card, and the
platform still ships no key of its own.

### Security

- `baseUrl` must be `https://`. Plain `http://` is allowed only for `localhost`,
  `127.0.0.1` and `::1`, so a model running on the same box can be used.
- The hostname is resolved and private, loopback, link-local, CGNAT, multicast and
  cloud-metadata addresses are refused — a user cannot point the platform at its own
  internal network (SSRF).
- Requests time out after 45 s; provider error bodies are truncated and mapped to
  readable messages (`401/403` → "the provider rejected the API key", `429` → rate
  limited).
- The endpoint is rate limited to **20 AI calls per minute per bot**.
- Only the text needed for the action is sent: the recent transcript for replies and
  summaries, the composer text for rewrites, the audio bytes for transcription.

### Storage

`db.data.ai[userId] = { baseUrl, model, apiKey, updatedAt }` — one provider per
account, shared by all of that account's bots, backed up with the rest of the
database and wiped when the account is deleted.

### Auto-respond (new)

**AI panel → Auto-respond** switch, per bot. When it is on, the AI model answers new customer
messages by itself instead of only suggesting replies.

- Direct chats only, never groups, never your own outgoing messages.
- The AI chats **as Ladybug** 🐞 (Ladybug Mini by Ntandomods): warm, short WhatsApp-style messages, honest that it is an AI if asked, replies in the customer's language (Shona and Ndebele included). It can make small talk and answer general questions, but business facts come only from your instructions.
- Order: flows, then keyword rules, then **AI**, then the built-in brain, then the away message.
  If the AI errors or times out, the brain / away message answers instead, so nobody is left in silence.
- It replies to **everything** in a direct chat: questions, small talk, complaints, emojis, and voice notes, photos, files or stickers (it says it can't hear or see them and asks for text). Angry customers get a calm apology and a promise the owner will follow up; it never promises refunds or outcomes. Replies that arrive while it is writing are answered next, so no message is skipped.
- **Pictures, voice notes and drawing (new):** with AI auto-respond on, in direct chats:
  - **Reads pictures.** A photo a customer sends (up to 5 MB) is downloaded by the bot and shown to the AI together with the caption, so it can read a receipt, describe a product photo or help with a problem. The main model must support vision (for example `gpt-4o-mini`). If it does not, the AI falls back to asking for words, as before. It never identifies people from faces.
  - **Understands voice notes.** A voice note (up to 8 MB) is transcribed with the **Voice note model** (set in the AI provider form) and answered like typed text. Left blank it uses `whisper-1` on OpenAI-style providers and `openai/whisper-large-v3` on OpenRouter. If transcription fails it says it could not hear it and asks for text.
  - **Draws pictures.** Set an **Image model** (for example `gpt-image-1` on OpenAI, `bytedance-seed/seedream-4.5` on OpenRouter) in the provider form. When a customer clearly asks for a picture, the AI answers with a caption and the platform generates the image and sends it as a normal WhatsApp photo. With no image model set, it tells people kindly it cannot draw. Capped at 20 pictures per bot per hour, and each picture counts as 2 AI replies on the usage meter.
  - The provider key still never reaches the bot process: the bot sends the downloaded picture or audio to the platform over IPC and receives the text and any generated image back. Provider needs `/chat/completions` with image input, `/audio/transcriptions` and image generation. **OpenRouter works with the same single key**: it is detected from the base URL (`https://openrouter.ai/api/v1`), transcription is sent as inline base64 JSON (`input_audio`), drawing goes to `POST /images` with `response_format`, and speech asks for `mp3` because OpenRouter does not offer Opus.
  - **Talks back with voice notes.** Set a **Voice reply model** (for example `canopylabs/orpheus-v1-english` on Groq — free — `tts-1` on OpenAI, `mistralai/voxtral-mini-tts-2603` on OpenRouter) and optionally a voice (default `alloy`; `autumn` on Groq, `en_paul_neutral` on OpenRouter) in the provider form, then choose **Voice notes back** in the AI panel: *answer a voice note with a voice note* (default), *always*, or *never*. On Groq the voice model is filled in automatically, so voice replies work on the free tier without extra setup. The reply is written as usual, turned into speech by your provider's `/audio/speech` endpoint and sent as a WhatsApp voice note. Links, emoji and markdown are not read aloud. Replies over 500 characters stay text. If the voice provider fails, the text goes out instead, so nobody is left without an answer. Voice notes are made **one at a time per bot** (a second one waits for the first), capped at 60 an hour, and each counts as one extra AI reply on the usage meter. A provider that returns MP3 or WAV instead of Ogg/Opus is still sent, as a normal audio file rather than a voice note.
  - **Calls:** with "reject calls" on and AI auto-respond on, a declined caller gets one message (at most every 10 minutes): "I cannot take calls here, but send me a voice note or a message and I will answer right away." Group calls are ignored and a paused chat gets nothing.
  - **Phone calls are not supported.** WhatsApp gives linked-device bots no way to answer or place voice calls, so the bot still rejects calls if "reject calls" is on.
- **Bot commands are left alone:** a direct message that starts with `.` followed by a letter (`.menu`, `.song faded`) is a command for the bot, so with AI auto-respond on the AI, the brain and the away message all stay silent. Flows and keyword rules still run first. Plain text like `...`, `. hi` or `.5 kg` is not a command. Earlier `.commands` are also left out of the conversation sent to the model.
- **Human voice, few emoji:** every personality is told to text like a real person: everyday words and contractions, replies that match the length and energy of the message, no stock openers ("Certainly!", "How can I assist you today?"), no bullet lists unless asked, no over-apologising. Emoji are rare: at most one per message, usually none, Professional uses none. It still says it is an AI if someone sincerely asks.
- **Personalities:** pick who Ladybug is in the AI panel (Personality), optionally rename her. Nine are built in: **Ladybug** (default),
  **Girlfriend**, **Boyfriend**, **Bestie**, **Sales assistant**, **Support agent**, **Study tutor**, **Life coach**, **Comedian** and
  **Professional** (formal, no emoji). Definitions live in `lib/wa-personas.js`. The persona changes the voice only; the core rules
  (no invented business facts, honest about being an AI, calm with upset people, always replies) apply to all of them.
  Girlfriend and Boyfriend are adults-only, PG companions with guard rails enforced in code: they stay a friendly chat until the
  person has said they are 18 or older (the bot asks their age, and an unknown, declined or under-18 age keeps it friendly), they never
  go sexual, never claim to be human, never guilt-trip or cut people off from real relationships, and drop the flirting if someone seems
  to be struggling. They do not ask the student/business question. If you switch off the get-to-know questions, romance cannot turn on.
- **Getting to know new people (fun):** the first time someone writes, Ladybug greets them, introduces herself and answers what they said,
  then asks ONE playful question per message: their name, then what describes them (student, business owner, customer, other;
  editable), then their age ("guess my age"-style, fine to skip), then city or country. It is always optional: if someone dodges or
  declines, Ladybug laughs it off and never asks that again, and nothing is asked more than twice. Facts they volunteer early are
  picked up automatically and not asked again. Answers are remembered per chat, so later replies use their name now and then and are
  pitched at who they are (under-18s get age-appropriate replies). The panel has a tick box for each question, shows role and
  place counts, average age and the latest people, and **Forget these answers** resets everyone. A chat that is already ongoing (you wrote
  in it, or it has more than two messages) is never quizzed. Stored in `waBook[botId].aiPeople`.
  Privacy: this stores personal details (name, age, place) on your platform; tell customers if your local law needs it, and use the
  **Forget these answers** button to delete them.
- Nothing is required: switching it on is enough. Owner instructions (optional, up to 1,500 characters: prices, hours, delivery, tone) are sent with every request. Without them Ladybug chats naturally and says it will pass specifics on to the owner.
- If you reply in a chat yourself, or pause it, the AI stands down there.
- Limits: no cooldown; a loop guard of 60 AI replies per chat per hour and 300 per bot per hour. Groups are still skipped (answering every group message would be spam).
- The provider key never reaches the bot process: the bot sends the last 14 messages to the platform over IPC
  (`ai-request` / `ai-response`) and receives one reply.
- Storage: `db.data.waBook[botId].auto.aiReply = { enabled, instructions, cooldownSec, maxPerHour }`.

---

## 2. Chatbot flow builder

**Rail button:** 🧭 · **Deep link:** `#/wa?tool=flows` · **Modules:** `public/js/wa-flows.js`, `lib/bot-shims/flow-engine.js`

Keyword auto-replies send one fixed message. Flows send a **conversation**: a
message with numbered options, then a different message per choice, up to eight
steps deep, with loops back to the menu.

### Building a flow

- **Name** — for your own reference.
- **Trigger keyword** — matched anywhere in an incoming message, case-insensitive.
  Tick **exact** to require the whole message to be the keyword.
- **Any message** — fires when nothing else matched. Useful for a welcome menu.
  A keyword flow always wins over an "any message" flow.
- **Cooldown** — minutes before the same flow can start again in the same chat, so a
  menu doesn't spam a chatty customer.
- **Steps** — up to 8. Each step is a message plus up to 6 options. Every option has
  a label and a target: **next step**, **a specific step** (menus, "back to menu"),
  or **end**. A step with no options ends the flow after sending.
- **Preview** — shows exactly what the customer receives, numbered options included.

Limits: 20 flows per bot, 8 steps per flow, 6 options per step, 500 characters per
message, 40 per option label, 80 per keyword.

### How a conversation runs

1. An incoming direct message matches a flow → the first step is sent and a session
   opens for that chat (30-minute TTL).
2. The next message is matched against that step's options — `2`, `2)` or the option
   label both work. A match advances the flow; anything else is left to the keyword
   rules and away message, and the session stays open.
3. The flow ends when an option points at `end`, when the target step has no options,
   or when the session expires.

Flows only run in **direct chats** (never groups or status), never on your own
outgoing messages, and they run **before** keyword rules and the away message.

### Human-like replies

Every flow has a **Human-like replies** switch in the editor (on by default) and a typing speed of
*Quick*, *Natural* or *Relaxed*. With it on, a flow answers the way a person at a phone would instead of
in a few milliseconds:

1. a short pause, then the customer's message is marked as read (blue ticks), unless *Auto-read messages*
   already did it;
2. the bot shows as online and "thinks" for a second or two;
3. **typing...** shows for as long as the text would take to type (about 6-9 characters a second, never
   less than about a second, never more than 7 seconds), with random variation so no two replies take
   exactly the same time;
4. the message lands. A step that asks a question and offers a menu goes out as two bubbles: the question
   first, then the numbered options after a shorter beat.

The whole thing is capped at 14 seconds per reply. Replies to one chat are queued so they never overtake
each other, and if the owner takes the chat over (or pauses the bot) while it is "typing", the bot stops and
sends nothing. If anything in the typing simulation fails, the plain reply is sent anyway. Switch the option
off on a flow to get instant replies. The timing logic is `humanPlan()` in `lib/bot-shims/flow-engine.js`
(pure and unit tested); the sending is `humanSend()` in `lib/bot-shims/webBridge.js`.

### Storage & sync

Flows are part of the existing automation settings, so they inherit everything that
already worked there:

```
db.data.waBook[botId].auto.flows = [ { id, name, match, exact, any, enabled, cooldownMin, steps: [...] } ]
```

They are validated on the platform (`lib/wa-book.js` → `cleanFlows`), pushed to the
running bot with the same `autoSet` RPC as the other automation switches, and seeded
at boot through the `LADYBUG_AUTO` env JSON. The engine itself
(`lib/bot-shims/flow-engine.js`) is dependency-free and is copied next to
`webBridge.js` in the bot directory by the installer, so it runs inside the bot
process with no extra packages.

---

## Tests

`test/wa-ai-flows.test.js` — 75 assertions covering flow normalisation, triggers,
rendering, stepping, stale sessions, storage caps and validation, key masking, the
SSRF guards, and full AI round-trips against a local HTTP stub provider (including
`401` handling and key removal). It uses a throwaway `DATA_DIR` and makes no real
network call.

```
npm test    # includes the new suite
```
