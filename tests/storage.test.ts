import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { AppOptions } from '../server/app.ts'
import { MARKER } from '../server/drives.ts'
import type { ConsoleState, ManifestItem } from '../shared/protocol.ts'
import { Phone, hash, item, startApp } from './client.ts'

type App = Awaited<ReturnType<typeof startApp>>
interface File {
  item: ManifestItem
  data: Buffer
}

const PORT = 48330
const photo = (name: string, size = 3000): File => {
  const data = randomBytes(size)
  return { data, item: item(name, data) }
}

async function join_(app: App, name: string) {
  const phone = new Phone(app)
  const { pairId } = await phone.pair(name)
  await app.admin(`/pairing/${pairId}/approve`)
  await phone.signIn()
  return phone
}

async function setup(t: TestContext, times: AppOptions['times'] = {}) {
  const app = await startApp(PORT, undefined, undefined, { times: { watchMs: 100, ...times } })
  t.after(() => app.close())
  return { app, phone: await join_(app, 'Pixel'), dir: join(app.root, '..'), away: `${app.root}-away` }
}

/** Runs a whole sync and returns the ids that were sent. */
async function backup(phone: Phone, files: File[]): Promise<string[]> {
  const session = await phone.approved(files.map((f) => f.item))
  const plan = await phone.send('/sync/manifest', 'POST', session)
  assert.equal(plan.status, 200, JSON.stringify(plan.body))
  for (const id of plan.body.missing) {
    const { data } = files.find((f) => f.item.id === id)!
    const from = plan.body.resume[id] ?? 0
    const reply = await phone.chunk(session.sessionId, id, from, data.subarray(from), hash(data))
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
  }
  assert.equal((await phone.send('/sync/complete', 'POST', { sessionId: session.sessionId })).status, 200)
  return plan.body.missing
}

const check = (phone: Phone, files: File[], partial = true) =>
  phone.send('/ledger/check', 'POST', { ids: files.map((f) => f.item.id), ...(partial && { partial }) })

async function until(app: App, done: (state: ConsoleState) => unknown, what: string) {
  for (let i = 0; i < 200; i++) {
    const state = await app.state()
    if (done(state)) return state
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`Timed out: ${what}`)
}

async function deepVerify(phone: Phone, files: File[]) {
  const { body, status } = await phone.send('/ledger/verify', 'POST', { ids: files.map((f) => f.item.id) })
  assert.equal(status, 200)
  for (;;) {
    const reply = await phone.send(`/ledger/verify/${body.jobId}`)
    assert.equal(reply.status, 200)
    if (reply.body.finished) return reply.body.verified as string[]
    assert.deepEqual(reply.body.verified, [])
    await new Promise((r) => setTimeout(r, 20))
  }
}

const rows = async (app: App) =>
  (await app.admin('/files', 'GET')).body.rows as { id: number; status: string; relativePath: string; sha256: string }[]
const statuses = async (app: App) => (await rows(app)).map((r) => r.status)
const ids = (files: File[]) => files.map((f) => f.item.id)
/** Lets a second phone share a file, as after a restore. */
const share = (dir: string, name: string) =>
  ledger(dir, (db) =>
    db.exec(`INSERT INTO sync_ledger (device_id, device_name, category, fingerprint, content_hash, stored_hash, original_path, root, pc_relative_path,
      file_size, captured_at, synced_at, status) SELECT 'other', 'Other', category, fingerprint, content_hash, stored_hash, original_path, root,
      pc_relative_path, file_size, captured_at, synced_at, status FROM sync_ledger WHERE original_path LIKE '%${name}'`))
/** Every file below a folder, without what LocalSync keeps there for itself. */
const tree = (dir: string) =>
  (readdirSync(dir, { recursive: true, withFileTypes: true }))
    .filter((e) => e.isFile() && e.name !== MARKER)
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1).replaceAll('\\', '/'))
    .sort()

