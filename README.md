# LocalSync

Back up photos, videos, audio, documents and contacts from an Android phone to your own Windows or Linux PC, over your home network or a USB cable. No cloud, no account.

- **You decide.** The phone asks, and nothing is copied until you accept on the PC. You can turn on automatic approval for a phone you trust.
- **Only new files.** Files that are already on the PC are skipped. Interrupted copies continue where they stopped.
- **Checked copies.** Every file is compared with its SHA-256 checksum before it counts as backed up.
- **Your folders.** Pick folders for each kind of file separately.
- **And back again.** Restore contacts, photos, videos and other files to the same phone or a new one.
- **Looks after your backup.** LocalSync can keep a second copy on another drive, and checks all files for damage every month.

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

**Audio and documents.** Both are off until you turn them on in the app. Audio starts with voice recordings only. For documents, you pick the folders yourself. Android does not allow picking the whole Download folder.

**Automatic backup.** Turn on **Back up automatically** in the app, and **Accept syncs automatically** for this phone on the PC. The phone then backs up about once a day while it charges on Wi-Fi and the PC is reachable.

**Trusted Wi-Fi.** Turn on **Only on trusted Wi-Fi** in the app to limit backups to networks you choose. A USB cable always works. Android only tells apps the name of a network when they have the location permission, and automatic backups need it "all the time". The name stays on the phone.

**Gallery.** Browse everything that is backed up in the console, by phone, type, album or month. Documents open from their folder or as a download, never inside the console.

**Restore contacts.** Pair the new phone with the same PC and open **Settings > Restore contacts** in the app. Then pick a backup on the PC, and leave out contacts you do not want. Matching contacts are not added twice.

**Restore photos and files.** Open **Settings > Restore photos and files** in the app. Then choose on the PC which phone, which kinds of files and which dates to send. Files that are already on the phone are skipped, and restored files are not backed up a second time. If you reinstall the app, choose your document folders again before another restore, or documents can arrive twice.

**Second copy.** Choose a folder on another drive under **Settings > Second copy** in the console. LocalSync copies every backed up file there too. It never deletes or replaces anything in that folder.

**Check all files.** LocalSync reads all backed up files again every month and compares them with their checksums. You can change how often, or start a check yourself, in the console settings. Phones offer damaged files again if they still have them.

**External drives.** When the drive with your backups is not connected, LocalSync waits for it and says so. It recognises the drive by a small file named `.localsync-folder`, so please keep that file.

**Themes.** Pick one of six colour themes, and light or dark, under **Settings** on the PC and on the phone. Each device keeps its own choice.

**USB cable.** Connect the phone, open **Settings > Use a USB cable** in the app and turn on USB tethering. Go back to LocalSync after about 15 seconds. Keep Wi-Fi on, because the PC can also use the phone's internet connection.

**Free up space.** The app can delete originals of photos, videos and audio. The PC first reads each of its copies again, which can take a while, and only files with an undamaged copy are deleted. Android always asks first. Deleting is permanent on the phone, so keep a second copy of anything important.

**Quit.** Choose **Settings > Quit LocalSync** in the console. On Windows you can also use the LocalSync icon in the notification area.

Backups go to `LocalSync` in your home folder unless you change it. Settings, keys and the list of copied files are in `%LOCALAPPDATA%\LocalSync` or `~/.local/share/localsync`. Uninstalling keeps both. If you added the Windows Firewall rule, remove "LocalSync" from the inbound rules yourself.

## Get faster speeds

The slowest part of the connection sets the speed: the phone, the router or the PC.

| Connection | Typical link speed | Expect about |
| --- | --- | --- |
| Wi-Fi 4 (802.11n), 2.4 GHz | 72-144 Mbps | 5-12 MB/s |
| Wi-Fi 5 (802.11ac), 5 GHz, one antenna | 433 Mbps | 25-35 MB/s |
| Wi-Fi 5 (802.11ac), 5 GHz, two antennas | 867 Mbps | 50-70 MB/s |
| Wi-Fi 6 (802.11ax), 5 GHz | 1200 Mbps | 70-100 MB/s |
| Wi-Fi 6 or 6E, 160 MHz channel | 2400 Mbps | 130-200 MB/s |
| Wi-Fi 7 (802.11be), 6 GHz, 320 MHz channel | 5760 Mbps | 200 MB/s or more |
| USB-C cable, USB 2.0 phone | 480 Mbps | **32-40 MB/s (tested)** |
| USB-C cable, USB 3 phone | 5000 Mbps | 100 MB/s or more |

Only the USB 2.0 speed was measured with LocalSync, using large videos on a TECNO POVA 5 Pro 5G. The others are estimates for a strong signal in the same room. At high speeds, the storage or processor of the phone or PC can be the limit instead.

- **Use 5 GHz or 6 GHz** on both the phone and the PC. Many routers give it a separate network name.
- **Connect the PC to the router with a network cable.** When both devices use the same Wi-Fi band, every file goes through the air twice, which can halve the speed. A gigabit cable allows up to about 110 MB/s.
- **Stay close to the router.** 5 GHz and 6 GHz lose speed quickly through walls.
- **Use a USB cable when the Wi-Fi is slow.** USB-C is only the shape of the plug: many phones with it still use USB 2.0. For USB 3, the phone, the cable and the port on the PC must all support it.
- **Many small files take longer** than a few large ones of the same total size.

## Security

- The receiver only listens on private network addresses and only answers devices on the same network.
- Connections use TLS. The phone and the PC each have a signing key, and the pairing code confirms both.
- The Android app only accepts the certificate of the PC it was paired with.
- The first web page and the app download travel over plain HTTP. Pair at home, not on public Wi-Fi.
- Backups are stored as normal files and are not encrypted on the PC.

## Limits of the web version

Browsers cannot read the whole gallery or all contacts, so you add folders or files yourself. They also cannot copy in the background, search the network for the PC, delete originals or restore anything. The Android app does all of these.

## Develop

```sh
npm install
npm run build
npm start
npm test           # receiver, restores, storage and contact format
npm run test:ui    # full web flow in Edge (Windows) or Chrome
```

| Path | Contents |
| --- | --- |
| `server/` | Receiver: certificates, pairing, transfers, restores, integrity checks, second copy, console API |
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

Copyright (c) 2026 Semiki93. LocalSync is available under the [MIT License](LICENSE).
