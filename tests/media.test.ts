import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import { after, before, test, type TestContext } from 'node:test'
import type { GalleryFilters, GalleryItem, GalleryPage, ManifestItem, MediaRestoreFile } from '../shared/protocol.ts'
import { Phone, call, fingerprint, hash, item, startApp } from './client.ts'

type App = Awaited<ReturnType<typeof startApp>>
type Sent = { item: ManifestItem; data: Buffer }

let app: App
let old: Phone
let fresh: Phone
let other: Phone

/** Like `call`, but keeps the bytes and headers. */
function raw(url: string, headers: Record<string, string> = {}, stopAfter = Infinity) {
  return new Promise<{ status: number; headers: Record<string, any>; data: Buffer }>((done, fail) => {
    const req = (url.startsWith('https') ? httpsRequest : httpRequest)(url, { rejectUnauthorized: false, headers }, (res) => {
      const parts: Buffer[] = []
      let size = 0
      const end = () => done({ status: res.statusCode!, headers: res.headers, data: Buffer.concat(parts) })
      res.on('data', (d) => {
        parts.push(d)
        size += d.length
        if (size < stopAfter) return
        end()
        req.destroy()
      })
      res.on('end', end)
      res.on('error', fail)
    })
    req.on('error', fail)
    req.end()
  })
}

const get = (phone: Phone, path: string, headers: Record<string, string> = {}, stopAfter?: number) =>
  raw(`${app.lan}/v1${path}`, { Authorization: `Bearer ${phone.token}`, ...headers }, stopAfter)

async function pair(name: string, to = app) {
  const phone = new Phone(to)
  const { pairId } = await phone.pair(name)
  await to.admin(`/pairing/${pairId}/approve`)
  await phone.signIn()
  return phone
}

async function backUp(phone: Phone, files: Sent[]) {
  const session = await phone.approved(files.map((f) => f.item))
  await phone.send('/sync/manifest', 'POST', session)
  for (const f of files) assert.ok((await phone.chunk(session.sessionId, f.item.id, 0, f.data, hash(f.data))).body.receipt)
  await phone.send('/sync/complete', 'POST', { sessionId: session.sessionId })
}

const file = (name: string, data: Buffer, more: Partial<ManifestItem> = {}): Sent => ({ item: { ...item(name, data), ...more }, data })

async function ask(phone: Phone) {
  const { status, body } = await phone.send('/media/restore', 'POST', {})
  assert.equal(status, 200)
  return body.restoreId as string
}

async function approved(phone: Phone, choice: object) {
  const id = await ask(phone)
  const answer = await app.admin(`/media-restores/${id}/approve`, 'POST', choice)
  assert.equal(answer.status, 200, answer.body.message)
  const { body } = await phone.send(`/media/restore/${id}`)
  assert.equal(body.status, 'copying')
  return { id, files: body.files as MediaRestoreFile[] }
}

const view = async (id: string) => (await app.state()).mediaRestores.find((r) => r.id === id)!
const report = (phone: Phone, id: string, fileId: number, result: string) =>
  phone.send(`/media/restore/${id}/report`, 'POST', { fileId, result })
const gallery = async (query = '') => (await app.admin(`/gallery${query}`, 'GET')).body as GalleryPage
/** The app runs in this process, so moving its clock is enough. */
const later = (t: TestContext, ms: number) => {
  const { now } = Date
  t.mock.method(Date, 'now', () => now() + ms)
}

/** A JPEG with a small picture and a GPS position in its EXIF data. */
function photo(orientation: number, thumb: Buffer | null) {
  const tiff = Buffer.alloc(200)
  tiff.write('II', 0, 'latin1')
  tiff.writeUInt16LE(42, 2)
  tiff.writeUInt32LE(8, 4)
  const tag = (at: number, id: number, type: number, value: number) => {
    tiff.writeUInt16LE(id, at)
    tiff.writeUInt16LE(type, at + 2)
    tiff.writeUInt32LE(1, at + 4)
    tiff.writeUInt32LE(value, at + 8)
  }
  tiff.writeUInt16LE(2, 8)
  tag(10, 0x112, 3, orientation)
  tag(22, 0x8825, 4, 60)
  tiff.writeUInt32LE(thumb ? 100 : 0, 34)
  tiff.writeUInt16LE(1, 60)
  tag(62, 5, 1, 1)
  tiff.writeUInt16LE(2, 100)
  tag(102, 0x201, 4, 200)
  tag(114, 0x202, 4, thumb?.length ?? 0)
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff, thumb ?? Buffer.alloc(0)])
  const length = Buffer.alloc(2)
  length.writeUInt16BE(body.length + 2)
  return Buffer.concat([Buffer.from('ffd8ffe1', 'hex'), length, body, Buffer.from('ffda', 'hex'), randomBytes(3000)])
}

