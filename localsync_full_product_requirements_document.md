# Product Requirements Document (PRD): LocalSync

**Version:** 1.0  
**Date:** December 23, 2026  
**Platforms:** Android (Client) & Windows 11 / Linux (Desktop Receiver)  
**Product Category:** Local-First Peer-to-Peer Backup & Sync Utility  

---

## 1. Executive Summary & Vision
**LocalSync** is a zero-cloud, local-area-network (LAN) backup application enabling Android users to back up **Photos**, **Videos**, and **Contacts** directly to a personal **Windows** or **Linux** computer. 

It solves two core problems:
1. **Privacy & Independence:** No third-party servers, subscriptions, or internet bandwidth required. Data stays strictly on the user's home Wi-Fi/Ethernet network.
2. **Intentional Control:** Unlike silent background sync tools, every sync session enforces a **two-way handshake**—initiated and authorized on the Android phone, then explicitly accepted on the desktop receiver—while tracking incremental state so only *new or modified* items are transferred.

---

## 2. Core User Flows & UI/UX Specification

### 2.1 Dual-App Interaction Model
* **Android App (Initiator / Sender):** Built for quick one-handed operation. Primary dashboard surfaces connection status, pending delta counts per category, and a prominent sync action.
* **Desktop App (Receiver / Host):** Designed to sit unobtrusively in the Windows System Tray or Linux AppIndicator/System Tray, opening a clean management window during pairing, approval, or history inspection.

### 2.2 Detailed Screen Inventory

#### A. Android App (Material You / Dark-Adaptive)
1. **Home / Sync Dashboard**
   * *Connection Card:* Shows active paired PC name, local IP, OS badge (Windows/Linux), and latency indicator.
   * *Category Selectors:* Toggleable cards for **Photos**, **Videos**, and **Contacts**, each displaying:
     * Total items on device
     * New/unsynced delta count (e.g., `14 new · 86 MB`)
     * Last synced timestamp
   * *Primary CTA:* `Request Sync on PC` (disabled when offline or zero deltas selected).
2. **Discovery & Pairing Screen**
   * Animated LAN radar scan using mDNS/NSD.
   * Manual IP/Port fallback entry (`192.168.x.x:48200`) and QR code scanner option.
   * **6-Digit PIN Verification Modal:** Displays the cryptographically derived pairing code to compare side-by-side with the PC screen.
3. **Sync Authorization & Progress Sheet**
   * Shows state machine clearly: `Waiting for PC Approval` → `Transferring (XX%)` → `Verifying Checksums` → `Complete`.
   * Displays current filename, live throughput (`MB/s`), estimated time remaining, and a `Cancel` button.
4. **Sync History & Settings**
   * Chronological list of past sessions (Accepted, Declined, Interrupted, Completed).
   * Toggles for: *Include Screenshots/WhatsApp folders*, *Sync only while charging*, *Delete originals prompt (disabled by default for safety)*, *Trusted Wi-Fi SSID lock*.

#### B. Windows / Linux Desktop Receiver
1. **System Tray & Pop-Up Approval Toast**
   * High-priority native notification + floating modal when an Android device requests a sync.
   * Shows: Device Name, Requested Categories, Total Item Count, Total Size (`MB`/`GB`), and **Available Disk Space Check**.
   * Actions: `Accept Sync`, `Decline`, or `View Item Breakdown`.
