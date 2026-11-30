# 🐞 Ladybug Cloud — Multi-Tenant WhatsApp Bot Hosting

A free, self-hostable platform for running **Ladybug Mini** WhatsApp bots. Users sign up for free, paste their session ID, and get their own isolated bot process. An admin panel lets you install/update the bot code and manage every user and bot.

Built by **Ntandomods** · Deployable on **Render** in one click.

---

## ✨ Features

| Area | What you get |
| --- | --- |
| **Free accounts** | Public registration with bcrypt-hashed passwords and persistent, never-expiring login sessions (stored on disk, survive restarts) |
| **Session IDs** | Each user pastes their own `Ladybug!...` session; stored per-user and injected as `SESSION_ID` |
| **⚡ In-browser pairing** | Users generate a session themselves: enter a phone number, get an 8-digit WhatsApp pairing code, session is built automatically — no local setup |
| **📊 Public status page** | `/status` shows live platform health, running bots, uptime and per-bot status (session IDs never exposed) |
| **Isolation** | One `node index.js` process per bot, separate `session_<botId>` folder, separate temp dir |
| **Control** | Start / stop / restart, auto-restart with backoff (5 attempts), live status badges |
| **Logs** | 600-line ring buffer per bot, streamed to a live console in the dashboard, with a free **Download .txt** button (timestamps added, session IDs and custom setting values scrubbed) |
| **Admin panel** | Stats, user management (plan/limit/ban/delete), all bots, one-click installer |
| **Installer** | Install Ladybug Mini from GitHub, upload a ZIP, or re-run `npm install` for the bot |
| **Free tier limit** | 1 bot per free user, 10 for pro, unlimited for admin — all configurable |

---

## 🧠 Ladybug Brain, ✨ AI assistant & 🧭 Chatbot flows (WhatsApp console)

Five newer tools in the WhatsApp Web console:

- **Ladybug Brain** (🧠 in the rail): the built-in auto-responder that needs **no key at all**. It reads the message, works out the intent and mood, retrieves the answer from your own business profile (hours, prices, FAQs, delivery, refunds) and replies — or asks a clarifying question, or hands the chat to a human. The zero-setup upgrade adds **36 intents**, Shona/Ndebele greetings and thanks, small talk, quotes, invoices, payment confirmations, cancellations, rescheduling, warranty, careers, emergencies, social links and repeat orders — plus customer-name memory, order-reference recall, escalation recaps and synonym-boosted retrieval. Every one of these works from the profile you already saved; a profile with nothing but a name still gets a safe, specific answer. Every reply shows its reasoning in the console’s *Try it* box, and anything it could not answer lands in a gap list you can turn into a FAQ with one tap. It also **learns from you**: every time you answer a customer by hand, the bot keeps that question and your reply and uses it for the next customer who asks the same thing — no setup, no key, no switch. Those pairs appear in a *Learned from your chats* list where one tap promotes them into a permanent FAQ or dismisses them. Runs entirely on your server; nothing is sent anywhere.
- **Human takeover** (✋ in the rail): the brain stands down in a chat the moment you reply to it, from your phone or from the console, so the two of you never talk over each other. The open chat shows a **Bot paused** pill you can click to resume; every pause expires by itself (8 hours by default) so a forgotten one cannot leave a customer on read. Complaints and anyone asking for a human are still handed to you straight away.
- **Voice notes and photos**: a customer who sends a voice note has still asked a question, so the bot answers instead of going silent. It transcribes the audio if you point `LADYBUG_STT_URL` at a service, and otherwise says plainly that it cannot listen and asks for text. Photos, videos and documents get the same honest treatment. Stickers and locations get nothing, because they are not questions.
- **AI assistant** (✨ in the rail): suggest replies, summarise a thread, rewrite in a different tone, and transcribe voice notes. Bring your own OpenAI-compatible key — it is stored server-side, only ever shown masked, and never used unless you configure it. https-only with SSRF guards, 20 calls/minute per bot. One **OpenRouter** key is enough for all of it: pictures, voice notes, drawing and voice replies are detected from the base URL and use OpenRouter's own paths and model ids. It also runs **completely free**: a Groq free-tier key covers chat, picture reading, voice notes and voice replies, and drawing needs no key at all (free Pollinations) — pick **Groq · free** in the AI panel.
- **Chatbot flows** (🧭 in the rail): multi-step auto-replies — a message with numbered options, a different message per choice, up to 8 steps, loops back to the menu, per-chat cooldowns and an "any message" welcome trigger.

Full details, limits and security notes: **[LADYBUG_BRAIN.md](LADYBUG_BRAIN.md)** and **[AI_AND_FLOWS.md](AI_AND_FLOWS.md)**

## 🎨 Bot commands: `.img`, `.bug`, `.feature` and useful extras

The bot itself gained a set of chat commands that customers can use in any chat:

- **`.img <prompt>`** (aliases `.imagine` `.draw` `.art` `.gen`) draws a picture and sends it back. It walks a provider chain: **your own endpoint** (`LADYBUG_IMG_URL` / `LADYBUG_IMG_KEY` / `LADYBUG_IMG_MODEL`, OpenAI-compatible or a `{prompt}` URL template) → **Pollinations**, which is key-free so the command works out of the box → PrinceTech as a last resort. `LADYBUG_IMG_FREE=0` forbids the public services entirely. Prompts cap at 900 characters, downloads at 8 MB, and the bytes are validated by magic number before anything is sent.
- **`.bug`** (`.report` `.issue`), **`.feature`** (`.suggest` `.idea`) and **`.feedback`** (`.rate`) file a report from the chat — including the quoted message, if the customer replies to the thing that broke. Each one gets a reference (`BUG-3F2A`, `REQ-…`, `FBK-…`), is saved on the bot, and appears in the owner's Activity feed. The owner reads them in chat with **`.reports`** (`bug` / `feature` / `clear`).
- **`.help <command>`** now actually explains a command (description, usage, aliases, who may use it) and suggests the nearest name after a typo — the menu had been promising this all along.
- **`.poll`** builds a native WhatsApp poll, **`.define`** looks a word up on Wiktionary, **`.wiki`** summarises a Wikipedia article, and **`.id`** prints the chat/sender JIDs a customer needs to paste when asking for support.
- **`.weekly`** (`.songoftheweek` `.drop`) sends **one song a week**, out of the box: eight built-in categories — love, Zimbabwe 🇿🇼, gospel, amapiano, afrobeats, reggae, hip-hop and oldies — each with a dozen real recordings and a line about why it is worth four minutes. The pick follows the **ISO week number**, so it is stable all week, survives restarts and moves on every Monday; a call with no category rotates the category too. `.weekly love` / `.weekly zim` / `.weekly next` / `.weekly all` work on demand, and **`.weekly on`** subscribes that chat so the bot posts the new song by itself every week — no cron entry, no playlist, no key. Only a group admin (or the owner) can switch it on, a chat is marked as served per week so a restart cannot double-post, and `.weekly status` / `.weekly send` give the owner the list and a manual push.
- The old random ladybug fact moved from `.bug` to **`.ladybugfact`** so `.bug` could become the report command.

Full command reference, flags and environment variables: **[BOT_COMMANDS.md](BOT_COMMANDS.md)**

---

## 💰 Pricing, trial & coins

- **Free trial:** every new account gets `TRIAL_DAYS` (default **7**) of free hosting for 1 bot. Existing accounts get a fresh trial on first boot after this update.
- **Daily coins:** each user can claim `CLAIM_COINS` (default **20**) free coins every `CLAIM_COOLDOWN_HOURS` (default 24), capped at `MAX_COINS` (140).
- **Coin plan:** after the trial a bot costs `BOT_COIN_COST` coins (default **20**) per `BOT_COIN_PERIOD_DAYS` (default **1** day). It renews automatically every minute-check; if the owner can't pay the bot is paused and shows a banner. Claiming daily keeps one bot online for free.
- **Subscription:** `$3/month` (`SUBSCRIPTION_PRICE_USD`) = unlimited runtime with no coins. Set `PAYMENT_URL` to a payment link (e.g. Stripe Payment Link); the dashboard button appends `client_reference_id=<username>`. After payment the admin presses **+30d sub** on the user in **Admin → Users**.

---

## 📊 Plans, usage meters & invoices

Four named plans sit on top of the coin/trial system, so nothing that already works changes — a plan is just a longer, bigger subscription.

| Plan | Price | Bots | Messages / month | AI replies / month | Chat history | API Pass |
| --- | --- | --- | --- | --- | --- | --- |
| **Free** | $0 (7-day trial) | 1 | 2,000 | 200 | 7 days | — |
| **Starter** | $3 / 30 days | 1 | 10,000 | 1,000 | 30 days | — |
| **Pro** | $8 / 30 days | 3 | 60,000 | 6,000 | 90 days | included |
| **Studio** | $20 / 30 days | 10 | 300,000 | 30,000 | 365 days | included |

- **`#/plans`** is the billing home: this month's meters, a six-month message trend, the four plan cards, and every invoice. The dashboard carries a compact strip with the same numbers, so you never have to go looking.
- **Buying a plan** (`POST /api/billing/plan`) opens `PAYMENT_URL` when one is configured, otherwise it records the request and points you at the Pay page — the admin approves it in **Admin → Payments** exactly like a subscription. Buying the plan you are already on **stacks** the days; switching plans starts the new one from today.
- **Metering** (`lib/usage.js`) counts WhatsApp messages the console sends, AI replies, commands, bot starts and coin claims per user per calendar month (`usage["<userId>:<YYYY-MM>"]`). Counters older than six months are pruned automatically. Metering is best-effort: a failed counter never blocks a send.
- **Soft limits.** Going over a message or AI cap shows an upgrade prompt in the console and on the dashboard; it does not silently drop messages.
- **Grace period.** When a plan lapses the bots keep running for `GRACE_DAYS` (default **2**) while the dashboard shows a renewal warning. After that normal coin billing resumes.
- **Invoices.** Every payment — approved, pending or rejected — gets a stable receipt number (`LB-202603-4F2A`) and a printable sheet with the seller block, line item, total in USD and ZiG reference. `GET /api/billing/invoices` and `GET /api/billing/invoices/:id` back the UI.
- Limits are overridable with `PLAN_FREE_BOTS`, `PLAN_STARTER_USD`, `PLAN_PRO_MESSAGES`, `GRACE_DAYS`, `SNIPPET_LIMIT` and friends — see `lib/plans.js`.

## ⚡ Console UX: saved replies, bulk actions, command builder

- **Saved replies** (`lib/snippets.js`). The ⚡ button in the WhatsApp composer opens a searchable library of answers you reuse. Replies belong to the **account**, so they follow you between numbers. Type `/price` in the composer (or click one) and the reply is inserted with `{name}`, `{first}`, `{group}`, `{bot}`, `{me}`, `{date}` and `{time}` filled in. Six starter replies are suggested on a new account; up to `SNIPPET_LIMIT` (60) per user.
- **Bulk bot actions.** Every card on the dashboard has a checkbox; select a few and start, restart or stop them in one request (`POST /api/bots/bulk`, up to 25 ids, partial success reported per bot).
- **Custom command builder.** **Commands** on a bot card opens a form that creates the same `!commands` the public API manages — text, image or webhook, with aliases, who can use it (`everyone`/`admins`/`owner`), where (`any`/`group`/`private`) and a cooldown. Webhook secrets are shown once. Needs the API Pass, same as the API routes; Pro allows 50 commands per bot, free allows none.