/** The same EXIF data in the boxes of a HEIC file, after a large picture. */
function heic(orientation: number, thumb: Buffer) {
  const jpeg = photo(orientation, thumb)
  const tiff = jpeg.subarray(12, 4 + jpeg.readUInt16BE(4))
  const box = (kind: string, ...body: Buffer[]) => {
    const data = Buffer.concat(body)
    const head = Buffer.alloc(8)
    head.writeUInt32BE(data.length + 8)
    head.write(kind, 4, 'latin1')
    return Buffer.concat([head, data])
  }
  const hex = (text: string) => Buffer.from(text.replaceAll(' ', ''), 'hex')
  const exif = Buffer.concat([hex('00000006'), Buffer.from('Exif\0\0', 'latin1'), tiff])
  const type = box('ftyp', Buffer.from('heic\0\0\0\0mif1heic', 'latin1'))
  const infe = (id: string, kind: string) => box('infe', hex(`02000000 ${id} 0000`), Buffer.from(`${kind}\0`, 'latin1'))
  const picture = randomBytes(500_000)
  const build = (at: number) => {
    const place = Buffer.alloc(8)
    place.writeUInt32BE(at)
    place.writeUInt32BE(exif.length, 4)
    const iloc = box('iloc', hex('00000000 4400 0002'), hex('0001 0000 0001 00000000 00000000'), hex('0002 0000 0001'), place)
    return box('meta', hex('00000000'), box('iinf', hex('00000000 0002'), infe('0001', 'hvc1'), infe('0002', 'Exif')), iloc)
  }
  const at = type.length + build(0).length + 8 + picture.length
  return Buffer.concat([type, build(at), box('mdat', picture, exif)])
}

const THUMB = Buffer.concat([Buffer.from('ffd8ffdb', 'hex'), randomBytes(500), Buffer.from('ffd9', 'hex')])
const big = file('film.mp4', randomBytes(3_000_000), { category: 'video', capturedAt: 5000 })
const one = file('one.jpg', randomBytes(4000), { capturedAt: 1000 })
const two = file('two ü "x".jpg', randomBytes(300_000), { capturedAt: 2000 })
const song = file('song.mp3', randomBytes(900), { category: 'audio', path: 'Music/Album/song.mp3', capturedAt: 3000 })
const paper = file('paper.pdf', randomBytes(800), { category: 'document', path: 'Documents/paper.pdf', capturedAt: 4000 })
const card = file('c.vcf', Buffer.from('BEGIN:VCARD\r\nFN:Ada\r\nEND:VCARD\r\n'), { category: 'contact' })

before(async () => {
  app = await startApp(48350)
  old = await pair('Old phone')
  fresh = await pair('New phone')
  other = await pair('Third phone')
  assert.equal((await fresh.send('/media/restore', 'POST', {})).body.code, 'no_backup')
  await backUp(old, [big, one, two])
  await backUp(old, [song, paper, card])
})
after(() => app.close())

const everything = () => ({ deviceId: old.id, categories: ['photo', 'video', 'audio', 'document'] })

