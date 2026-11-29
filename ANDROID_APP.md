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