function ledger(dir: string, run: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(join(dir, 'data', 'localsync.db'))
  db.exec('PRAGMA busy_timeout = 2000')
  run(db)
  db.close()
}

test('a missing drive never looks like deleted files', async (t) => {
  const { app, phone, away } = await setup(t)
  const files = [photo('a.jpg'), photo('b.jpg')]
  await backup(phone, files)
  const id = (await rows(app))[0].id
  renameSync(app.root, away)

  assert.deepEqual((await check(phone, files)).body, { verified: [], unavailable: ids(files) })
  const old = await check(phone, files, false)
  assert.deepEqual([old.status, old.body.code], [409, 'drive_missing'])
  const request = await phone.send('/sync/request', 'POST', { items: [photo('new.jpg').item] })
  assert.deepEqual([request.status, request.body.code], [409, 'drive_missing'])
  assert.equal((await app.admin(`/files/${id}/verify`)).body.code, 'drive_missing')
  assert.deepEqual(await deepVerify(phone, files), [])
  assert.equal((await phone.send('/status')).body.driveReady, false)
  assert.equal((await app.state()).drive.ready, false)
  assert.equal((await app.admin('/integrity/start')).body.code, 'drive_missing')
  // Saving the settings again must not create the folder.
  assert.equal((await app.admin('/settings', 'PUT', { root: app.root, limitMBps: 0 })).status, 200)
  assert.equal(existsSync(app.root), false)
  await app.restart()
  await phone.signIn()
  assert.equal((await app.state()).drive.ready, false)
  assert.deepEqual(await statuses(app), ['verified', 'verified'])

  renameSync(away, app.root)
  await until(app, (s) => s.drive.ready, 'the drive is back')
  assert.deepEqual((await check(phone, files, false)).body.verified, ids(files))
  assert.deepEqual(await backup(phone, files), [])
  assert.deepEqual(tree(app.root), ['Pixel/2026/05/a.jpg', 'Pixel/2026/05/b.jpg'])
})

test('an empty mount point is not a backup folder', async (t) => {
  const { app, phone, away } = await setup(t)
  const files = [photo('a.jpg')]
  await backup(phone, files)
  const next = photo('next.jpg')
  const waiting = await phone.send('/sync/request', 'POST', { items: [next.item] })
  renameSync(app.root, away)
  mkdirSync(app.root)
  assert.equal((await app.admin(`/syncs/${waiting.body.requestId}/accept`)).body.code, 'drive_missing')
  assert.deepEqual((await check(phone, files)).body.unavailable, ids(files))
  assert.deepEqual(readdirSync(app.root), [])

  // The same when it happens in the middle of a sync.
  rmSync(app.root, { recursive: true })
  renameSync(away, app.root)
  const session = await phone.approved([next.item])
  await phone.send('/sync/manifest', 'POST', session)
  assert.equal((await phone.chunk(session.sessionId, next.item.id, 0, next.data.subarray(0, 1000))).body.offset, 1000)
  renameSync(app.root, away)
  mkdirSync(app.root)
  const lost = await phone.chunk(session.sessionId, next.item.id, 0, next.data, hash(next.data))
  assert.deepEqual([lost.status, lost.body.code], [409, 'drive_missing'])
  assert.deepEqual(readdirSync(app.root), [])
  assert.equal((await phone.send(`/sync/request/${session.sessionId}`)).body.status, 'interrupted')

  rmSync(app.root, { recursive: true })
  renameSync(away, app.root)
  const again = await phone.approved([next.item])
  assert.equal((await phone.send('/sync/manifest', 'POST', again)).body.resume[next.item.id], 1000)
  assert.equal((await phone.chunk(again.sessionId, next.item.id, 1000, next.data.subarray(1000), hash(next.data))).status, 200)
})