test('another phone gets the files back, and does not send them again', async () => {
  const before = (await app.state()).library
  const id = await ask(fresh)
  const waiting = await view(id)
  assert.equal(waiting.status, 'waiting')
  assert.deepEqual(waiting.sources.map((s) => [s.deviceName, s.totals.photo.count, s.totals.contact.count, s.from, s.to]), [['Old phone', 2, 0, 1000, 5000]])
  assert.deepEqual((await fresh.send(`/media/restore/${id}`)).body, { status: 'waiting' })
  const count = (query: string) => app.admin(`/media-restores/${id}/count?device=${old.id}&${query}`, 'GET')
  assert.deepEqual((await count('categories=photo,video')).body, { count: 3, bytes: 3_304_000 })
  assert.deepEqual((await count('categories=photo,audio&from=2000&to=3000')).body, { count: 2, bytes: 300_900 })
  assert.deepEqual((await count('categories=')).body, { count: 0, bytes: 0 })
  assert.equal((await count('categories=contact')).status, 400)

  assert.equal((await app.admin(`/media-restores/${id}/approve`, 'POST', everything())).status, 200)
  assert.deepEqual((await fresh.send(`/media/restore/${id}?brief=1`)).body, { status: 'copying' })
  const { files } = (await fresh.send(`/media/restore/${id}`)).body as { files: MediaRestoreFile[] }
  assert.deepEqual(files.map((f) => f.name), ['film.mp4', 'paper.pdf', 'song.mp3', 'two ü "x".jpg', 'one.jpg'])
  assert.deepEqual(Object.keys(files[0]).sort(), ['capturedAt', 'category', 'id', 'name', 'path', 'sha256', 'size'])

  // Three files and their reports at the same time, as the Android app does.
  const sources = new Map([big, one, two, song, paper].map((f) => [hash(f.data), f]))
  const prints = new Map<string, string>()
  const queue = [...files]
  await Promise.all([1, 2, 3].map(async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      const got = await get(fresh, `/media/restore/${id}/files/${f.id}`)
      assert.equal(got.status, 200)
      assert.equal(got.headers.etag, `"${f.sha256}"`)
      assert.equal(hash(got.data), f.sha256)
      const answers = await Promise.all([report(fresh, id, f.id, 'saved'), report(fresh, id, f.id, 'saved')])
      assert.equal(answers[0].body.fingerprint, sources.get(f.sha256)!.item.id)
      assert.deepEqual(answers[0].body, answers[1].body)
      prints.set(f.sha256, answers[0].body.fingerprint)
    }
  }))
  assert.equal((await report(fresh, id, files[0].id, 'saved')).body.fingerprint, prints.get(files[0].sha256))
  assert.equal((await report(fresh, id, files[0].id, 'failed')).body.fingerprint, null)
  const done = await view(id)
  assert.deepEqual([done.filesDone, done.filesSkipped, done.filesFailed, done.bytesDone], [5, 0, 0, done.bytesTotal])

  assert.equal((await fresh.send(`/media/restore/${id}/finish`, 'POST', {})).status, 200)
  assert.equal((await view(id)).status, 'completed')
  const ids = [...prints.values()]
  assert.deepEqual((await fresh.send('/ledger/check', 'POST', { ids })).body.verified, ids)

  const state = await app.state()
  assert.deepEqual(state.library, before, 'one file for two phones counts once')
  assert.equal(state.devices.find((d) => d.id === fresh.id)!.files, 5)
  assert.equal((await gallery()).items.length, 5)
  assert.equal((await gallery(`?device=${fresh.id}`)).items.length, 5)
  assert.deepEqual((await gallery(`?device=${fresh.id}`)).items.map((i) => i.deviceName), Array(5).fill('New phone'))
})

test('a broken download goes on where it stopped', async () => {
  const { id, files } = await approved(other, { deviceId: old.id, categories: ['video'] })
  assert.equal(files.length, 1)
  const path = `/media/restore/${id}/files/${files[0].id}`
  const start = await get(other, path, {}, 700_000)
  assert.ok(start.data.length < big.data.length)
  const rest = await get(other, path, { Range: `bytes=${start.data.length}-` })
  assert.equal(rest.status, 206)
  assert.equal(rest.headers['content-range'], `bytes ${start.data.length}-${big.data.length - 1}/${big.data.length}`)
  assert.equal(Number(rest.headers['content-length']), rest.data.length)
  assert.equal(hash(Buffer.concat([start.data, rest.data])), hash(big.data))

  const range = async (value: string) => {
    const { status, data, headers } = await get(other, path, { Range: value })
    return [status, data.length, headers['content-range']]
  }
  const size = big.data.length
  assert.deepEqual(await range(`bytes=${size}-`), [416, 0, `bytes */${size}`])
  assert.deepEqual(await range('bytes=10-19'), [206, 10, `bytes 10-19/${size}`])
  assert.deepEqual(await range('bytes=-5'), [206, 5, `bytes ${size - 5}-${size - 1}/${size}`])
  assert.deepEqual(await range('bytes=0-1,5-6'), [200, size, undefined])
  assert.equal((await get(other, path, { Range: 'bytes=5-', 'If-Range': '"else"' })).status, 200)
  assert.ok((await view(id)).bytesDone <= size)
  await other.send(`/media/restore/${id}/finish`, 'POST', { cancelled: true })
  assert.equal((await view(id)).status, 'cancelled')
})

