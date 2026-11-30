# App Plus: what the installed app does that the website does not

Everything here runs only in app mode (installed PWA or the Android app, which always
loads the live site in app mode). The website is untouched: `public/js/appplus.js` exits
immediately when `window.LBAPP.on` is false, and a UI test checks that.

Because the Android APK is a wrapper around the live site, none of this needs a new APK.
Deploy the site and every installed app has it on next open (service worker `ladybug-v23`).

## Command Center
Open it from the pulse icon in the app bar (it carries a live green / amber / red dot), by
long-pressing the Home tab, or from the **All features** sheet.

- Fleet health ring (0-100) and "3 of 4 bots online"
- **Needs attention**, most urgent first: crashed, suspended, restart loop, coins running out
  within 48h, no WhatsApp session, message / AI limits reached or at 80%
- Per bot: status, uptime, restarts, memory, CPU, health bar, Start / Stop / Restart / Console
- Start all / Restart all / Stop all (uses `POST /api/bots/bulk`)
- This month's message and AI meters, plan and coin balance

Server side: `GET /api/app/overview` (auth) returns all of that in one call, built by
`lib/appsuite.js`. `GET /api/app/ping` is a tiny no-auth latency probe. The overview never
includes session IDs or env vars.

## Smart alerts
The app polls the overview (30s in the foreground, 2 min in the background, 90s / 5 min with
Battery saver) and diffs it against the last poll: a bot crashed, went offline, came back, or a
new high-severity problem appeared. It shows a system notification when the app is in the
background and permission was granted, otherwise an in-app toast, with a haptic buzz. The first
poll after opening never alerts. Tapping a notification opens that bot's console.

Limit: this works while the app process is alive. Alerts with the app fully closed need server
push (FCM or Web Push), which is not wired up.

## App lock
- 4 to 8 digit PIN, stored only as a salted PBKDF2-SHA256 hash (120k rounds) on the device
- Optional fingerprint / face unlock through WebAuthn (platform authenticator)
- Locks on every cold start; re-locks after 0 / 1 / 5 / 15 / 60 minutes in the background
- Wrong PINs: 4 free tries, then 30s, 60s, 5m, 15m, 1h cooldowns
- Privacy blur hides the screen in the app switcher
- "Forgot PIN? Sign out" signs the account out and removes the lock

This is a convenience gate for a phone that is handed around. It is not a replacement for the
account password and does not protect against someone with full control of the device.

## App Lab
Theme (Midnight or true-black AMOLED), five accent colours, text size 85-130%, haptics,
gestures, battery saver, smart alerts, privacy blur, and diagnostics: app version, connection
type, server latency (median of 3), offline support, storage used, bots online, last sync.
Buttons copy a report, clear the offline cache, or reset app settings.

## Gestures, offline, shortcuts
- Pull down at the top of a page to refresh; swipe from the left edge to go back (off in the
  WhatsApp console, which has its own gestures)
- Offline banner; the Command Center shows the last known fleet data and disables controls
- Home-screen icon long-press shortcuts: Command Center, WhatsApp chats, Activity

## Tests
- `test/app-plus.test.js`: server health / attention / diff logic, client helpers (PIN hashing,
  lockout ladder, prefs sanitising), server and client diff must agree, wiring checks
- `test/app-plus-ui-harness.js`: real browser run of Command Center, lock, Lab, themes, offline
  (needs a running server, see the header of the file)