2. **Main Dashboard**
   * **Paired Devices List:** Manage authorized phones, view last sync date, or `Revoke Trust` instantly.
   * **Storage Configuration:** Browse and set target backup root directory.
     * Windows default: `C:\Users\<User>\LocalSync\<DeviceName>\`
     * Linux default: `~/LocalSync/<DeviceName>/`
   * **Folder Organization Template:** Flat, `YYYY/MM/`, or `Album/YYYY-MM/`.
3. **Activity Log & Integrity Inspector**
   * Searchable table of every file transferred, its SHA-256 status, timestamp, and quick link to open the containing folder.

---

## 3. System Architecture & Tech Stack

### 3.1 Recommended Production Stack
| Layer | Technology | Rationale |
| :--- | :--- | :--- |
| **Android App** | Kotlin + Jetpack Compose + Coroutines | Native `MediaStore` and `ContactsContract` access, smooth background WorkManager handling. |
| **Desktop App** | Rust (Core Engine) + Tauri (UI) *or* Go + Wails | Single lightweight binary (~15–30 MB), native cross-platform compilation for both Windows and Linux (`.exe` / `.AppImage` / `.deb`), minimal idle RAM. |
| **Discovery** | mDNS / DNS-SD (`_localsync._tcp.local`) | Zero-configuration local discovery on home routers without external DNS. |
| **Transport** | HTTP/2 over mutual TLS (mTLS) | High throughput over Wi-Fi 5/6, multiplexing, built-in stream cancellation, and strong encryption. |
| **Local State DB** | SQLite (WAL mode) on both ends | Fast indexed lookups for tens of thousands of file hashes and delta comparisons. |

### 3.2 High-Level Protocol Flow
```text
[Android Phone]                                 [Windows / Linux PC]
       |                                                 |
       |---- 1. mDNS Browse (_localsync._tcp.local) ---->|
       |<--- 2. Service Advert (Host, Port, PubKeyFP) ---|
       |                                                 |
       |==== 3. First-Time Pairing (SPAKE2 / 6-Digit) ===|
       |    (Exchange Ed25519 certs & store trust)       |
       |                                                 |
       |---- 4. POST /v1/sync/request ------------------>|
       |        (Manifest summary: counts, size, cats)   |
       |                                                 |  [User clicks Accept]
       |<--- 5. 200 OK { session_id, accept_token } -----|
       |                                                 |
       |---- 6. POST /v1/sync/manifest (item list) ----->|
       |<--- 7. 200 OK { missing_hashes[], resume[] } ---|
       |                                                 |
       |---- 8. PUT /v1/sync/blob/{sha256} (chunked) --->|
       |        (Streamed with X-Chunk-Offset)           |
       |<--- 9. 200 OK { verified: true } ---------------|
       |                                                 |
       |---- 10. POST /v1/sync/complete ---------------->|
       |<--- 11. 200 OK { receipt_signature } -----------|
```

---

## 4. Core Logic & Data Tracking

### 4.1 Incremental Delta Engine
LocalSync avoids re-uploading previously backed-up data even if a file is renamed on the phone or moved into a subfolder.
1. **Fingerprinting:**
   * **Photos/Videos:** Each asset is uniquely identified by its **SHA-256 content hash** (for speed on large videos, a fast partial hash of `file_size + first 64KB + middle 64KB + last 64KB` is computed first for manifest comparison, followed by full streaming SHA-256 verification on arrival).
   * **Contacts:** Exported as a normalized **vCard 4.0 (`.vcf`)** snapshot with a deterministic sort order. A SHA-256 hash of each contact record detects additions, phone number edits, or deletions without duplicating unchanged contacts.
2. **State Tracking Schema (SQLite):**
   ```sql
   CREATE TABLE sync_ledger (
       id              INTEGER PRIMARY KEY AUTOINCREMENT,
       device_id       TEXT NOT NULL,
       category        TEXT CHECK(category IN ('photo', 'video', 'contact')),
       content_hash    TEXT NOT NULL,
       original_path   TEXT NOT NULL,
       pc_relative_path TEXT,
       file_size       INTEGER NOT NULL,
       captured_at     INTEGER,
       synced_at       INTEGER NOT NULL,
       status          TEXT CHECK(status IN ('verified', 'failed', 'deleted_on_pc')),
       UNIQUE(device_id, content_hash)
   );
   ```
3. **Commit Rule:** The Android app **never** marks a file as `synced` until the desktop returns a signed `verified: true` receipt confirming the file has been written to disk, `fsync()`-flushed, and its SHA-256 matches.

### 4.2 Resumable Chunked Transfers
* Large videos (e.g., 4K 60fps recordings) are transferred in **4 MB chunks**.
* If Wi-Fi drops mid-transfer, the desktop retains the `.part` file and reports the last committed byte offset on reconnection so the phone resumes seamlessly from where it stopped.

### 4.3 Contact Versioning Strategy
* Contacts are saved on the PC both as individual `.vcf` files and a timestamped master backup (`contacts_2026-12-23.vcf`) so the user can easily import them into Thunderbird, Google Contacts, or another phone later, or roll back accidental deletions.

---

## 5. Security & Safety Features

1. **Zero-Cloud & LAN-Only Binding:** The desktop server binds strictly to private RFC1918 LAN interfaces (`192.168.x.x`, `10.x.x.x`, `172.16-31.x.x`) and drops packets originating from outside the local subnet.
2. **Mutual TLS (mTLS) with Certificate Pinning:** During first-time pairing, both devices generate self-signed Ed25519 certificates and pin each other's public key fingerprint. Standard browser/man-in-the-middle interception is blocked.
3. **Mandatory Two-Way Authorization:**
   * A paired phone *cannot* push files silently; the Android user must tap `Request Sync`.
   * The desktop *never* writes to disk until the PC user explicitly clicks `Accept Sync`.
   * A short-lived, single-use `accept_token` (expires in 120 seconds) binds the approval to that exact manifest size and category list.
4. **Atomic Writes & Corruption Protection:**
   * Incoming files are written to `.localsync_tmp/<hash>.part`, verified via SHA-256, and atomically renamed into their final destination folder. A sudden power outage or cable unplug will never leave a half-written corrupted photo or video.
5. **Path Traversal Protection:** The desktop strictly sanitizes incoming filenames, stripping `..`, null bytes, and OS-reserved characters (`< > : " / \ | ? *` on Windows), guaranteeing files can only land inside the configured backup root directory.
6. **Non-Destructive Guarantee:** By default, LocalSync is strictly **append-only backup**. Deleting a photo or contact on the phone will **never** delete the backed-up copy on the PC.
7. **Free-Space Pre-Flight Check:** Before displaying `Accept Sync`, the desktop verifies `free_disk_space >= total_sync_size + 2 GB safety buffer`. If insufficient, the `Accept` button is locked with a warning.