test('a phone only reaches files of its own approved restore', async () => {
  const waiting = await ask(other)
  const all = (await gallery()).items
  assert.equal((await get(other, `/media/restore/${waiting}/files/${all[0].id}`)).status, 409)
  assert.equal((await report(other, waiting, all[0].id, 'saved')).status, 404)
  await app.admin(`/media-restores/${waiting}/approve`, 'POST', { deviceId: old.id, categories: [], files: [all.find((i) => i.name === 'one.jpg')!.id] })
  const { files } = (await other.send(`/media/restore/${waiting}`)).body
  assert.deepEqual(files.map((f: MediaRestoreFile) => f.name), ['one.jpg'])
  const film = all.find((i) => i.name === 'film.mp4')!
  assert.equal((await get(other, `/media/restore/${waiting}/files/${film.id}`)).status, 404)
  assert.equal((await report(other, waiting, film.id, 'saved')).status, 404)
  assert.deepEqual((await other.send('/ledger/check', 'POST', { ids: [big.item.id] })).body.verified, [])

  for (const [path, method, body] of [['', 'GET'], [`/files/${files[0].id}`, 'GET'], ['/report', 'POST', { fileId: files[0].id, result: 'saved' }], ['/finish', 'POST', {}]] as const) {
    assert.equal((await fresh.send(`/media/restore/${waiting}${path}`, method, body)).body.code, 'no_restore', path)
  }
  assert.equal((await call(`${app.lan}/v1/media/restore/${waiting}`)).status, 401)
  assert.equal((await app.admin(`/media-restores/${waiting}/cancel`)).status, 200)
})

test('invalid choices send nothing', async () => {
  const id = await ask(other)
  const bad = [{}, { deviceId: old.id, categories: [] }, { deviceId: old.id, categories: ['contact'] }, { deviceId: old.id, categories: ['photo'], from: 'x' },
    { deviceId: old.id, categories: ['photo'], files: [] }, { files: ['1'] }]
  for (const choice of bad) assert.equal((await app.admin(`/media-restores/${id}/approve`, 'POST', choice)).status, 400, JSON.stringify(choice))
  assert.equal((await app.admin(`/media-restores/${id}/approve`, 'POST', { deviceId: old.id, categories: ['photo'], to: 5 })).body.code, 'no_files')
  assert.deepEqual((await other.send(`/media/restore/${id}`)).body, { status: 'waiting' })
  assert.equal((await app.admin(`/media-restores/${id}/decline`)).status, 200)
  assert.deepEqual((await other.send(`/media/restore/${id}`)).body, { status: 'declined' })
  assert.equal((await app.admin(`/media-restores/${id}/approve`, 'POST', everything())).status, 409)
})

test('stopping on the PC ends the download, and a new request replaces the old one', async () => {
  const first = await approved(other, everything())
  const film = first.files.find((f) => f.name === 'film.mp4')!
  await app.admin('/settings', 'PUT', { limitMBps: 1 })
  const open = get(other, `/media/restore/${first.id}/files/${film.id}`).then(() => 'complete', () => 'broken')
  await new Promise((done) => setTimeout(done, 400))
  await app.admin(`/media-restores/${first.id}/cancel`)
  assert.equal(await open, 'broken')
  await app.admin('/settings', 'PUT', { limitMBps: 0 })
  assert.deepEqual((await other.send(`/media/restore/${first.id}`)).body, { status: 'cancelled' })
  assert.equal((await get(other, `/media/restore/${first.id}/files/${film.id}`)).status, 409)

  const second = await approved(other, everything())
  const third = await ask(other)
  assert.equal((await other.send(`/media/restore/${second.id}`)).status, 404)
  assert.equal((await other.send(`/media/restore/${third}`)).status, 200)
  await other.send(`/media/restore/${third}/finish`, 'POST', { cancelled: true })
})