test('a drive that is pulled out before the end does not finish the sync', async (t) => {
  const { app, phone, away } = await setup(t)
  const file = photo('a.jpg')
  const session = await phone.approved([file.item])
  await phone.send('/sync/manifest', 'POST', session)
  renameSync(app.root, away)
  assert.equal((await phone.chunk(session.sessionId, file.item.id, 0, file.data, hash(file.data))).body.code, 'drive_missing')
  assert.equal(existsSync(app.root), false)
})

test('files that are deleted by hand are offered again', async (t) => {
  const { app, phone } = await setup(t)
  const files = [photo('a.jpg'), photo('b.jpg')]
  await backup(phone, files)
  rmSync(join(app.root, 'Pixel'), { recursive: true })
  assert.deepEqual((await check(phone, files)).body, { verified: [], unavailable: [] })
  assert.deepEqual(await statuses(app), ['deleted_on_pc', 'deleted_on_pc'])
  assert.deepEqual((await backup(phone, files)).sort(), ids(files).sort())
})

test('a folder can be used anyway, and the old drive is recognised as another one', async (t) => {
  const { app, phone, away } = await setup(t)
  const files = [photo('a.jpg'), photo('b.jpg', 5000)]
  await backup(phone, files)
  renameSync(app.root, away)
  assert.equal((await app.admin('/drive/adopt')).status, 200)
  assert.equal((await app.state()).drive.ready, true)
  assert.deepEqual((await check(phone, files)).body, { verified: [], unavailable: [] })

  rmSync(app.root, { recursive: true })
  renameSync(away, app.root)
  await until(app, (s) => !s.drive.ready, 'the other marker is noticed')
  assert.equal((await app.admin('/drive/adopt')).status, 200)
  assert.deepEqual((await check(phone, files)).body.verified, ids(files), 'files that are back count again')
  assert.deepEqual(await statuses(app), ['verified', 'verified'])
})

/** Makes the data look like it came from a version without markers. */
function forgetMarkers(dir: string, root: string) {
  ledger(dir, (db) => db.exec('DELETE FROM folders'))
  rmSync(join(root, MARKER))
}

test('a folder from an older version gets its marker once it is there', async (t) => {
  const { app, phone, dir, away } = await setup(t)
  const files = [photo('a.jpg'), photo('b.jpg')]
  await backup(phone, files)
  forgetMarkers(dir, app.root)
  renameSync(app.root, away)
  mkdirSync(app.root)
  await app.restart()
  await phone.signIn()
  assert.equal((await app.state()).drive.ready, false)
  assert.deepEqual((await check(phone, files)).body.unavailable, ids(files))
  assert.deepEqual(readdirSync(app.root), [])

  rmSync(app.root, { recursive: true })
  renameSync(away, app.root)
  // One of the files is enough proof.
  rmSync(join(app.root, 'Pixel', '2026', '05', 'a.jpg'))
  assert.deepEqual((await check(phone, files)).body, { verified: [files[1].item.id], unavailable: [] })
  assert.ok(existsSync(join(app.root, MARKER)))
})

test('files that an older version noted as deleted count again without a second copy', async (t) => {
  const { app, phone, dir } = await setup(t)
  const files = [photo('a.jpg'), photo('b.jpg'), photo('big.mp4')]
  await backup(phone, files)
  const place = (name: string) => join(app.root, 'Pixel', '2026', '05', name)
  // Too large to be read while the phone waits.
  const size = 80 * 1024 * 1024
  truncateSync(place('big.mp4'), size)
  const sum = hash(readFileSync(place('big.mp4')))
  ledger(dir, (db) => {
    db.exec(`UPDATE sync_ledger SET status = 'deleted_on_pc'`)
    db.prepare(`UPDATE sync_ledger SET file_size = ?, stored_hash = ? WHERE original_path LIKE '%big.mp4'`).run(size, sum)
  })
  // Another file with the same size took the place of this one.
  writeFileSync(place('b.jpg'), randomBytes(3000))

  const first = (await check(phone, files)).body
  assert.deepEqual(first, { verified: [files[0].item.id], unavailable: [files[2].item.id] })
  for (let i = 0; !(await check(phone, files)).body.verified.includes(files[2].item.id); i++) {
    assert.ok(i < 100, 'the large file is read in the background')
    await new Promise((r) => setTimeout(r, 50))
  }

  // Even when the phone sends it at once, the file that is there is used.
  ledger(dir, (db) => db.exec(`UPDATE sync_ledger SET status = 'deleted_on_pc' WHERE original_path LIKE '%a.jpg'`))
  assert.deepEqual(await backup(phone, [files[0]]), [files[0].item.id])
  assert.deepEqual(tree(app.root), ['Pixel/2026/05/a.jpg', 'Pixel/2026/05/b.jpg', 'Pixel/2026/05/big.mp4'])
})

