# Business profile, feature requests, app rating, admin panel and mobile console

## Business profile ("What are you using Ladybug for?")
- Shown once on the dashboard after sign-in (skippable, remembered). Editable any time at `#/feedback?tab=profile`.
- Use cases, goals, business name/type, team size, audience size, country, website, notes.
- API: `GET/PUT /api/hub/profile`, `POST /api/hub/profile/skip`.
- Admin: **People > Business profiles** shows totals, a breakdown chart, a search box and CSV export.

## Feature requests
- Users post ideas, vote (one vote each, toggle), filter by status, see the team's reply. 5 ideas/day, duplicate titles are caught.
- API: `GET/POST /api/hub/features`, `POST /api/hub/features/:id/vote`, `DELETE /api/hub/features/:id`.
- Admin: **Feedback > Feature requests**. Set a status (new, planned, in progress, done, declined) and a note; the author gets an Activity entry.

## Rate the app
- 1-5 stars + comment, one rating per user (can be changed). A gentle nudge appears after a few visits, at most every 14 days. Tracks platform: android / installed / web.
- API: `GET/PUT /api/hub/rating`, `POST /api/hub/rating/snooze`.
- Admin: **Feedback > App ratings** (average, breakdown, latest comments).

## Admin panel
Five sections (Overview, People, Bots, Money, Feedback), each with sub-tabs, red badges for unread messages / pending payments / new requests, and an attention strip on the dashboard. Tables scroll sideways on phones.

## WhatsApp console on a phone (no "Desktop site")
- `appmode.js` now also switches on for phones/small tablets in a normal browser (coarse pointer + device screen <= 820px, so it still works if the browser pretends to be a desktop). "Website view" in the All features sheet switches it off; a floating "App view" pill brings it back. `?app=0` / `?app=1` still force either.
- Console: a **Features** button in the chat-list header (all screen sizes) and a phone bottom bar (Chats, Status, Features, Radar, Menu).
- `wa-features.js` is one searchable sheet that groups every console tool by job (Chats & inbox, Automation, AI & language, People & groups, Insights, Account & look) plus links to the rest of the site. Recently used tools float to the top.
- The tool map lives once in `public/js/app.js` (`const TOOL = {...}`) and feeds both this sheet and the installed app's deep links.

## Android app
The APK is a WebView wrapper that always loads the live site, so everything above reaches the Android app without a new APK. Native-only work (FCM push when the app is closed) still needs the original Android project.
