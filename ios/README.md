# Ladybug Cloud for iPhone and iPad

A Capacitor shell around the live site with native notifications (Local Notifications plugin) and the full console.

**You cannot build iOS apps on Windows or Linux.** Apple requires macOS + Xcode, so the build runs on GitHub's free macOS machines (workflow "iOS app").

1. In GitHub: Settings > Secrets and variables > Actions > Variables, add `APP_URL` = your https site address.
2. Run the "iOS app" workflow. It produces `LadybugCloud-ios.xcarchive.zip` (unsigned) as a downloadable artifact.
3. To install on real iPhones or publish to the App Store / TestFlight you need an Apple Developer account (USD 99 / year). Open the project on a Mac (`cd ios && npm i && APP_URL=... npm run setup && npx cap add ios && npx cap open ios`), pick your Team under Signing, then Product > Archive.

Until then, iPhone users can already install the site as an app: Safari > Share > Add to Home Screen (the PWA has icons, offline shell and the same console).
Note: web push for the PWA works on iOS 16.4+ only when added to the Home Screen.
