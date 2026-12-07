# Business Guard

$10 / 30 day pass, up to 5 company-owned WhatsApp lines. Read-only guardian mode (same plumbing as Parental Guide).

- Engine: `lib/bizguard.js` | API: `/api/bizguard/*` in `app.js` | UI: `public/js/bizguard.js` (`#/business`) | tests: `test/bizguard.test.js`
- Tracks: first-reply time (business hours only), customers waiting, sales enquiries, quotes needing follow-up.
- Flags: card numbers / OTPs / passwords (masked before storage), supplier bank-detail fraud, abuse, complaints, legal threats, staff moving customers off-platform, competitor and watch words.
- Transparency: owner must confirm the line is business-owned and staff are told; the line gets a one-time notice; no "read every chat" mode.
- Env: `BIZGUARD_PRICE_USD`, `BIZGUARD_DAYS`, `BIZGUARD_LINES`, `BIZGUARD_PAIRING_CODE` (default BIZGUARD).
