import assert from 'node:assert/strict'
import { randomBytes, webcrypto } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { X509Certificate } from 'node:crypto'
import { connect } from 'node:tls'
import { request } from 'node:https'
import { after, before, test } from 'node:test'
import { CHUNK_SIZE, caProofText, receiptText } from '../shared/protocol.ts'
import { safeSegment } from '../server/files.ts'
import { Phone, call, hash, item, startApp } from './client.ts'

let app: Awaited<ReturnType<typeof startApp>>
let phone: Phone

before(async () => {
  app = await startApp(48310)
  phone = new Phone(app)
})
after(() => app.close())

test('pairing shows the same code on both sides and needs approval', async () => {
  const { pairId, code, commitmentHolds } = await phone.pair('Pixel 9')
  assert.ok(commitmentHolds)
  assert.equal((await app.state()).pairing[0].code, code)
  assert.equal((await phone.signIn()).status, 403)
  await app.admin(`/pairing/${pairId}/approve`)
  assert.equal((await phone.signIn()).status, 200)
})

test('the certificate chains to the installable CA', async () => {
  const ca = (await call(`${app.lanHttp}/ca.crt`)).body as string
  const authorized = await new Promise((done, fail) => {
    const socket = connect({ port: 48310, host: '127.0.0.2', ca }, () => {
      done(socket.authorized)
      socket.destroy()
    })
    socket.on('error', fail)
  })
  assert.equal(authorized, true)
})

test('the signing key vouches for the certificate', async () => {
  const ca = new X509Certificate((await call(`${app.lanHttp}/ca.crt`)).body)
  const start = (await call(`${app.lan}/v1/pair/start`, 'POST', { name: 'x', publicKey: 'x' })).body
  const key = await webcrypto.subtle.importKey('spki', Buffer.from(start.serverKey, 'base64'), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
  const proof = Buffer.from(start.caProof, 'base64')
  assert.ok(await webcrypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, proof, Buffer.from(caProofText(ca.fingerprint256))))
})

test('plain HTTP offers no API', async () => {
  assert.equal((await call(`${app.lanHttp}/v1/hello`)).status, 404)
  assert.equal((await call(`${app.lan}/admin/files`)).status, 404)
})

test('nothing is written before the PC accepts', async () => {
  const data = randomBytes(5000)
  const file = item('early.jpg', data)
  const { body } = await phone.send('/sync/request', 'POST', { items: [file] })
  assert.equal((await phone.chunk(body.requestId, file.id, 0, data, hash(data))).status, 409)
  assert.equal(existsSync(join(app.root, 'Pixel 9')), false)
  await app.admin(`/syncs/${body.requestId}/decline`)
  assert.equal((await phone.send(`/sync/request/${body.requestId}`)).body.status, 'declined')
})

test('a transfer resumes, verifies and returns a signed receipt', async () => {
  const data = randomBytes(CHUNK_SIZE + 700_000)
  const file = item('holiday.mp4', data, 'video')
  const first = await phone.approved([file])
  assert.deepEqual((await phone.send('/sync/manifest', 'POST', first)).body.missing, [file.id])
  assert.equal((await phone.send('/sync/manifest', 'POST', first)).status, 403, 'token is single use')
  await phone.chunk(first.sessionId, file.id, 0, data.subarray(0, CHUNK_SIZE))

  await app.restart()
  await phone.signIn()
  const second = await phone.approved([file])
  const plan = await phone.send('/sync/manifest', 'POST', second)
  assert.equal(plan.body.resume[file.id], CHUNK_SIZE)
  assert.equal((await phone.chunk(second.sessionId, file.id, 0, data.subarray(0, 10))).body.offset, CHUNK_SIZE)

  const done = await phone.chunk(second.sessionId, file.id, CHUNK_SIZE, data.subarray(CHUNK_SIZE), hash(data))
  const { signature, ...receipt } = done.body.receipt
  assert.equal(receipt.sha256, hash(data))
  const start = await call(`${app.lan}/v1/pair/start`, 'POST', { name: 'x', publicKey: 'x' })
  const key = await webcrypto.subtle.importKey('spki', Buffer.from(start.body.serverKey, 'base64'), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
  assert.ok(
    await webcrypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, Buffer.from(signature, 'base64'), Buffer.from(receiptText(phone.id, receipt))),
  )
  await phone.send('/sync/complete', 'POST', { sessionId: second.sessionId })
  const saved = join(app.root, 'Pixel 9', '2026', '05', 'holiday.mp4')
  assert.equal(hash(readFileSync(saved)), hash(data))
  assert.equal(statSync(saved).mtime.getMonth(), 4)
})