test('a full check finds damaged and missing files', async (t) => {
  const { app, phone, dir } = await setup(t)
  const files = [photo('a.jpg'), photo('b.jpg'), photo('c.jpg'), photo('d.jpg')]
  await backup(phone, files)
  share(dir, 'b.jpg')
  const place = (name: string) => join(app.root, 'Pixel', '2026', '05', name)
  const damaged = Buffer.from(files[1].data)
  damaged[1500] ^= 1
  writeFileSync(place('b.jpg'), damaged)
  rmSync(place('c.jpg'))
  assert.equal((await app.state()).integrity.last, null)
  await app.admin('/integrity/start')
  const { last } = (await until(app, (s) => s.integrity.last, 'the check')).integrity
  assert.deepEqual({ ...last, at: 0 }, { at: 0, checked: 4, damaged: 1, missing: 1, unavailable: 0 })
  assert.deepEqual((await statuses(app)).sort(), ['deleted_on_pc', 'failed', 'failed', 'verified', 'verified'])
  assert.ok(existsSync(place('b.jpg')), 'the damaged file is kept')
  assert.deepEqual((await check(phone, files)).body.verified, [files[0].item.id, files[3].item.id])

  assert.deepEqual((await backup(phone, files)).length, 2)
  assert.ok(existsSync(place('b (2).jpg')))
  await app.restart()
  assert.equal((await app.state()).integrity.last!.damaged, 1, 'the result is kept')
})

test('files on a missing drive are counted and not marked by the full check', async (t) => {
  const { app, phone, dir, away } = await setup(t)
  await backup(phone, [photo('a.jpg'), photo('b.jpg')])
  await app.admin('/settings', 'PUT', { root: join(dir, 'second') })
  await backup(phone, [photo('c.jpg')])
  renameSync(app.root, away)
  await app.admin('/integrity/start')
  const { last } = (await until(app, (s) => s.integrity.last, 'the check')).integrity
  assert.deepEqual({ ...last, at: 0 }, { at: 0, checked: 1, damaged: 0, missing: 0, unavailable: 2 })
  assert.deepEqual(await statuses(app), ['verified', 'verified', 'verified'])
})

test('a full check waits for transfers, can be stopped and continues after a restart', async (t) => {
  const { app, phone } = await setup(t, { tickMs: 200 })
  const files = [photo('a.jpg'), photo('b.jpg')]
  await backup(phone, files)
  const more = photo('more.jpg')
  const session = await phone.approved([more.item])
  await phone.send('/sync/manifest', 'POST', session)
  await app.admin('/integrity/start')
  await new Promise((r) => setTimeout(r, 400))
  let state = (await app.state()).integrity
  assert.deepEqual([state.running, state.done, state.total, state.bytesTotal], [true, 0, 2, 6000])
  await app.admin('/integrity/stop')
  state = (await until(app, (s) => !s.integrity.running, 'the stop')).integrity
  assert.equal(state.last, null)

  await app.admin('/integrity/start')
  await app.restart()
  // The restart ended the transfer, so the check goes on by itself.
  assert.equal((await until(app, (s) => s.integrity.last, 'the rest of the check')).integrity.last!.checked, 2)
})

