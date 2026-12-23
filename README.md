# LocalSync

Back up photos, videos and contacts from an Android phone to your own Windows or Linux PC over your home network. No cloud, no account.

LocalSync is one progressive web app with two faces, plus a small receiver that runs on the PC:

- **On the PC** it opens as a console at `http://localhost:48201`. You approve phones and syncs there.
- **On the phone** it opens from the PC's own address. You choose what to copy and request a sync there.

## Start

Windows: double-click `start.cmd`. Linux: run `sh start.sh`. Both need Node.js 24 or newer (`start.cmd` also accepts a copy in `.tools\node`).

1. Scan the code in the console with your phone and open it in Chrome.
2. Install the certificate as shown. This is optional, but Chrome needs it to install the app.
3. Compare the six-digit code on both screens and choose **Codes match** on the PC.
4. Add your `DCIM` folder on the phone, then choose **Request sync on PC** and accept it on the PC.

If the phone cannot connect, use **Settings > Add firewall rule** in the console. Reserve a fixed address for the PC in your router, because the phone app belongs to that address.

Add `--background` to start without opening the console. It opens by itself when a phone asks for something.

## Android app

`android/` holds a native app for Android 10 and newer. It talks to the same receiver as the web version. It uses plain Kotlin and the Android framework, without Compose, AndroidX or other libraries.

Build it with a JDK 17 and the Android SDK:

```sh
cd android
./gradlew assembleRelease
```

The receiver offers the finished APK on its setup page, so you can scan the code in the console and install it from there. You can also use `adb install android/app/build/outputs/apk/release/app-release.apk`.

Release builds are signed with `android/localsync.keystore` and `android/keystore.properties`. Git ignores both. Back them up: without them you cannot update an installed app, only reinstall it.

## Develop

```sh
npm install
npm run build
npm test           # receiver and contact format
npm run test:ui    # full flow in Edge (Windows) or Chrome, add "-- --dark" for dark mode
```

| Path | Contents |
| --- | --- |
| `server/` | Receiver: certificates, pairing, transfers, ledger, console API |
| `android/` | Native Android app |
| `src/phone/` | Phone web app |
| `src/console/` | PC console |
| `shared/protocol.ts` | Types and message formats used by both sides |

Settings, keys and the SQLite ledger are in `%LOCALAPPDATA%\LocalSync` or `~/.local/share/localsync`. Set `LOCALSYNC_DATA` to use another folder. Backups go to `LocalSync` in your home folder unless you change it.

## Where the web app differs from the PRD

The Android app covers the gallery, contacts, discovery, certificate pinning, copying in the background and deleting originals. The rows on HTTP/2, the Wi-Fi lock and the system tray apply to it too.

| PRD | Here | Reason |
| --- | --- | --- |
| Reads the whole media library | You add folders once, or pick files | Browsers have no access to MediaStore |
| Reads all contacts | Contact picker, or import a `.vcf` export | Browsers have no access to ContactsContract |
| mDNS discovery | QR code or typed address | Browsers cannot search the network |
| Mutual TLS with pinned certificates | TLS, plus a signing key on each side that is pinned when pairing | Web pages cannot use client certificates this way |
| HTTP/2 | HTTP/1.1 with one reused connection | Files are sent one at a time, so multiplexing adds nothing |
| Background sync | Keep the app open while copying | Browsers pause pages in the background |
| Trusted Wi-Fi lock | The phone checks the PC's pinned key instead | Browsers cannot read the Wi-Fi name |
| Delete originals prompt | Left out | Deleting from a web page is too risky without testing on real phones |
| System tray | Installable console with notifications | Needs a native shell |

The first connection trusts the page and certificate that the PC serves over your network. Pair at home, not on public Wi-Fi. You can compare the certificate fingerprint under **Settings** in the console.