test('a renamed file is recognised and a deleted copy is offered again', async () => {
  const data = readFileSync(join(app.root, 'Pixel 9', '2026', '05', 'holiday.mp4'))
  const renamed = item('renamed.mp4', data, 'video', 'Movies/renamed.mp4')
  assert.deepEqual((await phone.send('/ledger/check', 'POST', { ids: [renamed.id] })).body.verified, [renamed.id])
  rmSync(join(app.root, 'Pixel 9', '2026', '05', 'holiday.mp4'))
  assert.deepEqual((await phone.send('/ledger/check', 'POST', { ids: [renamed.id] })).body.verified, [])
})

test('a returning phone takes over from a stalled upload', async () => {
  const data = randomBytes(2_000_000)
  const file = item('stalled.mp4', data, 'video')
  const session = await phone.approved([file])
  await phone.send('/sync/manifest', 'POST', session)
  const stalled = request(`${app.lan}/v1/sync/blob/${file.id}`, {
    method: 'PUT',
    agent: false,
    rejectUnauthorized: false,
    headers: { Authorization: `Bearer ${phone.token}`, 'X-Session': session.sessionId, 'X-Chunk-Offset': 0, 'Content-Length': data.length },
  })
  stalled.on('error', () => {})
  stalled.write(data.subarray(0, 900_000))
  await new Promise((r) => setTimeout(r, 300))
  const state = await phone.send(`/sync/blob/${file.id}`, 'GET', undefined, { 'X-Session': session.sessionId })
  assert.deepEqual(state.body, { offset: 0 })
  assert.equal((await phone.chunk(session.sessionId, file.id, 0, data, hash(data))).status, 200)
  stalled.destroy()
})

test('the speed limit is met, not undershot', async () => {
  const data = randomBytes(6_000_000)
  const file = item('limited.mp4', data, 'video')
  const session = await phone.approved([file])
  await phone.send('/sync/manifest', 'POST', session)
  await app.admin('/settings', 'PUT', { limitMBps: 4 })
  const started = Date.now()
  await phone.chunk(session.sessionId, file.id, 0, data.subarray(0, 4_000_000))
  const seconds = (Date.now() - started) / 1000
  await app.admin('/settings', 'PUT', { limitMBps: 0 })
  await phone.chunk(session.sessionId, file.id, 4_000_000, data.subarray(4_000_000), hash(data))
  assert.ok(seconds > 0.7 && seconds < 1.6, `4 MB at 4 MB/s took ${seconds}s`)
})

test('corrupt data is discarded and logged', async () => {
  const data = randomBytes(9000)
  const file = item('broken.jpg', data)
  const session = await phone.approved([file])
  await phone.send('/sync/manifest', 'POST', session)
  const bad = Buffer.from(data)
  bad[4000] ^= 1
  assert.equal((await phone.chunk(session.sessionId, file.id, 0, bad, hash(data))).status, 422)
  assert.deepEqual(readdirSync(join(app.root, '.localsync_tmp')), [])
  assert.equal((await app.admin('/files?q=broken', 'GET')).body.rows[0].status, 'failed')
  assert.equal((await phone.chunk(session.sessionId, file.id, 0, data, hash(data))).status, 200, 'a retry can succeed')
})

test('hostile names stay inside the backup folder', async () => {
  const data = randomBytes(300)
  const file = item('../../../evil?.jpg', data, 'photo', '../../..\\evil/../x')
  await app.admin('/settings', 'PUT', { template: 'album' })
  const session = await phone.approved([file])
  await phone.send('/sync/manifest', 'POST', session)
  assert.equal((await phone.chunk(session.sessionId, file.id, 0, data, hash(data))).status, 200)
  const row = (await app.admin('/files?q=evil', 'GET')).body.rows[0]
  assert.match(row.relativePath, /^Pixel 9[\\/]/)
  assert.ok(existsSync(join(app.root, row.relativePath)))
  await app.admin('/settings', 'PUT', { template: 'year-month' })
  assert.equal(safeSegment('con.jpg'), '_con.jpg')
  assert.equal(safeSegment('..'), 'file')
  assert.equal(safeSegment('a\0b<c>.jpg. '), 'abc.jpg')
})

test('contacts get single files and a dated snapshot', async () => {
  const cards = ['Ada', 'Grace'].map((n) => Buffer.from(`BEGIN:VCARD\r\nVERSION:4.0\r\nFN:${n}\r\nEND:VCARD\r\n`))
  const items = cards.map((c, i) => item(`${i}.vcf`, c, 'contact'))
  const session = await phone.approved(items)
  await phone.send('/sync/manifest', 'POST', session)
  for (const [i, c] of cards.entries()) await phone.chunk(session.sessionId, items[i].id, 0, c, hash(c))
  await phone.send('/sync/complete', 'POST', { sessionId: session.sessionId })
  const folder = join(app.root, 'Pixel 9')
  const snapshot = readdirSync(folder).find((f) => /^contacts_\d{4}-\d\d-\d\d\.vcf$/.test(f))!
  assert.match(readFileSync(join(folder, snapshot), 'utf8'), /Ada[\s\S]*Grace/)
  assert.equal(readdirSync(join(folder, 'Contacts')).length, 2)
})