test('the full check starts by itself, unless it is off', async (t) => {
  const { app, phone } = await setup(t, { tickMs: 50, dayMs: 20 })
  assert.equal((await app.admin('/settings', 'PUT', { integrityDays: 0 })).status, 200)
  await until(app, (s) => !s.integrity.running, 'a check that was running')
  const before = (await app.state()).integrity.last?.at
  await backup(phone, [photo('a.jpg')])
  await new Promise((r) => setTimeout(r, 400))
  assert.equal((await app.state()).integrity.last?.at, before)
  await app.admin('/settings', 'PUT', { integrityDays: 7 })
  await until(app, (s) => s.integrity.last?.checked === 1, 'the automatic check')
  for (const integrityDays of [1, -7, '7', null]) {
    assert.equal((await app.admin('/settings', 'PUT', { integrityDays })).status, 400)
  }
})

test('a phone gets a real check of its files before it deletes originals', async (t) => {
  const { app, phone } = await setup(t, { jobLifeMs: 300 })
  const files = [photo('a.jpg'), photo('b.jpg'), photo('c.jpg', 200_000)]
  await backup(phone, files)
  assert.deepEqual(await deepVerify(phone, [...files, photo('unknown.jpg')]), ids(files))
  // Same size, and changed where the fingerprint does not look.
  const damaged = Buffer.from(files[2].data)
  damaged[66_000] ^= 1
  writeFileSync(join(app.root, 'Pixel', '2026', '05', 'c.jpg'), damaged)
  assert.deepEqual((await check(phone, files)).body.verified, ids(files), 'the quick check cannot see it')
  assert.deepEqual(await deepVerify(phone, files), ids(files.slice(0, 2)))
  assert.deepEqual((await check(phone, files)).body.verified, ids(files.slice(0, 2)), 'it is offered again')
  assert.deepEqual(await deepVerify(phone, []), [])

  const first = (await phone.send('/ledger/verify', 'POST', { ids: ids(files) })).body.jobId
  const other = await join_(app, 'Other')
  assert.equal((await other.send(`/ledger/verify/${first}`)).status, 404)
  const second = (await phone.send('/ledger/verify', 'POST', { ids: ids(files) })).body.jobId
  assert.equal((await phone.send(`/ledger/verify/${first}`)).status, 404, 'one job per phone')
  assert.equal((await phone.send(`/ledger/verify/${second}`)).status, 200)
  await new Promise((r) => setTimeout(r, 600))
  assert.equal((await phone.send(`/ledger/verify/${second}`)).status, 404, 'nobody asked for a while')
  assert.equal((await phone.send('/ledger/verify', 'POST', { ids: 'all' })).status, 400)
})

test('an edited document with the same fingerprint is a file of its own', async (t) => {
  const { app, phone } = await setup(t)
  const data = randomBytes(400_000)
  const edited = Buffer.from(data)
  edited[100_000] ^= 1
  const doc = (d: Buffer): File => ({ data: d, item: { ...item('notes.pdf', d, 'document', 'Documents/notes.pdf'), sha256: hash(d) } })
  const [one, two] = [doc(data), doc(edited)]
  assert.equal(one.item.id, two.item.id)
  await backup(phone, [one])

  // A part of the older version must not end up in the new one.
  const half = await phone.approved([two.item])
  await phone.send('/sync/manifest', 'POST', half)
  await phone.chunk(half.sessionId, two.item.id, 0, edited.subarray(0, 150_000))
  const third = Buffer.from(edited)
  third[90_000] ^= 1
  const other = await phone.approved([doc(third).item])
  assert.deepEqual((await phone.send('/sync/manifest', 'POST', other)).body.resume, {})
  assert.equal((await phone.chunk(other.sessionId, two.item.id, 0, edited, hash(edited))).status, 422, 'not the file that was announced')

  assert.deepEqual(await backup(phone, [two]), [two.item.id])
  assert.deepEqual(tree(app.root), ['Pixel/Documents/notes (2).pdf', 'Pixel/Documents/notes.pdf'])
  for (const file of [one, two]) {
    assert.deepEqual(await backup(phone, [file]), [])
    const again = await phone.approved([file.item])
    assert.equal((await phone.send('/sync/manifest', 'POST', again)).body.already[0].sha256, file.item.sha256)
  }
  assert.deepEqual((await rows(app)).filter((r) => r.status === 'verified').length, 2)
  assert.equal((await phone.send('/sync/request', 'POST', { items: [{ ...one.item, sha256: 'x' }] })).status, 400)

  // Originals are deleted by id, so every version has to be good.
  assert.deepEqual(await deepVerify(phone, [one]), [one.item.id])
  writeFileSync(join(app.root, 'Pixel', 'Documents', 'notes.pdf'), randomBytes(400_000))
  assert.deepEqual(await deepVerify(phone, [one]), [])
  assert.deepEqual(await deepVerify(phone, [one]), [], 'also when asked again')
  assert.deepEqual((await check(phone, [one])).body.verified, [one.item.id])
})

