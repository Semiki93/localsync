# Changelog

All notable changes to LocalSync. The PC receiver and the Android app share version numbers from 1.3.0 on.

Version 1.3.0 is the first public release. Versions 1.0 to 1.2 were development builds of the Android app and were never published for download.

## Unreleased

### Added

- Restore photos, videos, audio and documents to the same phone or a new one. Someone at the PC chooses what to send.
- Choose single contacts when restoring a contact backup.
- Back up audio and documents. Both are off until you turn them on in the app.
- **Gallery** in the console, with filters for phone, type, album and month.
- **Second copy** of all backups on another drive.
- **Check all files** finds damaged and missing copies. It runs every month unless you change it.
- **Back up automatically** while the phone charges, for phones whose syncs the PC accepts automatically. Off by default.
- **Only on trusted Wi-Fi** in the Android app. Off by default.
- An icon in the Windows notification area, with notifications for new requests.

### Changed

- **Free up space** makes the PC read every copy again before anything is deleted on the phone.
- A backed up file that was changed on the PC no longer counts as a copy when its size is different. The phone sends the original again.
- The list of copied files is converted when this version starts for the first time.
- The license is now MIT instead of GPL-3.0.

### Fixed

- When the drive with the backups was not connected, all files on it were noted as deleted, and copied a second time later. Files that were noted like this before are recognised again.
- On Linux, a backup could go to the system drive when the backup drive was not mounted.

### Permissions

- The Android app can ask to read audio files, only when you turn on audio.
- It can ask for the location, only when you turn on trusted Wi-Fi. Android requires this to read the name of the network.

## 1.4.0 - 2026-12-23

### Added

- Six colour themes: Evergreen, Ocean, Violet, Rose, Ember and Graphite. They work in the console, the web version and the Android app.
- Choose light, dark or the system setting. Each device keeps its own choice.

### Fixed

- The installed app did not start, because the packages left out a library it needs. This affects every PC package of 1.3.0.

## 1.3.0 - 2026-12-23

### Added

- Installer for Windows, and a `.deb` package and archive for Linux. They bring their own Node.js.
- **Free up space** in the Android app deletes originals from this and earlier backups, after the PC confirms that it still has each file.
- **Quit LocalSync** in the console settings, because the installed version has no console window.
- Crashes of the receiver are written to `error.log` in the settings folder.
- GPL-3.0 license.

### Changed

- The Android app sends up to three files at once, which reduces the waiting between small files.
- With **Offer to delete originals** on, Android's question opens by itself after a backup. Before, it was a button that was easy to miss.
- Deleting asks once per 1,000 files and covers all of them. Before, it stopped at 2,000 files.

### Fixed

- The code on the PC opens the download page even when the browser switches to HTTPS by itself.

## 1.2 - 2026-12-23 (not published)

### Added

- Transfers over a USB cable, using Android's USB tethering. The app prefers the cable when one is connected.

### Changed

- The firewall check covers every network the PC is connected to, not only the first.

### Fixed

- The receiver tries again when it cannot use a new network address straight away.

## 1.1 - 2026-12-23 (not published)

### Added

- Choose folders for photos and videos separately. This replaces the single setting for screenshots and WhatsApp.
- Restore contacts from a backup on the PC, also to a new phone. Each restore needs approval on the PC.
- **Accept syncs automatically** for a phone you trust. Off by default.
- **Weekly reminder** when new files are waiting. Off by default.
- The console shows when Windows Firewall blocks phones, and can add the right rule. The earlier button did not work on public networks.

### Permissions

- The Android app can now ask to change contacts, which is only used to restore them.
- It can start after a reboot, which is only used to keep the weekly reminder.

## 1.0 - 2026-12-23 (not published)

### Added

- PC receiver with a console in the browser, for Windows and Linux.
- Android app and web version for backing up photos, videos and contacts.
- Pairing with a six-digit code, encrypted connections and approval on the PC for every sync.
- Checksums for every file, and copies that continue after an interruption.
