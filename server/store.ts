import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  emptyTotals,
  type Category,
  type LedgerRow,
  type SessionRow,
  type Settings,
  type SyncStatus,
} from '../shared/protocol.ts'

export interface DeviceRow {
  id: string
  name: string
  folder: string
  public_key: string
  paired_at: number
  auto_accept: number
}

interface StoredFile {
  id: number
  content_hash: string
  stored_hash: string
  root: string
  pc_relative_path: string
  file_size: number
  synced_at: number
}

const LEDGER_FIELDS = `l.id, COALESCE(d.name, l.device_name) AS deviceName, l.category, l.content_hash AS sha256,
  l.original_path AS originalPath, l.pc_relative_path AS relativePath, l.file_size AS size,
  l.captured_at AS capturedAt, l.synced_at AS syncedAt, l.status`

export class Store {
  private db: DatabaseSync

  constructor(dir: string) {
    this.db = new DatabaseSync(join(dir, 'localsync.db'))
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, folder TEXT NOT NULL,
        public_key TEXT NOT NULL, paired_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
        auto_accept INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS sync_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        category TEXT CHECK(category IN ('photo', 'video', 'contact')),
        fingerprint TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        stored_hash TEXT NOT NULL,
        original_path TEXT NOT NULL,
        root TEXT NOT NULL,
        pc_relative_path TEXT,
        file_size INTEGER NOT NULL,
        captured_at INTEGER,
        synced_at INTEGER NOT NULL,
        status TEXT CHECK(status IN ('verified', 'failed', 'deleted_on_pc')),
        UNIQUE(device_id, content_hash)
      );
      CREATE INDEX IF NOT EXISTS ledger_fingerprint ON sync_ledger(device_id, fingerprint);
      CREATE INDEX IF NOT EXISTS ledger_time ON sync_ledger(synced_at DESC);
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, device_id TEXT NOT NULL, device_name TEXT NOT NULL, status TEXT NOT NULL,
        started_at INTEGER NOT NULL, ended_at INTEGER,
        files INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0,
        skipped INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0
      );
    `)
    const columns = this.db.prepare('PRAGMA table_info(devices)').all() as { name: string }[]
    if (!columns.some((c) => c.name === 'auto_accept')) {
      this.db.exec('ALTER TABLE devices ADD COLUMN auto_accept INTEGER NOT NULL DEFAULT 0')
    }
    this.db
      .prepare(`UPDATE sessions SET status = 'interrupted', ended_at = ? WHERE status IN ('waiting', 'accepted', 'transferring')`)
      .run(Date.now())
  }

  close() {
    this.db.close()
  }

  settings(defaults: Settings): Settings {
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[]
    return { ...defaults, ...Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)])) }
  }

  saveSettings(settings: Settings) {
    const put = this.db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    for (const [key, value] of Object.entries(settings)) put.run(key, JSON.stringify(value))
  }

  device(id: string) {
    return this.db.prepare('SELECT * FROM devices WHERE id = ? AND revoked = 0').get(id) as unknown as DeviceRow | undefined
  }

  /** Revoked devices keep their folder, so a new phone never writes into an old phone's backup. */
  folderOwner(folder: string) {
    const row = this.db.prepare('SELECT id FROM devices WHERE lower(folder) = lower(?)').get(folder) as { id: string } | undefined
    return row?.id
  }

  knownFolder(id: string) {
    const row = this.db.prepare('SELECT folder FROM devices WHERE id = ?').get(id) as { folder: string } | undefined
    return row?.folder
  }

  addDevice(d: Omit<DeviceRow, 'auto_accept'>) {
    this.db
      .prepare(
        `INSERT INTO devices (id, name, folder, public_key, paired_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, paired_at = excluded.paired_at, revoked = 0, auto_accept = 0`,
      )
      .run(d.id, d.name, d.folder, d.public_key, d.paired_at)
  }

  revokeDevice(id: string) {
    this.db.prepare('UPDATE devices SET revoked = 1 WHERE id = ?').run(id)
  }

  setAutoAccept(id: string, on: boolean) {
    this.db.prepare('UPDATE devices SET auto_accept = ? WHERE id = ? AND revoked = 0').run(on ? 1 : 0, id)
  }

  /** Includes phones that are no longer paired, because an old phone is what people restore from. */
  contactFolders() {
    return this.db
      .prepare(
        `SELECT DISTINCT d.name, d.folder, l.root FROM sync_ledger l JOIN devices d ON d.id = l.device_id
         WHERE l.category = 'contact' AND l.status != 'failed'`,
      )
      .all() as unknown as { name: string; folder: string; root: string }[]
  }

  devices() {
    return this.db
      .prepare(
        `SELECT d.id, d.name, d.folder, d.paired_at AS pairedAt, d.auto_accept AS autoAccept, MAX(l.synced_at) AS lastSyncAt,
           COUNT(l.id) AS files, COALESCE(SUM(l.file_size), 0) AS bytes
         FROM devices d LEFT JOIN sync_ledger l ON l.device_id = d.id AND l.status = 'verified'
         WHERE d.revoked = 0 GROUP BY d.id ORDER BY d.paired_at DESC`,
      )
      .all() as unknown as { id: string; name: string; folder: string; pairedAt: number; autoAccept: number; lastSyncAt: number | null; files: number; bytes: number }[]
  }

  /** Verified copy for this fingerprint that still exists on disk. Notes files removed from the PC. */
  findVerified(deviceId: string, fingerprint: string): StoredFile | undefined {
    const row = this.db
      .prepare(
        `SELECT id, content_hash, stored_hash, root, pc_relative_path, file_size, synced_at
         FROM sync_ledger WHERE device_id = ? AND fingerprint = ? AND status = 'verified'`,
      )
      .get(deviceId, fingerprint) as unknown as StoredFile | undefined
    if (row && !existsSync(join(row.root, row.pc_relative_path))) {
      this.setFileStatus(row.id, 'deleted_on_pc')
      return undefined
    }
    return row
  }

  setFileStatus(id: number, status: LedgerRow['status']) {
    this.db.prepare('UPDATE sync_ledger SET status = ? WHERE id = ?').run(status, id)
  }

  record(f: {
    device: DeviceRow
    category: Category
    fingerprint: string
    contentHash: string
    storedHash: string
    originalPath: string
    root: string
    relativePath: string | null
    size: number
    capturedAt: number
    syncedAt: number
    status: 'verified' | 'failed'
  }) {
    this.db
      .prepare(
        `INSERT INTO sync_ledger (device_id, device_name, category, fingerprint, content_hash, stored_hash, original_path,
           root, pc_relative_path, file_size, captured_at, synced_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(device_id, content_hash) DO UPDATE SET
           fingerprint = excluded.fingerprint, stored_hash = excluded.stored_hash, original_path = excluded.original_path,
           root = excluded.root, pc_relative_path = excluded.pc_relative_path, synced_at = excluded.synced_at, status = excluded.status
         WHERE sync_ledger.status != 'verified' OR excluded.status = 'verified'`,
      )
      .run(
        f.device.id, f.device.name, f.category, f.fingerprint, f.contentHash, f.storedHash, f.originalPath,
        f.root, f.relativePath, f.size, f.capturedAt, f.syncedAt, f.status,
      )
  }

  files(query: string, category: string, status: string, limit: number, offset: number) {
    const like = `%${query.replace(/[\\%_]/g, '\\$&')}%`
    const where = `WHERE (l.original_path LIKE ? ESCAPE '\\' OR l.pc_relative_path LIKE ? ESCAPE '\\' OR l.content_hash LIKE ? ESCAPE '\\')
      AND (? = '' OR l.category = ?) AND (? = '' OR l.status = ?)`
    const args = [like, like, like, category, category, status, status]
    const from = 'FROM sync_ledger l LEFT JOIN devices d ON d.id = l.device_id'
    const total = this.db.prepare(`SELECT COUNT(*) AS n ${from} ${where}`).get(...args) as { n: number }
    const rows = this.db
      .prepare(`SELECT ${LEDGER_FIELDS} ${from} ${where} ORDER BY l.synced_at DESC, l.id DESC LIMIT ? OFFSET ?`)
      .all(...args, limit, offset) as unknown as LedgerRow[]
    return { total: total.n, rows }
  }

  file(id: number) {
    return this.db.prepare('SELECT * FROM sync_ledger WHERE id = ?').get(id) as unknown as (StoredFile & { status: string }) | undefined
  }

  library() {
    const totals = emptyTotals()
    const rows = this.db
      .prepare(`SELECT category, COUNT(*) AS count, SUM(file_size) AS bytes FROM sync_ledger WHERE status = 'verified' GROUP BY category`)
      .all() as unknown as { category: Category; count: number; bytes: number }[]
    for (const r of rows) totals[r.category] = { count: r.count, bytes: r.bytes }
    return totals
  }

  startSession(id: string, device: DeviceRow) {
    this.db
      .prepare(`INSERT INTO sessions (id, device_id, device_name, status, started_at) VALUES (?, ?, ?, 'waiting', ?)`)
      .run(id, device.id, device.name, Date.now())
  }

  endSession(id: string, status: SyncStatus, s: { files: number; bytes: number; skipped: number; failed: number }) {
    this.db
      .prepare('UPDATE sessions SET status = ?, ended_at = ?, files = ?, bytes = ?, skipped = ?, failed = ? WHERE id = ?')
      .run(status, Date.now(), s.files, s.bytes, s.skipped, s.failed, id)
  }

  sessions(limit: number) {
    return this.db
      .prepare(
        `SELECT id, device_name AS deviceName, status, started_at AS startedAt, ended_at AS endedAt, files, bytes, skipped, failed
         FROM sessions WHERE ended_at IS NOT NULL ORDER BY started_at DESC LIMIT ?`,
      )
      .all(limit) as unknown as SessionRow[]
  }
}
