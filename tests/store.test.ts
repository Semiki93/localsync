import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Store } from '../server/store.ts'

/** The ledger as version 1.4 created it. */
const OLD = `CREATE TABLE sync_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL, device_name TEXT NOT NULL,
  category TEXT CHECK(category IN ('photo', 'video', 'contact')),
  fingerprint TEXT NOT NULL, content_hash TEXT NOT NULL, stored_hash TEXT NOT NULL, original_path TEXT NOT NULL,
  root TEXT NOT NULL, pc_relative_path TEXT, file_size INTEGER NOT NULL, captured_at INTEGER, synced_at INTEGER NOT NULL,
  status TEXT CHECK(status IN ('verified', 'failed', 'deleted_on_pc')), UNIQUE(device_id, content_hash))`

test('a ledger from 1.4 keeps every row and accepts the new kinds of files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'localsync-store-'))
  try {
    const old = new DatabaseSync(join(dir, 'localsync.db'))
    old.exec(OLD)
    const put = old.prepare(`INSERT INTO sync_ledger (device_id, device_name, category, fingerprint, content_hash, stored_hash, original_path, root,
      pc_relative_path, file_size, captured_at, synced_at, status) VALUES ('d', 'Pixel', ?, ?, ?, 's', 'DCIM/a', 'R', 'a.jpg', 5, 6, 7, ?)`)
    put.run('photo', 'f1', 'c1', 'verified')
    put.run('contact', 'f2', 'c2', 'deleted_on_pc')
    put.run('video', 'f3', 'c3', 'failed')
    old.exec('DELETE FROM sync_ledger WHERE id = 3')
    const before = old.prepare('SELECT * FROM sync_ledger ORDER BY id').all()
    old.close()

    // Opening it twice shows that the change is only made once.
    new Store(dir).close()
    const store = new Store(dir)
    const device = { id: 'd', name: 'Pixel', folder: 'Pixel', public_key: '', paired_at: 0, auto_accept: 0 }
    store.record({
      device, category: 'document', fingerprint: 'f4', contentHash: 'c4', storedHash: 'c4', originalPath: 'Documents/a.pdf',
      root: 'R', relativePath: 'a.pdf', size: 1, capturedAt: 1, syncedAt: 1, status: 'verified',
    })
    store.close()

    const now = new DatabaseSync(join(dir, 'localsync.db'))
    const rows = now.prepare('SELECT * FROM sync_ledger ORDER BY id').all()
    assert.deepEqual(rows.slice(0, 2).map((r) => ({ ...r })), before.map((r) => ({ ...r, mirror_root: null, checked_at: null })))
    assert.equal(rows[2].category, 'document')
    const names = now.prepare(`SELECT name FROM sqlite_master WHERE tbl_name = 'sync_ledger' AND name LIKE 'ledger_%' ORDER BY name`).all()
    assert.deepEqual(names.map((n) => n.name), ['ledger_captured', 'ledger_copy', 'ledger_fingerprint', 'ledger_time'])
    now.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
