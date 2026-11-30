# Android app

The Android app is a native wrapper (WebView) around this site. It always loads the live
site in full app mode, so site updates reach the app without a new APK.

- Download page: landing page hero button and the "Android app" section, plus the
  "All features" sheet inside the installed app.
- File served at `/download/android` (also `/downloads/ladybug-cloud.apk`) from
  `public/downloads/ladybug-cloud.apk`.
- `public/downloads/version.json` holds the newest app version. The app compares it with its
  own version (from its user agent, `LadybugCloudApp/x.y`) and offers an update.

## Releasing a new APK
1. Replace `public/downloads/ladybug-cloud.apk` with the new signed build.
2. Update `versionName`, `versionCode`, `sizeBytes` and `sha256` in `public/downloads/version.json`.
3. Deploy. Always sign updates with the same keystore, or Android refuses to update the app.

## WhatsApp console inside the app (v1.3)
- Incoming-message notifications work through a native bridge (`window.LadybugApp`); tapping a
  notification opens that chat. Notifications are switched on automatically on first use.
- "Keep receiving messages in the background" (console Settings) runs a small foreground service
  so Android does not freeze the live connection while the app is minimised. Back twice minimises.
- When the app returns to the foreground the console re-syncs chats and the open thread
  (`window.__lbResume`), so nothing sent while away is missing.
- The attachment picker offers the camera (photo/video) as well as files; voice notes use the mic.
- Swiping the app away from Recents stops it. Notifications with the app fully closed need
  FCM push, which is not wired up yet.

## App Plus (no new APK needed)
Command Center, smart alerts, PIN / fingerprint lock, AMOLED theme, gestures and diagnostics ship
with the site. See `APP_PLUS.md`. The APK in this repo is compiled (no Java source is checked in),
so native-only work such as FCM push needs the original Android project.