test('requests end when the phone is silent', async (t) => {
  const waiting = await ask(other)
  later(t, 16_000)
  assert.equal(await view(waiting), undefined)
  assert.equal((await other.send(`/media/restore/${waiting}`)).body.code, 'no_restore')
  t.mock.restoreAll()

  const copying = await approved(other, everything())
  later(t, 4 * 60_000)
  assert.equal((await view(copying.id)).status, 'copying')
  assert.equal((await other.send(`/media/restore/${copying.id}?brief=1`)).body.status, 'copying')
  t.mock.restoreAll()
  later(t, 8 * 60_000)
  assert.equal((await view(copying.id)).status, 'copying', 'a short poll is a sign of life')
  t.mock.restoreAll()
  later(t, 9 * 60_000 + 5000)
  assert.equal((await view(copying.id)).status, 'interrupted')
  t.mock.restoreAll()
  later(t, 9 * 60_000 + 25_000)
  assert.equal(await view(copying.id), undefined)
})

test('a file that the phone already had is only linked to a copy that is intact', async () => {
  const { id, files } = await approved(other, everything())
  const [film, , , second, first] = files
  assert.equal((await report(other, id, first.id, 'skipped')).body.fingerprint, one.item.id)
  const path = join(app.root, 'Old phone', '1970', '01', readdirSync(join(app.root, 'Old phone', '1970', '01')).find((f) => f.startsWith('two'))!)
  const good = readFileSync(path)
  const damaged = Buffer.from(good)
  damaged[100_000] ^= 1
  writeFileSync(path, damaged)
  assert.equal((await report(other, id, second.id, 'skipped')).body.fingerprint, null)
  writeFileSync(path, good.subarray(1))
  assert.equal((await get(other, `/media/restore/${id}/files/${second.id}`)).status, 404)
  assert.equal((await report(other, id, second.id, 'saved')).body.fingerprint, null)
  assert.deepEqual((await other.send('/ledger/check', 'POST', { ids: [two.item.id] })).body.verified, [])
  writeFileSync(path, good)
  assert.equal((await report(other, id, second.id, 'saved')).body.fingerprint, two.item.id, 'a later try works')
  await report(other, id, film.id, 'failed')
  await report(other, id, film.id, 'failed')
  const now = await view(id)
  assert.deepEqual([now.filesDone, now.filesSkipped, now.filesFailed, now.bytesDone], [0, 2, 1, 304_000])
  await other.send(`/media/restore/${id}/finish`, 'POST', {})
  assert.equal((await view(id)).filesFailed, 3)
})

test('the phone that made the backup gets its own files back, also without their position', async () => {
  await app.admin('/settings', 'PUT', { stripGps: true })
  const place = file('place.jpg', photo(1, THUMB), { capturedAt: 9000 })
  await backUp(old, [place])
  await app.admin('/settings', 'PUT', { stripGps: false })
  const library = (await app.state()).library
  const { id, files } = await approved(old, { deviceId: old.id, categories: ['photo'], from: 9000 })
  assert.equal(files.length, 1)
  const { data } = await get(old, `/media/restore/${id}/files/${files[0].id}`)
  assert.equal(hash(data), files[0].sha256)
  assert.notEqual(hash(data), hash(place.data))
  const { body } = await report(old, id, files[0].id, 'saved')
  assert.equal(body.fingerprint, fingerprint(data))
  assert.notEqual(body.fingerprint, place.item.id)
  const ids = [body.fingerprint, place.item.id]
  assert.deepEqual((await old.send('/ledger/check', 'POST', { ids })).body.verified, ids)
  assert.deepEqual((await app.state()).library, library)
  await old.send(`/media/restore/${id}/finish`, 'POST', {})
  // Both rows stand for one file, so the next restore has it once.
  const again = await approved(old, { deviceId: old.id, categories: ['photo'], from: 9000 })
  assert.equal(again.files.length, 1)
  await old.send(`/media/restore/${again.id}/finish`, 'POST', { cancelled: true })
})

test('files of a phone that was unpaired can still be restored', async () => {
  const gone = await pair('Lost phone')
  await backUp(gone, [file('lost.jpg', randomBytes(700))])
  await app.admin(`/devices/${gone.id}`, 'DELETE')
  const { id, files } = await approved(other, { deviceId: gone.id, categories: ['photo'] })
  assert.deepEqual(files.map((f) => f.name), ['lost.jpg'])
  await app.admin(`/devices/${other.id}`, 'DELETE')
  assert.equal(await view(id), undefined)
  other = await pair('Third phone')
})

