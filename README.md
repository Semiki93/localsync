# LocalSync

Back up photos, videos and contacts from an Android phone to your own Windows or Linux PC, over your home network or a USB cable. No cloud, no account.

- **You decide.** The phone asks, and nothing is copied until you accept on the PC. You can turn on automatic approval for a phone you trust.
- **Only new files.** Files that are already on the PC are skipped. Interrupted copies continue where they stopped.
- **Checked copies.** Every file is compared with its SHA-256 checksum before it counts as backed up.
- **Your folders.** Pick folders for photos and videos separately.
- **Contacts too.** They are saved as standard vCard files, and can be restored to a new phone.

LocalSync has two parts: a small receiver on the PC, which you control in the browser at `http://localhost:48201`, and an app on the phone. There is also a web version for phones where you do not want to install the app.

## Install

Download a package from the [latest release](https://github.com/Semiki93/localsync/releases/latest). It brings its own Node.js and the Android app. You can also [build the packages](#build-the-packages) yourself.

| File | For |
| --- | --- |
| `LocalSync-Setup-<version>.exe` | Windows 10 and 11, 64-bit. Needs no administrator rights. |
| `localsync_<version>_amd64.deb` | Debian, Ubuntu and Mint: `sudo apt install ./localsync_<version>_amd64.deb` |
| `localsync-<version>-linux-x64.tar.gz` | Other 64-bit Linux systems: unpack it and run `./install.sh`. Needs `libatomic`. |

The Windows installer is not signed, so SmartScreen may warn about it.

To run from source instead, install Node.js 24 or newer, then double-click `start.cmd` on Windows or run `sh start.sh` on Linux.

## Connect a phone

1. Join the same Wi-Fi on the phone and the PC.
2. Scan the code in the console and tap **Download Android app**. It needs Android 10 or newer.
3. Open the app and choose your PC.
4. Compare the six-digit code on both screens and choose **Codes match** on the PC.
5. Choose **Request sync on PC** in the app and accept it on the PC.

On Windows, the console tells you when the firewall blocks phones. Choose **Allow phones** to fix it. The rule covers private networks, and public ones only if this PC is on one at that moment.

## Use

**Folders.** Choose **Choose folders** in the app. Screenshots and WhatsApp folders are off until you turn them on.

**Restore contacts.** Pair the new phone with the same PC and open **Settings > Restore contacts** in the app. Then pick a backup on the PC. Matching contacts are not added twice.

**Themes.** Pick one of six colour themes, and light or dark, under **Settings** on the PC and on the phone. Each device keeps its own choice.

**USB cable.** Connect the phone, open **Settings > Use a USB cable** in the app and turn on USB tethering. Go back to LocalSync after about 15 seconds. Keep Wi-Fi on, because the PC can also use the phone's internet connection.

**Free up space.** The app can delete originals after the PC confirms that it has them. Android always asks first. Deleting is permanent on the phone, so keep a second copy of anything important.

**Quit.** Choose **Settings > Quit LocalSync** in the console.

Backups go to `LocalSync` in your home folder unless you change it. Settings, keys and the list of copied files are in `%LOCALAPPDATA%\LocalSync` or `~/.local/share/localsync`. Uninstalling keeps both. If you added the Windows Firewall rule, remove "LocalSync" from the inbound rules yourself.

## Security

- The receiver only listens on private network addresses and only answers devices on the same network.
- Connections use TLS. The phone and the PC each have a signing key, and the pairing code confirms both.
- The Android app only accepts the certificate of the PC it was paired with.
- The first web page and the app download travel over plain HTTP. Pair at home, not on public Wi-Fi.
- Backups are stored as normal files and are not encrypted on the PC.

## Limits of the web version

Browsers cannot read the whole gallery or all contacts, so you add folders or files yourself. They also cannot copy in the background, search the network for the PC, delete originals or restore contacts. The Android app does all of these.

## Develop

```sh
npm install
npm run build
npm start
npm test           # receiver and contact format
npm run test:ui    # full web flow in Edge (Windows) or Chrome
```

| Path | Contents |
| --- | --- |
| `server/` | Receiver: certificates, pairing, transfers, console API |
| `android/` | Android app in plain Kotlin, without other libraries |
| `src/console/` | PC console |
| `src/phone/` | Web version for phones |
| `shared/protocol.ts` | Types and message formats used by both sides |
| `installer/` | Windows and Linux packages |

Set `LOCALSYNC_DATA` to keep settings and keys in another folder. Add `--background` to start without opening the console.

### Build the Android app

You need a JDK 17 and the Android SDK.

```sh
cd android
./gradlew assembleRelease
```

The receiver offers the finished APK on its download page. To sign it with your own key, put `localsync.keystore` in `android/`, next to a `keystore.properties` file with `file`, `alias` and `password`. Without them the build uses the debug key. Git ignores both files. Keep a backup, because an installed app can only be updated with the same key.

### Build the packages

Build the Android app first, then run `npm run package`. The files appear in `release/`. The Windows installer can only be built on Windows.

## Changes

See the [changelog](CHANGELOG.md) for what changed in each version.

## License

Copyright (C) 2026 Semiki93. LocalSync is licensed under the [GNU General Public License, version 3](LICENSE).