test('photos are sorted by the date in their EXIF data', async () => {
  const tiff = Buffer.alloc(64)
  tiff.write('II*\0', 0, 'latin1')
  tiff.writeUInt32LE(8, 4)
  tiff.writeUInt16LE(1, 8)
  tiff.writeUInt16LE(0x8769, 10)
  tiff.writeUInt16LE(4, 12)
  tiff.writeUInt32LE(1, 14)
  tiff.writeUInt32LE(26, 18)
  tiff.writeUInt16LE(1, 26)
  tiff.writeUInt16LE(0x9003, 28)
  tiff.writeUInt16LE(2, 30)
  tiff.writeUInt32LE(20, 32)
  tiff.writeUInt32LE(44, 36)
  tiff.write('2019:08:03 10:20:30', 44, 'latin1')
  const data = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 72]), Buffer.from('Exif\0\0', 'latin1'), tiff, Buffer.from([0xff, 0xda, 0, 2]), randomBytes(200)])
  const file = item('old.jpg', data)
  const session = await phone.approved([file])
  await phone.send('/sync/manifest', 'POST', session)
  await phone.chunk(session.sessionId, file.id, 0, data, hash(data))
  assert.ok(existsSync(join(app.root, 'Pixel 9', '2019', '08', 'old.jpg')))
})

test('the location can be removed from JPEG photos', async () => {
  const tiff = Buffer.alloc(80)
  tiff.write('II*\0', 0, 'latin1')
  tiff.writeUInt32LE(8, 4)
  tiff.writeUInt16LE(1, 8)
  tiff.writeUInt16LE(0x8825, 10)
  tiff.writeUInt16LE(4, 12)
  tiff.writeUInt32LE(1, 14)
  tiff.writeUInt32LE(26, 18)
  tiff.writeUInt16LE(1, 26)
  tiff.writeUInt16LE(2, 28)
  tiff.writeUInt16LE(5, 30)
  tiff.writeUInt32LE(3, 32)
  tiff.writeUInt32LE(44, 36)
  tiff.fill(0x37, 44, 68)
  const head = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 88])
  const data = Buffer.concat([head, Buffer.from('Exif\0\0', 'latin1'), tiff, Buffer.from([0xff, 0xda, 0, 2]), randomBytes(400)])
  await app.admin('/settings', 'PUT', { stripGps: true })
  const file = item('gps.jpg', data)
  const session = await phone.approved([file])
  await phone.send('/sync/manifest', 'POST', session)
  assert.equal((await phone.chunk(session.sessionId, file.id, 0, data, hash(data))).status, 200)
  await app.admin('/settings', 'PUT', { stripGps: false })
  const row = (await app.admin('/files?q=gps.jpg', 'GET')).body.rows[0]
  const saved = readFileSync(join(app.root, row.relativePath))
  assert.equal(saved.length, data.length)
  assert.equal(saved.includes(Buffer.alloc(8, 0x37)), false)
  assert.deepEqual(saved.subarray(-400), data.subarray(-400))
  assert.equal((await app.admin(`/files/${row.id}/verify`)).body.status, 'verified')
  writeFileSync(join(app.root, row.relativePath), 'changed')
  assert.equal((await app.admin(`/files/${row.id}/verify`)).body.status, 'failed')
})

test('a sync that does not fit cannot be accepted', async () => {
  const file = { ...item('huge.mp4', randomBytes(10), 'video'), size: 2 ** 52 }
  const { body } = await phone.send('/sync/request', 'POST', { items: [file] })
  assert.equal((await app.state()).syncs[0].canAccept, false)
  assert.equal((await app.admin(`/syncs/${body.requestId}/accept`)).status, 409)
})

test('the console rejects other origins and rebinding', async () => {
  const url = `${app.console}/admin/settings`
  assert.equal((await call(url, 'PUT', { limitMBps: 1 }, { Origin: 'https://example.com' })).status, 403)
  assert.equal((await call(url, 'PUT', { limitMBps: 1 })).status, 403)
  assert.equal((await call(`${app.console}/admin/files`, 'GET', undefined, { Host: 'evil.test:48311' })).status, 403)
})

test('exports neutralise spreadsheet formulas', async () => {
  const data = randomBytes(50)
  const file = item('=cmd.jpg', data, 'photo', '=HYPERLINK("x")')
  const session = await phone.approved([file])
  await phone.send('/sync/manifest', 'POST', session)
  await phone.chunk(session.sessionId, file.id, 0, data, hash(data))
  const csv = (await app.admin('/export.csv', 'GET')).body as string
  assert.ok(csv.includes(`"'=HYPERLINK(""x"")"`))
})

test('revoking a phone cuts it off at once', async () => {
  await app.admin(`/devices/${phone.id}`, 'DELETE')
  assert.notEqual((await phone.send('/status')).status, 200)
  assert.equal((await phone.signIn()).status, 403)
})