test('the second copy gets every file once', async (t) => {
  const { app, phone, dir } = await setup(t)
  const mirror = join(dir, 'mirror')
  const card = Buffer.from('BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Ada\r\nEND:VCARD\r\n')
  const files = [photo('a.jpg'), photo('b.jpg', 3_000_000), photo('empty-ish.jpg', 1), { data: card, item: item('0.vcf', card, 'contact') }]
  await backup(phone, files)
  assert.equal((await app.state()).mirror.root, null)
  assert.equal((await app.admin('/settings', 'PUT', { mirrorRoot: mirror })).status, 200)
  const upToDate = (s: ConsoleState) => !s.mirror.running && s.mirror.ready && s.mirror.pending === 0 && s.mirror.lastAt
  const state = await until(app, upToDate, 'the second copy')
  assert.deepEqual([state.mirror.error, state.mirror.sameDrive, state.mirror.pendingBytes], [null, true, 0])
  const main = tree(app.root)
  assert.equal(main.length, 5, 'with the dated contact list')
  assert.deepEqual(tree(mirror), main)
  for (const file of main) {
    assert.equal(hash(readFileSync(join(mirror, file))), hash(readFileSync(join(app.root, file))))
    assert.ok(Math.abs(statSync(join(mirror, file)).mtimeMs - statSync(join(app.root, file)).mtimeMs) < 2000)
  }

  // New files follow after each sync. Nothing is copied twice, also when the list forgot about it.
  await backup(phone, [photo('later.jpg')])
  await until(app, (s) => upToDate(s) && existsSync(join(mirror, 'Pixel/2026/05/later.jpg')), 'the new file')
  ledger(dir, (db) => db.exec('UPDATE sync_ledger SET mirror_root = NULL'))
  await app.restart()
  await until(app, upToDate, 'the comparison')
  assert.deepEqual(tree(mirror), tree(app.root))

  // Deleting and damaging files in the backup does not reach the second copy.
  await phone.signIn()
  const kept = tree(mirror)
  rmSync(join(app.root, 'Pixel/2026/05/a.jpg'))
  writeFileSync(join(app.root, 'Pixel/2026/05/b.jpg'), randomBytes(3_000_000))
  await app.admin('/integrity/start')
  await until(app, (s) => s.integrity.last, 'the check')
  await app.admin('/mirror/start')
  await until(app, upToDate, 'another run')
  assert.deepEqual(tree(mirror), kept)
  assert.equal(hash(readFileSync(join(mirror, 'Pixel/2026/05/b.jpg'))), hash(files[1].data))

  assert.equal((await app.admin('/settings', 'PUT', { mirrorRoot: null })).status, 200)
  assert.equal((await app.state()).mirror.root, null)
  assert.equal((await app.admin('/mirror/start')).status, 409)
})

