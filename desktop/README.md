# Ladybug Cloud for PC (Windows, macOS, Linux)

Native Electron shell around the live Ladybug Cloud site.

1. Set your live site address in `app.config.json` (`appUrl`), or build with the `LADYBUG_URL` env var for testing.
2. `npm install && npm run dist:win` (or `dist:mac`, `dist:linux`). Installers appear in `dist/`.
3. Easiest: push a tag like `v1.0.0` (or run the "Desktop apps" workflow in GitHub Actions). It builds all three and attaches the installers to the release.

Features: tray icon (keeps running so messages arrive), native notifications, unread badge, window memory, single instance, offline screen.
Windows installers are unsigned, so SmartScreen shows "More info > Run anyway" until you add a code-signing certificate.
