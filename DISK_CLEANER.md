# Automatic disk cleaner

`lib/disk-cleaner.js` runs one minute after boot and then every 30 minutes (`DISK_CLEAN_INTERVAL_MIN`).

**Normal sweep** removes stale scratch only: bot video/yt-dlp temp files and pairing folders in the
OS temp dir (2h+), per-bot temp folders (2h+), unfinished Drive uploads (1h+), session write
temps, and npm logs (24h+).

**Deep sweep** runs when the disk is >= 85% full (`DISK_CLEAN_HIGH_PCT`) or when an admin
triggers it: scratch older than 10 minutes goes, and the npm download cache is cleared.

**Never touched:** `db.json`, login sessions, bot sessions and data, the chat ledger, and
everything in a user's Drive.

Admin API: `GET /api/admin/disk` (status + last run), `POST /api/admin/disk/clean` (deep sweep now).
Turn the whole thing off with `DISK_CLEAN=off`.