test('gallery pages are complete when many files have the same time', async () => {
  const same = Array.from({ length: 23 }, (_, i) => file(`same${i}.png`, randomBytes(50 + i), { path: `Pictures/Same/100%_${i}.png`, capturedAt: 777 }))
  await backUp(old, same)
  const seen: GalleryItem[] = []
  let next: string | null = ''
  while (next !== null) {
    const page: GalleryPage = await gallery(`?limit=5&after=${next}`)
    assert.ok(page.items.length <= 5)
    seen.push(...page.items)
    next = page.next
  }
  assert.equal(new Set(seen.map((i) => i.id)).size, seen.length)
  assert.deepEqual(seen.map((i) => i.id), (await gallery('?limit=500')).items.map((i) => i.id))
  assert.deepEqual(seen.map((i) => i.capturedAt), seen.map((i) => i.capturedAt).sort((a, b) => b - a))
  assert.ok(!seen.some((i) => i.category === 'contact'))
  assert.equal((await gallery('?album=Same&limit=500')).items.length, 23)
  assert.equal((await gallery('?album=ame&limit=500')).items.length, 0)
  assert.equal((await gallery('?q=100%25_1&limit=500')).items.length, 11)
  assert.equal((await gallery('?category=video')).items.length, 1)
  assert.equal((await gallery('?category=contact')).items.length, 0)
  assert.equal((await app.admin('/gallery?after=x', 'GET')).status, 400)
  assert.equal((await app.admin('/gallery?month=2020-13', 'GET')).status, 400)

  const filters = (await app.admin('/gallery/filters', 'GET')).body as GalleryFilters
  assert.ok(filters.albums.includes('Same') && filters.albums.includes('Camera'))
  assert.ok(filters.devices.some((d) => d.name === 'Lost phone'))
  let total = 0
  for (const { month, count } of filters.months) {
    assert.equal((await gallery(`?month=${month}&limit=500`)).items.length, count, month)
    total += count
  }
  assert.equal(total, seen.length)
})

test('files that could run scripts are never shown inside the console', async () => {
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), randomBytes(50)])
  const files = [
    file('page.jpg', Buffer.from('<html><script>alert(1)</script></html>')),
    file('drawing.jpg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>')),
    file('real.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" id="2"/>')),
    file('page.html', Buffer.from('<script>alert(2)</script>'), { category: 'document', path: 'Documents/page.html' }),
    file('doc.pdf', Buffer.from('%PDF-1.7 x'), { category: 'document', path: 'Documents/doc.pdf' }),
    file('Bild "ä" 漢.jpg', png),
  ]
  await backUp(old, files)
  const items = (await gallery('?limit=500')).items
  const show = (name: string, more = '', headers = {}) => raw(`${app.console}/admin/files/${items.find((i) => i.name === name)!.id}/content${more}`, headers)
  for (const f of files.slice(0, 5)) {
    const { status, headers, data } = await show(f.item.name)
    assert.equal(status, 200)
    assert.equal(headers['content-type'], 'application/octet-stream', f.item.name)
    assert.match(headers['content-disposition'], /^attachment;/)
    assert.equal(headers['x-content-type-options'], 'nosniff')
    assert.match(headers['content-security-policy'], /default-src 'self'/)
    assert.deepEqual(data, f.data)
  }
  const real = await show('Bild "ä" 漢.jpg')
  assert.equal(real.headers['content-type'], 'image/png', 'the bytes decide, not the name')
  assert.equal(real.headers['content-disposition'], `inline; filename="Bild _ _.jpg"; filename*=UTF-8''Bild%20%C3%A4%20%E6%BC%A2.jpg`)
  assert.equal((await show('Bild "ä" 漢.jpg', '', { 'If-None-Match': real.headers.etag })).status, 304)
  const saved = await show('Bild "ä" 漢.jpg', '?download=1')
  assert.equal(saved.headers['content-type'], 'application/octet-stream')
  assert.match(saved.headers['content-disposition'], /^attachment;/)
  const seek = await show('film.mp4', '', { Range: 'bytes=100-199' })
  assert.deepEqual([seek.status, seek.headers['content-type']], [206, 'video/mp4'])
  assert.deepEqual(seek.data, big.data.subarray(100, 200))
  assert.equal(items.find((i) => i.name === 'film.mp4')!.viewable, true)
  assert.equal(items.find((i) => i.name === 'doc.pdf')!.viewable, false)
})