test('the second copy never overwrites, and never takes a damaged file', async (t) => {
  const { app, phone, dir } = await setup(t)
  const mirror = join(dir, 'mirror')
  const files = [photo('a.jpg'), photo('b.jpg'), photo('c.jpg')]
  await backup(phone, files)
  mkdirSync(join(mirror, 'Pixel/2026/05'), { recursive: true })
  const foreign = randomBytes(3000)
  writeFileSync(join(mirror, 'Pixel/2026/05/a.jpg'), foreign)
  copyFileSync(join(app.root, 'Pixel/2026/05/c.jpg'), join(mirror, 'Pixel/2026/05/c.jpg'))
  writeFileSync(join(app.root, 'Pixel/2026/05/b.jpg'), randomBytes(3000))
  await app.admin('/settings', 'PUT', { mirrorRoot: mirror })
  await until(app, (s) => !s.mirror.running && !s.mirror.pending, 'the second copy')
  assert.deepEqual(tree(mirror), ['Pixel/2026/05/a (2).jpg', 'Pixel/2026/05/a.jpg', 'Pixel/2026/05/c.jpg'])
  assert.deepEqual(readFileSync(join(mirror, 'Pixel/2026/05/a.jpg')), foreign)
  assert.equal(hash(readFileSync(join(mirror, 'Pixel/2026/05/a (2).jpg'))), hash(files[0].data))
  assert.deepEqual((await check(phone, files)).body.verified, [files[0].item.id, files[2].item.id], 'the damaged one is offered again')

  // Another backup folder has a file with the same path.
  await app.admin('/settings', 'PUT', { root: join(dir, 'second') })
  const twin = photo('c.jpg')
  await backup(phone, [twin])
  await until(app, (s) => !s.mirror.running && !s.mirror.pending, 'the file with the same path')
  assert.equal(hash(readFileSync(join(mirror, 'Pixel/2026/05/c.jpg'))), hash(files[2].data))
  assert.equal(hash(readFileSync(join(mirror, 'Pixel/2026/05/c (2).jpg'))), hash(twin.data))
})