---

## 6. Quality of Life (QoL) Features

* **Platform-Aware Firewall Helper:** On first launch on Windows, prompts to add a clean Windows Defender Firewall private-network rule; on Linux, provides copy-paste `ufw`/`firewalld` commands for port `48200`.
* **Auto-Organization & Deduplication:** Automatically sorts photos and videos into `YYYY/MM/` directories using EXIF `DateTimeOriginal` (falling back to file modified time). Duplicate files are detected by hash and skipped automatically with a `"Skipped (already on PC)"` log entry.
* **EXIF & Metadata Preservation:** Keeps original creation timestamps, GPS tags (optional privacy strip toggle), and camera metadata intact.
* **Bandwidth Throttler:** Optional cap on the desktop/phone (e.g., `20 MB/s`) so large video backups don't lag online games or video calls on the same Wi-Fi router.
* **Sleep / Wake-Lock Guard:** Acquires a partial wake lock on Android and prevents OS sleep on Windows/Linux strictly while a transfer is active, releasing it immediately when done.
* **QR Fallback & Manual IP:** Works seamlessly even on routers where AP/client isolation or multicast filtering blocks mDNS discovery.
* **Dry-Run Preview:** Before tapping `Accept Sync` on the PC, the user can expand the request banner to inspect thumbnails/filenames of the exact batch waiting to come over.
* **Exportable Sync Receipts:** One-click CSV/JSON export of sync history for auditing which backups exist on the machine.

---

## 7. Non-Functional Requirements & Milestones

| Metric | Target |
| :--- | :--- |
| **LAN Discovery Time** | Under 3 seconds on standard Wi-Fi 5/6 |
| **Transfer Throughput** | At least 35–80 MB/s on 5 GHz Wi-Fi (network bound) |
| **Idle Memory Usage (PC)** | Under 40 MB RAM in system tray |
| **Supported OS Versions** | Android 10+ (API 29+), Windows 11, Ubuntu/Debian/Fedora/Arch Linux |

### Suggested Build Roadmap
1. **Phase 1 (MVP):** mDNS discovery, 6-digit pairing, mTLS handshake, manual `Request` → `Accept` flow, Photos & Videos incremental backup, SQLite ledger.
2. **Phase 2 (Contacts & Hardening):** vCard 4.0 contact diffing/versioning, 4 MB resumable chunking, atomic `.part` writes, free-space pre-flight guard.
3. **Phase 3 (QoL & Polish):** System tray UX, `YYYY/MM/` EXIF auto-sorting, bandwidth limiter, QR pairing fallback, history export.