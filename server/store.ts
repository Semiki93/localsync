import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import {
  emptyTotals,
  type Category,
  type LedgerRow,
  type MediaRestoreView,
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

/** A row of the ledger that has a file on the PC. */
export type Copy = StoredFile & { status: LedgerRow['status'] }

/** Files for a media restore. Either a list of ledger ids, or everything of one phone that matches. */
export type MediaChoice = { files: number[] } | { files?: undefined; deviceId: string; categories: Category[]; from: number | null; to: number | null }

export interface MediaRow {
  id: number
  path: string
  size: number
  category: Exclude<Category, 'contact'>
  capturedAt: number
  sha256: string
  root: string
  relative: string
}

export interface GalleryQuery {
  device: string
  category: string
  album: string
  /** Capture time in milliseconds. The end is not included. */
  range: [number, number] | null
  text: string
  after: [capturedAt: number, id: number] | null
  limit: number
}

/** `mirror_root` and `checked_at` belong to the second copy and the integrity check. */
const LEDGER_TABLE = `(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT NOT NULL,
  device_name TEXT NOT NULL,
  category TEXT CHECK(category IN ('photo', 'video', 'audio', 'document', 'contact')),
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
  mirror_root TEXT,
  checked_at INTEGER,
  UNIQUE(device_id, content_hash)
)`

/**
 * A restored file is linked to the phone that received it, so more than one row can stand for the same copy.
 * This keeps one of them.
 */
const firstOfCopy = (more = '') => `NOT EXISTS (SELECT 1 FROM sync_ledger o
  WHERE o.pc_relative_path = l.pc_relative_path AND o.root = l.root AND o.id < l.id AND o.status = 'verified'${more})`

const LEDGER_FIELDS = `l.id, COALESCE(d.name, l.device_name) AS deviceName, l.category, l.content_hash AS sha256,
  l.original_path AS originalPath, l.pc_relative_path AS relativePath, l.file_size AS size,
  l.captured_at AS capturedAt, l.synced_at AS syncedAt, l.status`

export class Store {
  private db: DatabaseSync
  private totals = { value: emptyTotals(), changes: -1, until: 0 }

  constructor(dir: string) {
    this.db = new DatabaseSync(join(dir, 'localsync.db'))
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA cache_size = -65536;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, folder TEXT NOT NULL,
        public_key TEXT NOT NULL, paired_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
        auto_accept INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, device_id TEXT NOT NULL, device_name TEXT NOT NULL, status TEXT NOT NULL,
        started_at INTEGER NOT NULL, ended_at INTEGER,
        files INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0,
        skipped INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0
      );
    `)
    this.prepareLedger()
    const columns = this.db.prepare('PRAGMA table_info(devices)').all() as { name: string }[]
    if (!columns.some((c) => c.name === 'auto_accept')) {
      this.db.exec('ALTER TABLE devices ADD COLUMN auto_accept INTEGER NOT NULL DEFAULT 0')
    }
    this.db
      .prepare(`UPDATE sessions SET status = 'interrupted', ended_at = ? WHERE status IN ('waiting', 'accepted', 'transferring')`)
      .run(Date.now())
  }

  /** Up to 1.4 the ledger only allowed photos, videos and contacts. SQLite cannot change such a rule, so the table is copied. */
  private prepareLedger() {
    const found = this.db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sync_ledger'`).get() as { sql: string } | undefined
    if (found && !found.sql.includes("'document'")) {
      const kept = `id, device_id, device_name, category, fingerprint, content_hash, stored_hash, original_path, root, pc_relative_path,
        file_size, captured_at, synced_at, status`
      this.db.exec('BEGIN IMMEDIATE')
      try {
        this.db.exec(`
          DROP TABLE IF EXISTS sync_ledger_new;
          CREATE TABLE sync_ledger_new ${LEDGER_TABLE};
          INSERT INTO sync_ledger_new (${kept}) SELECT ${kept} FROM sync_ledger;
          DROP TABLE sync_ledger;
          ALTER TABLE sync_ledger_new RENAME TO sync_ledger;
          COMMIT`)
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sync_ledger ${LEDGER_TABLE};
      CREATE INDEX IF NOT EXISTS copies_in_folder ON sync_ledger(root, pc_relative_path);
      CREATE INDEX IF NOT EXISTS copies_mirrored ON sync_ledger(mirror_root, file_size) WHERE status = 'verified';
      CREATE TABLE IF NOT EXISTS folders (path TEXT PRIMARY KEY, marker TEXT, given_up INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS notes (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ledger_fingerprint ON sync_ledger(device_id, fingerprint);
      CREATE INDEX IF NOT EXISTS ledger_time ON sync_ledger(synced_at DESC);
      CREATE INDEX IF NOT EXISTS ledger_captured ON sync_ledger(captured_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS ledger_copy ON sync_ledger(pc_relative_path, root, id, status);
    `)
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

  /** Every copy with this fingerprint, the newest verified one first. Whether the files are still there is up to `Drives`. */
  copies(deviceId: string, fingerprint: string, contentHash?: string) {
    return this.db
      .prepare(
        `SELECT id, content_hash, stored_hash, root, pc_relative_path, file_size, synced_at, status FROM sync_ledger
         WHERE device_id = ? AND fingerprint = ? AND pc_relative_path IS NOT NULL AND (? IS NULL OR content_hash = ?)
         ORDER BY status = 'verified' DESC, synced_at DESC, id DESC`,
      )
      .all(deviceId, fingerprint, contentHash ?? null, contentHash ?? null) as unknown as Copy[]
  }

  /*
   * What a look at a file showed. Phones can share a file, so this is about the place and not about one row.
   * `before` is when the look started: a row that was written since then is about a newer file.
   */

  noteMissing(root: string, path: string, before: number) {
    this.db
      .prepare(`UPDATE sync_ledger SET status = 'deleted_on_pc' WHERE root = ? AND pc_relative_path = ? AND status != 'deleted_on_pc' AND synced_at <= ?`)
      .run(root, path, before)
  }

  /** The file has another size, so it is not what was backed up. */
  noteChanged(root: string, path: string, size: number, before: number) {
    this.db
      .prepare(
        `UPDATE sync_ledger SET status = 'failed'
         WHERE root = ? AND pc_relative_path = ? AND status = 'verified' AND file_size != ? AND synced_at <= ?`,
      )
      .run(root, path, size, before)
  }

  /** The whole file was read. A deleted copy whose name now belongs to another file stays deleted. */
  noteChecked(root: string, path: string, hash: string, before: number) {
    this.db
      .prepare(
        `UPDATE sync_ledger SET checked_at = ?, status = CASE
           WHEN stored_hash = ? THEN 'verified' WHEN status = 'deleted_on_pc' THEN status ELSE 'failed' END
         WHERE root = ? AND pc_relative_path = ? AND synced_at <= ?`,
      )
      .run(Date.now(), hash, root, path, before)
  }

  /** The next file for the full check, in the order of the folders. Includes damaged and deleted ones, which can be back. */
  nextToCheck(after: { root: string; path: string }, since: number) {
    return this.db
      .prepare(
        `SELECT root, pc_relative_path, MAX(file_size) AS size, MAX(status != 'deleted_on_pc') AS expected FROM sync_ledger
         WHERE (root, pc_relative_path) > (?, ?) AND pc_relative_path IS NOT NULL AND synced_at <= ? AND (checked_at IS NULL OR checked_at < ?)
         GROUP BY root, pc_relative_path ORDER BY root, pc_relative_path LIMIT 1`,
      )
      .get(after.root, after.path, since, since) as unknown as { root: string; pc_relative_path: string; size: number; expected: number } | undefined
  }

  /** Files that the full check still has to read. */
  leftToCheck(since: number) {
    return this.db
      .prepare(
        `SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM (
           SELECT MAX(file_size) AS size FROM sync_ledger
           WHERE pc_relative_path IS NOT NULL AND status != 'deleted_on_pc' AND synced_at <= ? AND (checked_at IS NULL OR checked_at < ?)
           GROUP BY root, pc_relative_path)`,
      )
      .get(since, since) as unknown as { files: number; bytes: number }
  }

  isIntact(root: string, path: string) {
    return !!this.db.prepare(`SELECT 1 FROM sync_ledger WHERE root = ? AND pc_relative_path = ? AND status = 'verified'`).get(root, path)
  }

  /** Every folder that has copies. */
  roots() {
    const rows = this.db.prepare('SELECT DISTINCT root FROM sync_ledger WHERE pc_relative_path IS NOT NULL').all()
    return rows.map((r) => String(r.root))
  }

  hasCopies(root: string) {
    return !!this.db.prepare('SELECT 1 FROM sync_ledger WHERE root = ? AND pc_relative_path IS NOT NULL').get(root)
  }

  /** Some files that should be in this folder, spread over old and new ones. */
  sampleCopies(root: string) {
    const some = (where: string, order: string) =>
      this.db.prepare(`SELECT pc_relative_path AS path FROM sync_ledger WHERE ${where} AND pc_relative_path IS NOT NULL ORDER BY ${order} LIMIT 20`).all(root)
    const rows = [
      ...some('root = ?', 'pc_relative_path'),
      ...some('root = ?', 'pc_relative_path DESC'),
      // The plus sign keeps SQLite on the index with that order.
      ...some('+root = ?', 'synced_at DESC'),
      ...some(`mirror_root = ? AND status = 'verified'`, 'file_size'),
    ]
    return [...new Set(rows.map((r) => String(r.path)))]
  }

  folderMarker(path: string) {
    const row = this.db.prepare('SELECT marker FROM folders WHERE path = ?').get(path) as { marker: string | null } | undefined
    return row?.marker ?? null
  }

  saveFolderMarker(path: string, marker: string) {
    this.db.prepare('INSERT INTO folders (path, marker) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET marker = excluded.marker').run(path, marker)
  }

  /** The user chose another backup folder while this one was missing. */
  leaveFolder(path: string, givenUp: boolean) {
    this.db
      .prepare('INSERT INTO folders (path, given_up) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET given_up = excluded.given_up')
      .run(path, givenUp ? 1 : 0)
  }

  folderLeft(path: string) {
    return !!this.db.prepare('SELECT 1 FROM folders WHERE path = ? AND given_up = 1').get(path)
  }

  moveCopies(from: string, to: string) {
    this.db.prepare('UPDATE sync_ledger SET root = ? WHERE root = ?').run(to, from)
  }

  /** Things that parts of the program remember for the next start. Settings are separate, because the console shows those. */
  readNote<T>(key: string): T | null {
    const row = this.db.prepare('SELECT value FROM notes WHERE key = ?').get(key) as { value: string } | undefined
    return row ? JSON.parse(row.value) : null
  }

  writeNote(key: string, value: unknown) {
    this.db.prepare('INSERT INTO notes VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value))
  }

  /** Counts a file that several phones share once. Written as ranges, so that SQLite only touches rows that wait. */
  waitingForMirror(mirror: string) {
    return this.db
      .prepare(
        `SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM (
           SELECT MAX(file_size) AS size FROM (
             SELECT root, pc_relative_path, file_size FROM sync_ledger WHERE status = 'verified' AND mirror_root IS NULL
             UNION ALL SELECT root, pc_relative_path, file_size FROM sync_ledger WHERE status = 'verified' AND mirror_root < ?
             UNION ALL SELECT root, pc_relative_path, file_size FROM sync_ledger WHERE status = 'verified' AND mirror_root > ?)
           GROUP BY root, pc_relative_path)`,
      )
      .get(mirror, mirror) as unknown as { files: number; bytes: number }
  }

  nextForMirror(mirror: string, after: number, skipped: string[]) {
    return this.db
      .prepare(
        `SELECT id, content_hash, stored_hash, root, pc_relative_path, file_size, synced_at, status FROM sync_ledger
         WHERE id > ? AND status = 'verified' AND pc_relative_path IS NOT NULL AND mirror_root IS NOT ?
           AND root NOT IN (SELECT value FROM json_each(?)) ORDER BY id LIMIT 1`,
      )
      .get(after, mirror, JSON.stringify(skipped)) as unknown as Copy | undefined
  }

  /** For every phone that has this file. */
  noteMirrored(copy: Copy, mirror: string) {
    this.db
      .prepare(`UPDATE sync_ledger SET mirror_root = ? WHERE root = ? AND pc_relative_path = ? AND stored_hash = ?`)
      .run(mirror, copy.root, copy.pc_relative_path, copy.stored_hash)
  }

  /** Files get compared again, for example because the folder is on another drive now. */
  forgetMirror(mirror: string) {
    this.db.prepare('UPDATE sync_ledger SET mirror_root = NULL WHERE mirror_root = ?').run(mirror)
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
           root = excluded.root, pc_relative_path = excluded.pc_relative_path, synced_at = excluded.synced_at, status = excluded.status,
           checked_at = NULL, mirror_root = CASE WHEN sync_ledger.root = excluded.root AND sync_ledger.pc_relative_path = excluded.pc_relative_path
             AND sync_ledger.stored_hash = excluded.stored_hash THEN sync_ledger.mirror_root END
         WHERE sync_ledger.status != 'verified' OR excluded.status = 'verified'`,
      )
      .run(
        f.device.id, f.device.name, f.category, f.fingerprint, f.contentHash, f.storedHash, f.originalPath,
        f.root, f.relativePath, f.size, f.capturedAt, f.syncedAt, f.status,
      )
    if (f.status !== 'verified') return
    // The name was free, so an older copy in this place is gone, even when nobody has noticed yet.
    this.db
      .prepare(`UPDATE sync_ledger SET status = 'deleted_on_pc' WHERE root = ? AND pc_relative_path = ? AND stored_hash != ? AND status != 'deleted_on_pc'`)
      .run(f.root, f.relativePath, f.storedHash)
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

  /**
   * Counts every file on the PC once. The console asks several times a second while files arrive,
   * so with a large backup the last answer is used a little longer.
   */
  library() {
    const started = performance.now()
    if (started < this.totals.until) return this.totals.value
    const { changes } = this.db.prepare('SELECT total_changes() AS changes').get() as { changes: number }
    if (changes === this.totals.changes) return this.totals.value
    const totals = emptyTotals()
    const rows = this.db
      .prepare(
        `SELECT category, COUNT(*) AS count, SUM(file_size) AS bytes FROM sync_ledger l
         WHERE status = 'verified' AND ${firstOfCopy()} GROUP BY category`,
      )
      .all() as unknown as { category: Category; count: number; bytes: number }[]
    for (const r of rows) totals[r.category] = { count: r.count, bytes: r.bytes }
    const now = performance.now()
    this.totals = { value: totals, changes, until: now + (now - started) * 10 }
    return totals
  }

  mediaRoots() {
    const rows = this.db.prepare(`SELECT DISTINCT root FROM sync_ledger WHERE status = 'verified' AND category != 'contact'`).all()
    return rows.map((r) => String(r.root))
  }

  /** Includes phones that are no longer paired, because an old phone is what people restore from. */
  mediaSources(roots: string[]) {
    const rows = this.db
      .prepare(
        `SELECT l.device_id AS id, COALESCE(d.name, MAX(l.device_name)) AS name, l.category, COUNT(*) AS count, SUM(l.file_size) AS bytes,
           MIN(l.captured_at) AS first, MAX(l.captured_at) AS last, MAX(l.synced_at) AS synced
         FROM sync_ledger l LEFT JOIN devices d ON d.id = l.device_id
         WHERE l.status = 'verified' AND l.category != 'contact' AND l.root IN (SELECT value FROM json_each(?))
           AND ${firstOfCopy(' AND o.device_id = l.device_id')}
         GROUP BY l.device_id, l.category ORDER BY synced DESC`,
      )
      .all(JSON.stringify(roots)) as unknown as {
        id: string; name: string; category: Category; count: number; bytes: number; first: number | null; last: number | null
      }[]
    const sources = new Map<string, MediaRestoreView['sources'][number]>()
    for (const r of rows) {
      const s = sources.get(r.id) ?? { deviceId: r.id, deviceName: r.name, totals: emptyTotals(), from: r.first, to: r.last }
      s.totals[r.category] = { count: r.count, bytes: r.bytes }
      if (r.first !== null) s.from = Math.min(s.from ?? r.first, r.first)
      if (r.last !== null) s.to = Math.max(s.to ?? r.last, r.last)
      sources.set(r.id, s)
    }
    return [...sources.values()]
  }

  private mediaWhere(roots: string[], choice: MediaChoice) {
    const where = `FROM sync_ledger l WHERE l.status = 'verified' AND l.category != 'contact' AND l.root IN (SELECT value FROM json_each(?))`
    if (choice.files) return { where: `${where} AND l.id IN (SELECT value FROM json_each(?))`, args: [JSON.stringify(roots), JSON.stringify(choice.files)] }
    return {
      where: `${where} AND l.device_id = ? AND l.category IN (SELECT value FROM json_each(?))
        AND (? IS NULL OR l.captured_at >= ?) AND (? IS NULL OR l.captured_at <= ?) AND ${firstOfCopy(' AND o.device_id = l.device_id')}`,
      args: [
        JSON.stringify(roots), choice.deviceId, JSON.stringify(choice.categories),
        choice.from, choice.from, choice.to, choice.to,
      ],
    }
  }

  mediaCount(roots: string[], choice: MediaChoice) {
    const { where, args } = this.mediaWhere(roots, choice)
    const row = this.db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(l.file_size), 0) AS bytes ${where}`).get(...args)
    return { ...row } as { count: number; bytes: number }
  }

  /** Newest first. */
  mediaFiles(roots: string[], choice: MediaChoice) {
    const { where, args } = this.mediaWhere(roots, choice)
    return this.db
      .prepare(
        `SELECT l.id, l.original_path AS path, l.file_size AS size, l.category, COALESCE(l.captured_at, l.synced_at) AS capturedAt,
           l.stored_hash AS sha256, l.root, l.pc_relative_path AS relative ${where} ORDER BY capturedAt DESC, l.id DESC`,
      )
      .all(...args) as unknown as MediaRow[]
  }

  byContent(deviceId: string, contentHash: string) {
    return this.db.prepare('SELECT * FROM sync_ledger WHERE device_id = ? AND content_hash = ?').get(deviceId, contentHash) as unknown as
      | (StoredFile & { status: string; fingerprint: string })
      | undefined
  }

  /** Lets a phone share a copy that is already here. False when that copy is no longer what the caller looked at. */
  linkCopy(link: { source: number; relativePath: string; storedHash: string; device: DeviceRow; fingerprint: string }) {
    const { changes } = this.db
      .prepare(
        `INSERT INTO sync_ledger (device_id, device_name, category, fingerprint, content_hash, stored_hash, original_path,
           root, pc_relative_path, file_size, captured_at, synced_at, status, mirror_root, checked_at)
         SELECT ?, ?, category, ?, stored_hash, stored_hash, original_path,
           root, pc_relative_path, file_size, captured_at, ?, 'verified', mirror_root, checked_at
         FROM sync_ledger WHERE id = ? AND status = 'verified' AND pc_relative_path = ? AND stored_hash = ?
         ON CONFLICT(device_id, content_hash) DO UPDATE SET
           fingerprint = excluded.fingerprint, stored_hash = excluded.stored_hash, original_path = excluded.original_path, root = excluded.root,
           pc_relative_path = excluded.pc_relative_path, file_size = excluded.file_size, synced_at = excluded.synced_at,
           status = excluded.status, mirror_root = excluded.mirror_root, checked_at = excluded.checked_at`,
      )
      .run(link.device.id, link.device.name, link.fingerprint, Date.now(), link.source, link.relativePath, link.storedHash)
    return changes > 0
  }

  /** Newest first by capture time. The plus signs keep SQLite on the index with that order. */
  gallery(q: GalleryQuery) {
    const where = [`+l.status = 'verified'`, `l.category != 'contact'`]
    const args: (string | number)[] = []
    const add = (condition: string, ...values: (string | number)[]) => {
      where.push(condition)
      args.push(...values)
    }
    if (q.after) add('(l.captured_at, l.id) < (?, ?)', ...q.after)
    if (q.range) add('l.captured_at >= ? AND l.captured_at < ?', ...q.range)
    if (q.device) add('+l.device_id = ?', q.device)
    if (q.category) add('l.category = ?', q.category)
    // Without its last part, the path ends with the name of the album.
    if (q.album) add(`substr('/' || rtrim(l.original_path, replace(l.original_path, '/', '')), -length(?)) = ?`, `/${q.album}/`, `/${q.album}/`)
    if (q.text) add(`l.original_path LIKE ? ESCAPE '\\'`, `%${q.text.replace(/[\\%_]/g, '\\$&')}%`)
    if (q.device) add(firstOfCopy(' AND o.device_id = ?'), q.device)
    else add(firstOfCopy())
    return this.db
      .prepare(
        `SELECT l.id, COALESCE(d.name, l.device_name) AS deviceName, l.category, l.original_path AS path, l.pc_relative_path AS relative,
           l.file_size AS size, l.captured_at AS capturedAt
         FROM sync_ledger l LEFT JOIN devices d ON d.id = l.device_id
         WHERE ${where.join(' AND ')} ORDER BY l.captured_at DESC, l.id DESC LIMIT ?`,
      )
      .all(...args, q.limit) as unknown as { id: number; deviceName: string; category: Category; path: string; relative: string; size: number; capturedAt: number }[]
  }

  galleryDevices() {
    return this.db
      .prepare(
        `SELECT l.device_id AS id, COALESCE(d.name, MAX(l.device_name)) AS name FROM sync_ledger l LEFT JOIN devices d ON d.id = l.device_id
         WHERE l.status = 'verified' AND l.category != 'contact' GROUP BY l.device_id ORDER BY name COLLATE NOCASE`,
      )
      .all() as unknown as { id: string; name: string }[]
  }

  /** Folders on the phone, and all capture times in no order. */
  galleryGroups(device: string, category: string) {
    const from = `FROM sync_ledger l WHERE +l.status = 'verified' AND l.category != 'contact' AND (? = '' OR +l.device_id = ?) AND (? = '' OR l.category = ?)`
    const args = [device, device, category, category]
    const folders = this.db.prepare(`SELECT DISTINCT rtrim(l.original_path, replace(l.original_path, '/', '')) AS folder ${from}`).all(...args)
    const times = this.db
      .prepare(`SELECT l.captured_at AS time ${from} AND +l.captured_at IS NOT NULL AND ${firstOfCopy(" AND (? = '' OR o.device_id = ?)")}`)
      .all(...args, device, device)
    return { folders: folders.map((f) => String(f.folder)), times: Float64Array.from(times, (t) => Number(t.time)) }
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