---

## 🏦 Payments, ZiG prices & contact admin

- **Pay page (`#/pay`)**: signed-in users see the admin's **NSB** bank accounts (ZiG `3251650604001`, USD `3251650604451`), their username as the payment reference, and a USD + ZiG price table.
- **ZiG prices**: ZiG = USD price x `zigPerUsd`. Default rate `26.57` (RBZ interbank, 27 Oct 2026); change it any time in **Admin -> Payments** or with `ZIG_PER_USD`. ZiG prices also appear on the public pricing section.
- **Admin -> Payments**: edit bank name, account holder name, accounts, exchange rate and instructions (stored in the database, backed up with everything else). Env overrides for first boot: `PAYMENT_BANK`, `PAYMENT_ACCOUNT_NAME`, `PAYMENT_ZIG_ACCOUNT`, `PAYMENT_USD_ACCOUNT`, `PAYMENT_INSTRUCTIONS`.
- **Contact admin (`#/support`)**: every user has a private thread with the admin (2000 chars/message, 5 messages/minute). Unread badge in the nav. The admin answers from **Admin -> Inbox**.
- **Coin packs**: one-off top-ups (default 100 coins = $1, 300 coins = $2.50; override with `PACK_SMALL_COINS/USD`, `PACK_LARGE_COINS/USD`). Users submit "I have paid" on the Pay page, the admin approves in **Admin -> Payments**, and the coins land in `bonusCoins` (never capped by `MAX_COINS`, never expire, spent after the free daily coins).
- **Referrals**: each user has a link `#/register?ref=<username>` on the dashboard (copy + WhatsApp share). The friend gets `REFERRAL_FRIEND_COINS` (20) bonus coins at signup; the referrer gets `REFERRAL_REFERRER_COINS` (40) once the friend's bot has been online `REFERRAL_MIN_UPTIME_MIN` (10) minutes. Cap `REFERRAL_MONTHLY_CAP` (10) rewards per referrer per 30 days. Blocked: self-referral, same-network signups, same WhatsApp session as the referrer, more than 3 welcome bonuses per IP. **Admin -> Referrals** lists everything.
- **Bots survive restarts**: bots that were running are resumed on boot (after `BOOT_RESUME_DELAY_SEC`, default 20s, so an overlapping old instance can release the WhatsApp session first). A **watchdog** checks every minute and restarts any bot that should be running but is down (with back-off), even after auto-restart gave up. On Render a **keep-alive** ping (`RENDER_EXTERNAL_URL`, disable with `KEEP_ALIVE=false`) stops the free plan from sleeping and taking all bots offline. Set `MONGODB_URI` or all users and bots are lost on every restart.

## 🆕 New: Settings, Custom bot settings & Crash alerts

| Feature | Plan | What it does |
| --- | --- | --- |
| **Change password** (`#/settings`) | Free | Users change their own password. All their other logged-in devices are signed out. Wrong-password attempts are rate limited. |
| **Custom bot settings** | Paid, `$1/month` (`ENVVARS_PRICE_USD`, `ENVVARS_DAYS`) | Per-bot environment variables (e.g. `PREFIX`, `OWNER_NUMBER`) set from the **Settings** button on a bot card. Up to 20 per bot. Platform-reserved names (`SESSION_*`, `PATH`, `NODE_*`, ...) are refused. Values are only injected while the pass is active; saved values are kept if it lapses. |
| **Crash alerts** | Paid, `$1/month` (`ALERTS_PRICE_USD`, `ALERTS_DAYS`) | A webhook (Discord, Slack or any HTTPS endpoint) is told when a bot goes down and when it has been back online for 30 seconds. Includes a **Send test alert** button. Webhooks are SSRF-guarded: HTTPS only, public addresses only, no redirects. |
| **Uptime history** | Free 24h, paid 30 days (`$1/month`, `UPTIME_PRICE_USD`, `UPTIME_DAYS`) | The **Uptime** button on a bot card shows uptime %, a bar chart and recent starts/stops/crashes. Everyone gets the last 24 hours; the paid pass adds 30 days of history, 7/30-day uptime and the full event list. Recording runs for everyone, so history is already there when a user upgrades. Data is stored in hourly buckets (a few KB per bot) and included in the MongoDB backup. |

The paid features are sold like the other add-ons: users pick them on **Pay** (`#/pay?buy=envvars` / `#/pay?buy=alerts`), the admin approves the payment and the pass switches on automatically. The admin can also grant 30 days with the **+env vars** / **+alerts** / **+uptime** buttons in **Admin -> Users**. Admins always have every feature.

- **Admin -> Bots: WhatsApp numbers.** Each bot row shows the WhatsApp number it is linked to (read from the session ID, then confirmed by the number the bot reports when it connects), its name, a live connection state (Connected / Connecting / Reconnecting / Session conflict / Logged out / Offline), how long ago the last log line came in, and **Copy** / **Test** buttons (Test opens `wa.me/<number>` so you can message the bot and check it answers). The top of the tab shows "X of Y bots connected". Numbers are admin-only and never returned by user-facing endpoints.

## 🗄️ MongoDB backup (keeps data on Render free)

Set one environment variable and the platform backs itself up:

1. Create a free cluster at [MongoDB Atlas](https://www.mongodb.com/cloud/atlas/register) (M0, free).
2. **Database Access** → add a user with a password. **Network Access** → allow `0.0.0.0/0` (Render's IPs change).
3. **Connect → Drivers** → copy the connection string, e.g. `mongodb+srv://user:pass@cluster0.xxxx.mongodb.net/`.
4. In Render → your service → **Environment** → add `MONGODB_URI` with that string and redeploy.

What happens: users, bots, coins, subscriptions and login sessions are mirrored to MongoDB ~2 seconds after every change, and restored automatically on boot whenever the local disk is empty (redeploy / wake from sleep). Bot WhatsApp session IDs live in the database, so bots come back too. If MongoDB can't be reached at boot the site still starts and backups pause for that run (it never overwrites the backup with an empty database). **Admin → Overview** shows backup status. Optional: `MONGODB_DB` (default `ladybug_cloud`).

---

## 💬 Ladybug Chat (the WhatsApp Web console)

Open any running bot and press **Web** to get a full browser client for the bot's number.

| Feature | Notes |
| --- | --- |
| **Voice notes** | Record in the browser (mic button, Esc cancels, 5 min max). The server converts it to OGG/Opus with ffmpeg and sends it as a real push-to-talk note, with "recording audio…" shown to the other side. Incoming voice notes get a waveform player with 1x / 1.5x / 2x speed and seek. |
| **Themes** | 11 built-in themes (Midnight, Daylight, AMOLED, Ladybug, Ocean, Forest, Violet, Graphite, Sunset, Mint, Rose), "follow my device", custom accent colour, custom bubble colours, corner roundness. |
| **Wallpapers** | Doodle, plain, dots, 4 gradients, or your own photo (resized and dimmable). |
| **Layout** | Text size, compact mode, Enter-to-send or Ctrl+Enter, sounds. Settings live in the browser (`wa_look`). |
| **Formatting** | `*bold*`, `_italic_`, `~strike~`, `` `mono` ``, code blocks and clickable links render in chats. Ctrl+B / I / E / Shift+X and a format bar in the composer. |
| **Emoji** | Categorised picker with recents. |
| **Quick replies** | Type `/` to insert saved replies. Manage them with the lightning button. |
| **@mentions** | In groups type `@` to pick a member; the message is sent with real mentions. |
| **Search** | `Ctrl+Shift+F` searches messages in every chat the bot has seen since it started. |
| **Drafts** | Unsent text is kept per chat, even after a reload. |
| **Export** | Right-click a chat, then **Export chat (.txt)**. |
| **Shortcuts** | Press `?` for the list (Alt+Up/Down switches chats, Ctrl+, opens appearance). |

The logo lives in `public/img/wa-logo.svg` (PNG sizes next to it). Chats and messages are saved (see **Saved message history** below).
New endpoints: `POST /api/bots/:id/web/sendvoice`, `GET /api/bots/:id/web/search`, and `mentions` on `POST /web/send`.

### Link up to 12 WhatsApp numbers from the web client

The left rail of **WhatsApp - by Ntandomods** now has an account switcher:

- Every number you have linked shows as a coloured avatar with an online dot. Click one to switch; the **+** button (or the people icon at the top of the chat list, which also works on mobile) opens **WhatsApp accounts**.
- **Link a new device**: type the number, press *Get code*, then on that phone open WhatsApp > Linked devices > Link a device > *Link with phone number instead* and type the 8-character code. When WhatsApp confirms, the console creates the bot, starts it and switches to it. No dashboard visit needed.
- **Previously linked** numbers (saved sessions) can be restored in one click without pairing again.
- **Remove** unlinks a number from the console (the session stays saved so it can be restored).
- The limit is **12 accounts per user** (`WEB_ACCOUNT_LIMIT`, default 12). Links made from the console are allowed up to that limit even if the plan's bot-slot limit is lower. Set `WEB_LINK_RESPECT_BOT_LIMIT=1` to make console links obey the paid bot-slot limit again.
- Every linked number is its own bot process, so 12 accounts need roughly 12 x the memory of one bot. Check your Render instance size.

API: `GET /api/web/accounts`, `POST /api/web/accounts/link {jobId, name?}` (after `POST /api/session/pair` reports `ready`), `POST /api/web/accounts/restore {deviceId, name?}`.

### Rich messages

- **Reply quotes** show the message being replied to (click to jump to it); **forwarded** tag.
- **Reactions**: a quick emoji row (👍 ❤️ 😂 😮 😢 🙏) on top of the message menu; reactions from both sides appear as chips under the bubble and update live. Click your own chip to remove it.
- **Polls**: create from the attach menu (2-12 options, single or multiple answers); incoming polls render as cards. Votes are counted in the phone app.
- **Location**: send your browser location or typed coordinates; incoming pins show a card with OpenStreetMap / Google Maps links (no map tiles are loaded, so nothing leaks to third parties).
- **Contact cards**: send a vCard from the attach menu; incoming cards have a *Message* button.
- **Link previews** for incoming links, **jump to latest** button with a counter for messages that arrived while you were scrolled up, and **swipe right to reply** on touch screens.

New routes: `POST /bots/{id}/web/sendpoll | sendlocation | sendcontact` (same 20 messages a minute guardrail).

---

## 🚀 Deploy on Render

### Option A — Blueprint (recommended)

1. Push this repo to GitHub.
2. In Render: **New → Blueprint**, pick the repo. Render reads `render.yaml`.
3. Set `ADMIN_PASSWORD` (defaults to `mods`) and click **Apply**.
4. Wait for the first deploy, open the URL, log in as **Ntando / mods**.
5. Go to **Admin → Installer → Install from GitHub**. Done.

### Self-healing bot dependencies

The bot source is installed without its `node_modules` (they are gitignored), and on an
ephemeral filesystem they vanish on every redeploy. The platform now repairs itself:

- Installing the bot (GitHub or ZIP) automatically starts `npm install` in `bots/ladybug`.
- Starting a bot checks `node_modules` first; if anything is missing it installs the
  dependencies, streams the output into the bot log as `[deps] ...`, then starts the bot.
- On boot, any bot that was running is only resumed after dependencies are verified.
- If a crash is caused by `Cannot find module`, the host stops the restart loop and tells
  you to run **Admin → Bot Installer → Install Dependencies** instead of retrying 5 times.
- Lifecycle scripts are allowed during install (`NPM_CONFIG_DANGEROUSLY_ALLOW_ALL_SCRIPTS`),
  otherwise npm 11.6+/12 skips them and native modules such as `sharp`, `canvas` and
  `ffmpeg-static` end up broken.

> **Free vs persistent data:** Render's free plan has **no persistent disk**, so accounts, bots and session folders live on the ephemeral filesystem and reset whenever the service redeploys or wakes from sleep. That is fine for trying it out. For permanent storage, switch the service to `plan: starter`, uncomment the `disk:` block in `render.yaml`, and set `DATA_DIR=/var/data` and `BOT_DIR=/var/data/bots/ladybug`.

### Option B — Manual Web Service

- **Environment:** Node
- **Build:** `npm install`
- **Start:** `node server.js`
- **Disk:** optional — add a 1 GB disk at `/var/data` only if you use a paid instance (free plans can't mount disks)
- **Env vars:**

```
ADMIN_USERNAME=Ntando
ADMIN_PASSWORD=mods
SESSION_SECRET=<random long string>
DATA_DIR=/var/data          # or ./data on the free plan
BOT_DIR=/var/data/bots/ladybug
NODE_ENV=production
```

Health check path: `/healthz`

---

## 🧑‍💻 Local development

```bash
npm install
cp .env.example .env      # edit if you like
npm start
# open http://localhost:3000
```

Default admin: **Ntando / mods**.

After logging in as admin, install the bot code:

```bash
curl -b cookies.txt -X POST localhost:3000/api/admin/installer/github \
  -H 'Content-Type: application/json' -d '{}'
curl -b cookies.txt -X POST localhost:3000/api/admin/installer/deps
```

---

## 🔑 Getting a session ID

Users don't need to run anything locally. In **Dashboard → New Bot** they enter their phone number with country code and click **Get code**. The platform asks WhatsApp for a pairing code, shows it in the browser, and once the user enters it under *WhatsApp → Linked devices → Link with phone number*, the session is generated and filled in automatically.

A session ID looks like:

```
Ladybug!H4sIAAAAAAAA...   (base64 of gzipped creds.json)
```

It can also be pasted manually if the user already has one. The host only ever shows a masked preview afterwards.

---

## 🗂️ Project layout

```
server.js            Express app + all routes
lib/store.js         JSON datastore (atomic writes, debounced)
lib/bots.js          Process manager (spawn/stop/restart, logs, auto-restart)
lib/installer.js     GitHub/ZIP installer + npm dependency runner
lib/sessiongen.js    Pairing job manager (in-browser session generation)
lib/sessiongen-worker.js  Baileys worker that requests the pairing code
lib/team.js          Team access: roles, invites, ownership transfer
lib/mailer.js        Transactional email (Resend/SendGrid/Mailgun/Postmark + file outbox)
lib/authmail.js      Verify and reset tokens, invite email glue
public/              Vanilla JS SPA (landing, auth, dashboard, admin)
bots/ladybug/        Installed bot code (gitignored, runtime)
data/                db.json (gitignored, runtime)
render.yaml          Render blueprint
```

See [TEAM_ACCESS.md](TEAM_ACCESS.md) for sharing a bot and [EMAIL.md](EMAIL.md)
for transactional email plus the DNS records for real `@remotewire.net` mailboxes.

---

## 🔌 API overview

**Auth** `POST /api/auth/register|login|logout`, `GET /api/auth/me`
**Bots** `GET|POST /api/bots`, `PATCH|DELETE /api/bots/:id`, `POST /api/bots/:id/start|stop|restart`, `POST /api/bots/bulk`, `GET|DELETE /api/bots/:id/logs`, `GET /api/bots/:id/logs/download`
**Billing** `GET /api/billing`, `GET /api/plans`, `GET /api/billing/usage`, `GET /api/billing/invoices[/:id]`, `POST /api/billing/plan`
**Saved replies** `GET|POST /api/snippets`, `PATCH|DELETE /api/snippets/:id`, `POST /api/snippets/:id/use`
**Custom commands** `GET|POST /api/bots/:id/commands`, `PATCH|DELETE /api/bots/:id/commands/:cid`, `POST /api/bots/:id/commands/:cid/enable|disable|rotate-secret`
**Sessions** `POST /api/session/pair` (body `{phone}`), `GET|DELETE /api/session/pair/:id`
**Public** `GET /api/status`, `GET /healthz`
**Admin** `GET /api/admin/stats|users|bots|installer`, `PATCH|DELETE /api/admin/users/:id`, `DELETE /api/admin/bots/:id`, `POST /api/admin/installer/github|upload|deps`

---

## ⚠️ Notes

- Render's free tier spins down idle services; bots stop when the instance sleeps. Use a paid instance or an uptime pinger for 24/7 bots.
- Session IDs are secrets. They are stored in `db.json` on the persistent disk — restrict access to the disk and rotate `SESSION_SECRET` if leaked.
- Change the default admin password before exposing the service publicly.

---

Made with 🐞 by **Ntandomods**.


## 🗂️ Ladybug Drive: 1 TB storage on Render

A visual file manager (`#/storage`): drag-and-drop upload with progress, folders, rename, download, delete, a colour-coded usage bar per file type and a platform capacity card.

- **Capacity:** `STORAGE_TOTAL_GB` (default `1024` = 1 TB) for the whole platform, `STORAGE_USER_GB` (default `5`) per user, `STORAGE_MAX_FILE_MB` (default `2048`) per file. Capacity shown is always clamped to the real disk size, so the UI never promises space that does not exist.
- **Where files live:** `STORAGE_DIR` (default `$DATA_DIR/storage`). Each user is jailed to their own folder (path traversal is blocked) and files are deleted with the account.
- **Deploy with 1 TB on Render:** use `render.storage.yaml` (Starter plan + `sizeGB: 1024` disk mounted at `/var/data`). Persistent disks cost about $0.25/GB/month on Render, so ~$256/month for 1 TB plus the instance. Render does not publish a maximum disk size: if 1024 is rejected, lower `sizeGB` or contact Render support. Disks can grow but not shrink.
- The free plan has no persistent disk, so files there are lost on redeploy. Use the storage blueprint for anything real.

## 🛡️ Service hardening

Security headers on every response, gzip compression, per-IP rate limits (sign-in, sign-up, API, drive), live per-bot memory/CPU on the dashboard, and a richer `/healthz` (memory, load, bots running). Set `ADMIN_USERNAME` and `ADMIN_PASSWORD` yourself - the server warns at boot if the old default is still in use.

## Public API (v1)

> APIs powered by **Ntandomods Developers**. Every response carries `X-API-Provider: Ntandomods Developers`.

Control your bots from scripts, CI or your own dashboard. Log in, open **API** in the top bar, create a key, and send it as a bearer token to `/api/v1`:

```bash
curl https://YOUR-SITE/api/v1/bots -H "Authorization: Bearer lbk_your_key"
```

Full reference in the dashboard (API page) and machine-readable at `/api/v1/openapi.json`.

### Free vs API Pass ($5 / 30 days)

| | Free | API Pass |
| --- | --- | --- |
| Read endpoints (`me`, `billing`, `usage`, `bots`, `logs`, `uptime` 24h) | yes | yes |
| Keys | 1 read-only | 5, read or write, optional expiry + IP allowlist |
| Rate limit | 30 / min | 600 / min |
| Start / stop / restart bots | no | yes |
| Create, rename, delete bots (`POST /bots`, `PATCH`, `DELETE`) | no | yes |
| WhatsApp pairing for customers (`/session/pair`) | no | yes |
| Env vars over the API (`/bots/{id}/env`) | no | yes |
| Signed webhooks (`/webhooks`) | no | yes |
| Live log stream (`/bots/{id}/logs/stream`, SSE) | no | yes |
| 30-day uptime, 7-day resource history | no | yes |
| Crash alerts, custom bot settings, uptime history passes | separate | included |

The pass is bought on the Pay page (`item: api`, price `API_PRICE_USD`, length `API_DAYS`) and approved by the admin like the other passes, or granted from the admin user list (**+API**).

### Webhook events

`bot.started`, `bot.stopped`, `bot.crashed`, `bot.online`, `bot.logged_out`, `bot.conflict` (plus `webhook.test`). Each request is signed:

```
X-Ladybug-Timestamp: <unix seconds>
X-Ladybug-Signature: v1=<hex HMAC-SHA256 of "<timestamp>.<raw body>" with the webhook secret>
```

Reject timestamps older than 5 minutes. Failed deliveries are retried at 0s, 5s and 30s; an endpoint that fails 20 deliveries in a row is paused.

### Security

Keys and webhook URLs are checked server-side: keys are stored as SHA-256 hashes and see only the owner's bots; webhook URLs must be public HTTPS (private ranges blocked); log output hides session IDs and env values; API keys cannot touch passwords, payments or the file drive.

### WhatsApp-safety guardrails

Automation that reconnects or re-pairs in a loop is a classic way to get numbers restricted, so the API enforces limits on top of the usual rate limit (HTTP 429 with `Retry-After` and `"guardrail":"whatsapp-safety"`):

- Start / restart: 1 per 30 s and 6 per hour, per bot (stop is never limited).
- Pairing: 5 per account and 2 per phone number, per hour.

The Developers page (`#/developers`) has the full guide, including a "Avoid WhatsApp bans" checklist. Nothing can guarantee a number is never restricted; Ladybug is not an official WhatsApp product.


---

## API v1.3 (Ntandomods Developers)

- **Keys end with `_ntandomods`**: new keys look like `lbk_<48 hex>_ntandomods`. Keys issued before this change keep working.
- **Custom commands**: `POST /api/v1/bots/:id/commands` creates a command the bot answers in WhatsApp (types `text`, `image`, `webhook`; access `everyone|admins|owner`; scope `any|group|private`; per-user cooldown). Also `GET/PATCH/DELETE /bots/:id/commands/:cid`, `POST .../enable|disable`, `POST .../rotate-secret`, `POST /bots/:id/commands/bulk` (up to 25, all or nothing) and `GET /commands/meta`. Needs an API Pass and a write key. Commands are stored on the bot, written to `data/custom-commands/<botId>.json` and hot-reloaded by the bot, so no restart is needed. Custom commands take priority over built-ins with the same name.
- **Webhook commands** are POSTed JSON, signed with `X-Ladybug-Signature: sha256=<hmac>`, 5 s timeout, HTTPS only, private/internal addresses blocked (including after DNS resolution).
- **Advanced behaviour**: `X-Request-Id` on every response, uniform errors `{error, code, requestId}`, `Idempotency-Key` on POST (10 min replay), pagination/filtering on `GET /bots` (`status`, `q`, `limit`, `offset`), log filters (`since`, `stream`, `q`) with a `cursor`, and batch control `POST /bots/actions`.
- The installer re-applies the one-line `handler.js` hook and copies `lib/bot-shims/customCommands.js` after any bot update, like the premium gate.

### Status, media gallery, chat labels and contacts

- **Status (stories)**: the circle button in the left rail. Shows what your contacts posted in the last 24 hours (text, photo, video) in a full-screen viewer (tap or arrow keys to step, Space pauses, Esc closes) and marks them viewed, subject to your own read-receipts privacy setting. **Add** posts a text status (8 colours, 8 fonts), or a photo / MP4 (max 8 MB) with a caption, to all known contacts or only the ones you tick. Delete your own status from the viewer. Posting is limited to 10 an hour per number. Statuses live in the bot's memory only and expire after 24 h.
- **Media, docs and links**: the picture button in the chat header (also in the chat menu and the info drawer). Photos and videos in a grid by month, documents and audio as a list, links with previews. It is built from the messages the bot has seen (last 200 per chat), so it grows while the bot stays online. Opening a file downloads it on demand (8 MB limit).
- **Chat labels**: the tag button in the rail, or **Labels...** in a chat's menu. Up to 20 coloured labels, 6 per chat. Labels show as chips on the chat list and as a filter bar (including "No label"). They are saved on the platform per linked number (not in the browser), so they follow you across devices and survive redeploys when `MONGODB_URI` is set. They are local to the console: they are not WhatsApp Business labels on the phone.
- **Contacts**: the address-book button in the rail, and the **New chat** button. Search contacts, type any number to chat, and **New contact** (name + number, checked against WhatsApp first). Names are saved on the platform and also pushed to the phone's address book when WhatsApp accepts the sync. Edit or remove saved contacts; "Save to contacts" also appears in a chat's info drawer.

### Automation: always online, auto-view status, auto-save status

The bolt button in the rail opens three switches. They are saved on the platform per linked number, passed to the bot at start (`LADYBUG_AUTO`) and applied live when you flip them.

- **Always online**: sends an "available" presence every 25 s while connected (and right after each reconnect), so the number keeps showing Online. Trade-off: while a linked device is online, WhatsApp may stop notifying the phone about new messages.
- **Auto-view status**: a new status (posted in the last 10 minutes, received live) is marked as viewed after a human-like 2-7 s pause, with 1.5-4 s between several. The poster sees the view only if read receipts are on in Profile > Privacy.
- **Auto-save status**: drives the bot's own status saver (`.savestatus on|off`), which forwards each new status to the owner's "Message yourself" chat. Needs the bot's `utils/savestatus.js`; the switch is disabled if the bot version doesn't have it. A setting you never touched is left alone, so a value set with `.savestatus` is not overwritten.
- The story viewer also has a download button to save a photo, video or voice status to your device.

API: `GET|POST /api/bots/:id/web/automation {online?, viewStatus?, saveStatus?}`.

API (all under `/api/bots/:id/web`): `GET status`, `GET status/media?id=`, `POST status/seen {ids}`, `POST status/post {kind:'text'|'media', text, bg, font, data, caption, audience?}`, `POST status/delete {id}`, `GET gallery?jid=&kind=media|docs|links`, `GET|POST contacts {phone, name}`, `POST contacts/remove {jid}`, `GET|POST labels`, `PUT|DELETE labels/:labelId`, `POST labels/assign {jid, labelId, on}`.

---

## Pairing, linked devices & WhatsApp Web console

- **Pairing fix**: WhatsApp closes the stream with "restart required" (515) right after the code is accepted; the pairing worker now reconnects on the saved credentials so the link completes (it used to stall until the timeout). Pairing codes are always `MRNTANDO` (override with `PAIRING_CODE`, exactly 8 letters/digits). The code still has to be typed into WhatsApp > Linked devices by the phone's owner: it cannot link a number on its own.
- **Linked devices**: every number a user pairs, adds to a bot, or deletes with a bot is saved to their account. Restore it onto a new or existing stopped bot without pairing again (dashboard: Create/Edit bot > "Restore a previously linked device"; API: `GET /devices`, `POST /devices/:id/restore {name | botId}`). Devices WhatsApp logged out are flagged and need a fresh pairing. Pairing jobs are only readable by the user who started them.
- **WhatsApp Web console**: the "WhatsApp Web" button on a bot (`#/web?bot=ID`) shows chats, conversations, live incoming messages, replies, reactions and read receipts, and can start a chat with any number. API: `/api/v1/bots/:id/web/{chats,messages,send,read,lookup,stream}`. It talks to the bot over the child-process IPC channel (`lib/bot-shims/webBridge.js`, hooked into `index.js` by the installer), saves chats and messages to disk (see **Saved message history**), and limits sending to 20 messages a minute per bot.

## 💬 WhatsApp - by Ntandomods (web client)

The old "WhatsApp Web" console is now a full-screen WhatsApp Web look-alike called **WhatsApp - by Ntandomods**: icon rail, chat list with Online / Unread filters, doodle chat background, bubbles with tails, double ticks, emoji picker, light and dark theme (saved per browser) and a mobile layout. Open it from the **WhatsApp** button on a bot card.

**Chatting with your own number ("Message yourself")**: WhatsApp delivers messages you type on your phone to a linked device as `append`, which the bot used to skip. Fresh messages from the linked account are now processed, the linked account is always treated as the owner (no `OWNER_NUMBER` needed), and every incoming message prints one `[msg] type=… fromMe=… chat=… text="…"` line in the bot log. The installer re-applies this patch after every upstream install/update.

### Profile & settings (inside WhatsApp - by Ntandomods)

Click your avatar in the left rail (or the person icon at the top of the chat list) to open **Profile**:

- change your **name**, **About** text and **profile photo** (photos are centre-cropped and shrunk in the browser) or remove the photo
- **Privacy**: last seen, online, profile photo, About, read receipts, who can add you to groups, who can call you
- **Default disappearing messages** for new chats (off / 24 h / 7 d / 90 d)
- **Blocked contacts** list with one-click Unblock; the 🚫 button in a chat header blocks that contact

Changes are limited to 8 a minute per bot. The same actions exist in the API under `/bots/{id}/web/profile | privacy | blocklist | block | disappearing`.

### More in WhatsApp - by Ntandomods

- **Photos and files**: attach button, paste a screenshot or drop a file on the chat; preview and caption before sending (8 MB limit; big photos are shrunk automatically). Incoming photos and stickers open by themselves, videos, audio and documents open or download on click.
- **Message menu** (hover chevron or right click): reply, react, copy, forward, star, download, **edit** (own text, 15 min) and **delete for everyone**. Edits and deletions by the other side update live.
- **Chat list**: pin (up to 3), archive, mute and mark as read from the chevron or right click. Pins, archive, mutes and stars are stored in your browser only.
- **Search inside a chat** (highlighted matches, Enter for next), **Ctrl/Cmd+K** to focus chat search, **Esc** closes panels.
- **Group info** (members, admins, description) and contact info drawer; **Starred messages** list in the left rail.
- **Notifications**: message sound and desktop notifications (Profile -> Notifications), unread count in the browser tab title.

New API routes: `GET /bots/{id}/web/media | group`, `POST /bots/{id}/web/delete | edit`.


## 💾 Saved message history (WhatsApp Web console)

Chats and messages no longer vanish when you close the app or the bot restarts.

- The bot saves a snapshot (last 200 messages per chat, up to 300 chats, contacts, deleted-message log) to `data_<botId>/webchat.json` a few seconds after anything changes, and again on shutdown. It is reloaded automatically on start.
- While the bot is **offline**, the console still lists chats and shows the saved conversations (read-only, with a banner). Sending needs the bot online.
- With `MONGODB_URI` set, each snapshot is gzipped into the `wachats` collection. A running bot is mirrored every 20 seconds whenever its file changed, immediately when it stops, and once more on platform shutdown (after the bots have flushed), so a redeploy cannot lose the last minutes of messages.
- On boot the **newest copy wins**: if the disk file is missing *or older* than the cloud copy, the cloud copy is restored. This matters on hosts with a persistent disk, where an old `webchat.json` would otherwise be served after a restart.
- If the console is opened before the bot has started (fresh disk), it pulls the cloud copy on demand, so history appears straight away.
- Deleting a bot deletes its saved history, locally and in MongoDB.
- Without `MONGODB_URI` everything still works from the local file; the mirror is a no-op and the site starts normally even if MongoDB is unreachable.
- Not saved: media files (only captions, metadata and small previews), so old photos/videos cannot be re-downloaded after a restart; contact statuses (they expire after 24 h anyway).
- Code: `lib/bot-shims/webBridge.js` (persistence), `lib/chat-archive.js` (offline reads + MongoDB mirror).

## 📢 Channels (WhatsApp newsletters)

The megaphone button in the console rail opens **Channels**.

- **Follow by link**: paste `https://whatsapp.com/channel/...` (or an id ending in `@newsletter`). The channel is followed and added to the console's list. WhatsApp does not let a linked device list the channels a phone already follows, so channels followed on the phone appear only after you paste their link here.
- **Read**: recent posts with view counts and reactions. New posts arrive live while the number is online, are saved with the rest of the history, and stay readable (read-only) while the bot is offline.
- **Post**: if the number owns or admins a channel, post text or a photo / short video (8 MB). Held to 10 posts an hour per bot.
- **Create**: name + description (3 a day per bot; WhatsApp decides which numbers may create channels).
- **Mute / unfollow / copy link** from the channel screen. Follows are limited to 20 an hour.
- Not supported: browsing the public channel directory, opening full-size media from other channels (thumbnails only), editing channel name/picture.
- API (dashboard session): `GET /api/bots/:id/web/channels`, `GET .../channels/posts?jid=`, `POST .../channels/{add,unfollow,mute,create,post}`. Code: `lib/bot-shims/webBridge.js` (channel section), `lib/webconsole.js`, `public/js/wa-channels.js`.

## 📜 Terms and Conditions (Ntandomods INC)

- Public page at `#/terms`, linked from the landing-page footer and the sign-up form. The text lives in `public/js/terms.js` (edit it there; bump `VERSION` and `UPDATED` when it changes).
- Sign-up now requires ticking "I agree to the Terms and Conditions". The server rejects registration without it and records `termsAcceptedAt` and `termsVersion` on the user.
- Accounts created before this update have no recorded acceptance; the Terms say continued use counts as acceptance.
- The text is a practical draft. Have a lawyer check it (especially governing law, refunds and data protection) before relying on it.

## Installed app extras
The installed / Android app has features the website does not: a fleet Command Center with smart alerts, PIN and fingerprint app lock, AMOLED theme, gestures and diagnostics. See [APP_PLUS.md](APP_PLUS.md).

## Business profile, feature requests, rating, mobile console
See [HUB_AND_MOBILE.md](HUB_AND_MOBILE.md).