test('the second copy waits for its drive', async (t) => {
  const { app, phone, dir } = await setup(t)
  const mirror = join(dir, 'mirror')
  await app.admin('/settings', 'PUT', { mirrorRoot: mirror })
  await backup(phone, [photo('a.jpg')])
  await until(app, (s) => !s.mirror.running && !s.mirror.pending, 'the second copy')
  renameSync(mirror, `${mirror}-away`)
  mkdirSync(mirror)
  await backup(phone, [photo('b.jpg')])
  share(dir, 'b.jpg')
  await app.restart()
  await phone.signIn()
  let state = await until(app, (s) => !s.mirror.ready && !s.mirror.running, 'the missing drive is noticed')
  assert.deepEqual([state.drive.ready, state.mirror.pending, state.mirror.error], [true, 1, null])
  assert.equal((await app.admin('/mirror/start')).body.code, 'drive_missing')
  assert.deepEqual(readdirSync(mirror), [])

  rmSync(mirror, { recursive: true })
  renameSync(`${mirror}-away`, mirror)
  await until(app, (s) => s.mirror.ready && !s.mirror.pending, 'copying goes on by itself')
  assert.deepEqual(tree(mirror), tree(app.root))
  ledger(dir, (db) => assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sync_ledger WHERE mirror_root = ?').get(mirror)!.n, 3, 'every row knows'))

  // A new drive in its place starts from the beginning.
  renameSync(mirror, `${mirror}-away`)
  await until(app, (s) => !s.mirror.ready, 'the missing drive is noticed')
  assert.equal((await app.admin('/mirror/adopt')).status, 200)
  state = await until(app, (s) => s.mirror.ready && !s.mirror.running && !s.mirror.pending, 'the new drive')
  assert.deepEqual(tree(mirror), tree(app.root))
})

test('the second copy needs a folder of its own', async (t) => {
  const { app, phone, dir } = await setup(t)
  await backup(phone, [photo('a.jpg')])
  writeFileSync(join(dir, 'file'), '')
  const shout = process.platform === 'win32' ? [app.root.toUpperCase()] : []
  for (const mirrorRoot of [
    'relative', '', 5, false, {}, app.root, join(app.root, '.'), join(app.root, 'inside'), join(app.root, '..', 'backup', 'x'), dir,
    join(dir, 'file'), join(dir, 'file', 'x'), ...shout,
  ]) {
    const reply = await app.admin('/settings', 'PUT', { mirrorRoot })
    assert.deepEqual([reply.status, reply.body.code], [400, 'bad_mirror'], String(mirrorRoot))
  }
  assert.equal((await app.state()).settings.mirrorRoot, null)
  assert.equal(existsSync(join(app.root, 'inside')), false)

  const mirror = join(dir, 'mirror')
  assert.equal((await app.admin('/settings', 'PUT', { mirrorRoot: mirror })).status, 200)
  for (const root of [mirror, join(mirror, 'x')]) {
    assert.equal((await app.admin('/settings', 'PUT', { root })).body.code, 'bad_root')
  }
  // The old backup folder still has the only copy of its files.
  assert.equal((await app.admin('/settings', 'PUT', { root: join(dir, 'second'), mirrorRoot: null })).status, 200)
  assert.equal((await app.admin('/settings', 'PUT', { mirrorRoot: app.root })).body.code, 'bad_mirror')
  // A duplicate of the backup folder has its marker too.
  cpSync(join(dir, 'second'), join(dir, 'duplicate'), { recursive: true })
  assert.equal((await app.admin('/settings', 'PUT', { mirrorRoot: join(dir, 'duplicate') })).body.code, 'bad_mirror')
})

test('a backup folder that got another path keeps its copies', async (t) => {
  const { app, phone, dir } = await setup(t)
  const files = [photo('a.jpg'), photo('b.jpg')]
  await backup(phone, files)
  const moved = join(dir, 'moved')
  renameSync(app.root, moved)
  assert.equal((await app.admin('/settings', 'PUT', { root: moved })).status, 200)
  assert.deepEqual((await check(phone, files)).body, { verified: ids(files), unavailable: [] })
  assert.deepEqual(await backup(phone, files), [])
})

test('a drive that was given up does not hold back new backups', async (t) => {
  const { app, phone, dir, away } = await setup(t)
  const files = [photo('a.jpg'), photo('b.jpg')]
  await backup(phone, files)
  renameSync(app.root, away)
  assert.equal((await app.admin('/settings', 'PUT', { root: join(dir, 'new') })).status, 200)
  assert.deepEqual((await check(phone, files, false)).body, { verified: [], unavailable: [] })
  assert.deepEqual(await backup(phone, [files[0]]), [files[0].item.id])
  assert.deepEqual(await statuses(app), ['verified', 'verified'], 'nothing is noted as deleted')
  renameSync(away, app.root)
  assert.deepEqual((await check(phone, files)).body.verified, ids(files), 'the old drive counts again')
})

test('a second start fails and leaves nothing running', async (t) => {
  const { dir } = await setup(t)
  const code = `
    import { createApp } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '..', 'server', 'app.ts')).href)}
    await createApp({ dataDir: process.argv[1], distDir: '', lanPort: ${PORT}, consolePort: ${PORT + 1}, addresses: [{ address: '127.0.0.2', prefix: 8 }] })
      .then(() => console.log('started'), (e) => console.log(e.code))`
  const out = await new Promise<string>((done, fail) =>
    execFile(process.execPath, ['--input-type=module', '-e', code, join(dir, 'other')], { timeout: 10_000 }, (e, stdout) => (e ? fail(e) : done(stdout))))
  assert.equal(out.trim(), 'EADDRINUSE')
})