test('the gallery is only for the console', async () => {
  const [first] = (await gallery()).items
  for (const path of ['/gallery', '/gallery/filters', `/files/${first.id}/content`, `/files/${first.id}/thumb`]) {
    assert.equal((await raw(`${app.console}/admin${path}`, { Host: 'evil.example' })).status, 403)
    assert.equal((await raw(`${app.console}/admin${path}`, { Origin: 'http://evil.example' })).status, 403)
    assert.equal((await raw(`${app.lan}/admin${path}`)).status, 404)
  }
  const put = await call(`${app.console}/admin/files/${first.id}/thumb`, 'PUT', THUMB, { 'Content-Type': 'image/jpeg' })
  assert.equal(put.status, 403, 'changes need an origin')
})

test('small pictures come from the photo or from the browser', async () => {
  const files = [
    file('upright.jpg', photo(1, THUMB)),
    file('turned.jpg', photo(6, THUMB)),
    file('none.jpg', photo(1, null)),
    file('apple.heic', heic(6, THUMB)),
    file('broken.heic', heic(1, THUMB).subarray(0, 300)),
  ]
  await backUp(old, files)
  const { items } = await gallery('?limit=500')
  const url = (name: string) => `${app.console}/admin/files/${items.find((i) => i.name === name)!.id}/thumb`
  const upright = await raw(url('upright.jpg'))
  assert.deepEqual([upright.status, upright.headers['content-type']], [200, 'image/jpeg'])
  assert.deepEqual(upright.data, THUMB)
  assert.equal(items.find((i) => i.name === 'apple.heic')!.viewable, false)
  const turned = (await raw(url('apple.heic'))).data
  assert.equal(turned.indexOf(THUMB.subarray(2)), 38)
  assert.equal(turned.readUInt16LE(30), 6)
  for (const name of ['turned.jpg', 'none.jpg', 'broken.heic', 'film.mp4']) {
    const { status, data } = await raw(url(name))
    assert.deepEqual([status, JSON.parse(data.toString()).code], [404, 'no_thumb'], name)
  }

  const put = (body: Buffer, type: string) => call(url('turned.jpg'), 'PUT', body, { 'Content-Type': type, Origin: app.console })
  const webp = Buffer.concat([Buffer.from('RIFF\x10\0\0\0WEBP', 'latin1'), randomBytes(90)])
  assert.equal((await put(webp, 'image/svg+xml')).status, 415)
  assert.equal((await put(webp, 'image/jpeg')).status, 400)
  assert.equal((await put(Buffer.from('<svg/>'), 'image/webp')).status, 400)
  assert.equal((await put(Buffer.concat([webp, Buffer.alloc(200_000)]), 'image/webp')).status, 413)
  assert.equal((await put(webp, 'image/webp')).status, 200)
  const stored = await raw(url('turned.jpg'))
  assert.equal(stored.headers['content-type'], 'image/webp')
  assert.deepEqual(stored.data, webp)
  const folder = join(app.root, '..', 'data', 'thumbs', hash(files[1].data).slice(0, 2))
  assert.deepEqual(readdirSync(folder), [hash(files[1].data)])
})

test('a file that is gone from the PC is not offered', async () => {
  const data = randomBytes(640)
  await backUp(old, [file('gone.jpg', data, { path: 'DCIM/Gone/gone.jpg', capturedAt: 50 }), file('stays.jpg', randomBytes(641), { capturedAt: 50 })])
  const folder = join(app.root, 'Old phone', '1970', '01')
  assert.ok(statSync(join(folder, 'gone.jpg')).isFile())
  renameSync(join(folder, 'gone.jpg'), join(app.root, 'moved.jpg'))
  const { id, files } = await approved(old, { deviceId: old.id, categories: ['photo'], from: 50, to: 50 })
  assert.deepEqual(files.map((f) => f.name), ['stays.jpg'])
  rmSync(join(folder, 'stays.jpg'))
  assert.equal((await get(old, `/media/restore/${id}/files/${files[0].id}`)).status, 404)
  assert.equal((await report(old, id, files[0].id, 'saved')).body.fingerprint, null)
  await old.send(`/media/restore/${id}/finish`, 'POST', {})
})

test('nothing is offered while the backup drive is missing', async () => {
  // Windows refuses to rename the folder while something in it is still open, so this also finds forgotten files.
  renameSync(app.root, `${app.root}-away`)
  try {
    assert.equal((await fresh.send('/media/restore', 'POST', {})).body.code, 'no_backup')
  } finally {
    renameSync(`${app.root}-away`, app.root)
  }
  const { files } = await approved(fresh, { deviceId: old.id, categories: ['video'] })
  assert.equal(files.length, 1)
})
