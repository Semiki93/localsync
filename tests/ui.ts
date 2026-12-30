// Drives the built app end to end in Edge or Chrome: pair, request, accept, copy, verify. Run "npm run build" first.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type Page } from 'playwright-core'
import { Phone, call, hash, item, startApp } from './client.ts'
import type { Category, MediaRestoreFile } from '../shared/protocol.ts'

const shots = join(import.meta.dirname, '..', 'test-results')
mkdirSync(shots, { recursive: true })
let open = false
// Light and dark can run at the same time.
const app = await startApp(process.argv.includes('--dark') ? 48340 : 48320, undefined, undefined, {
  readFirewall: async () => ({ state: { network: 'Cafe', isPublic: true, open, blocked: false }, profile: 'Public' }),
  openFirewall: async () => {
    open = true
  },
})
const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : 'chrome' })
const problems: string[] = []

const watch = (page: Page, who: string) => {
  page.on('pageerror', (e) => problems.push(`${who}: ${e.message}`))
  page.on('console', (m) => m.type() === 'error' && problems.push(`${who}: ${m.text()} ${m.location().url}`))
}
const fits = async (page: Page, name: string) => {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  assert.ok(over <= 0, `${name} scrolls sideways by ${over}px`)
}

/** Backs up files from a second phone, without a browser. */
async function backUp(phone: Phone, files: { name: string; path: string; category: Category; data: Buffer; at: Date }[]) {
  const items = files.map((f) => ({ ...item(f.name, f.data, f.category, f.path), capturedAt: f.at.getTime() }))
  const session = await phone.approved(items)
  await phone.send('/sync/manifest', 'POST', session)
  for (const [i, f] of files.entries()) {
    const reply = await phone.chunk(session.sessionId, items[i].id, 0, f.data, hash(f.data))
    assert.ok(reply.body.receipt, `${f.name}: ${JSON.stringify(reply.body)}`)
  }
  await phone.send('/sync/complete', 'POST', { sessionId: session.sessionId })
  return items
}

/** One second of a quiet tone. */
function tone() {
  const samples = Buffer.alloc(16_000)
  for (let i = 0; i < 8000; i++) samples.writeInt16LE(Math.round(Math.sin(i / 3) * 2000), i * 2)
  const head = Buffer.alloc(44)
  head.write('RIFF')
  head.writeUInt32LE(36 + samples.length, 4)
  head.write('WAVEfmt ', 8)
  head.writeUInt32LE(16, 16)
  head.writeUInt16LE(1, 20)
  head.writeUInt16LE(1, 22)
  head.writeUInt32LE(8000, 24)
  head.writeUInt32LE(16_000, 28)
  head.writeUInt16LE(2, 32)
  head.writeUInt16LE(16, 34)
  head.write('data', 36)
  head.writeUInt32LE(samples.length, 40)
  return Buffer.concat([head, samples])
}

const until = async (check: () => Promise<boolean>, what: string, seconds = 20) => {
  for (let i = 0; i < seconds * 5; i++) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`Timed out: ${what}`)
}

try {
  const dark = process.argv.includes('--dark')
  const colorScheme = dark ? 'dark' : 'light'
  const suffix = dark ? '-dark' : ''
  const phoneContext = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 375, height: 780 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, colorScheme })
  const pcContext = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme })
  const phone = await phoneContext.newPage()
  const pc = await pcContext.newPage()
  watch(phone, 'phone')
  watch(pc, 'pc')
  const shot = async (page: Page, name: string) => {
    await page.waitForTimeout(700)
    await page.screenshot({ path: join(shots, `${name}${suffix}.png`) })
    await fits(page, name)
  }

  await phone.goto(app.lanHttp)
  await phone.getByText('Download certificate').waitFor()
  await shot(phone, 'setup')

  await pc.goto(app.console)
  await pc.getByAltText(/QR code/).waitFor()
  await pc.getByText('Windows Firewall is blocking phones.').waitFor()
  await shot(pc, 'pc-first-run')
  await pc.getByRole('button', { name: 'Allow phones' }).click()
  await pc.getByText('Windows Firewall is blocking phones.').waitFor({ state: 'detached' })

  await phone.goto(app.lan)
  await phone.getByLabel('Name of this phone').fill('Pixel 9')
  await shot(phone, 'phone-pair')
  await phone.getByRole('button', { name: 'Show pairing code' }).click()
  const code = await phone.locator('.code').getAttribute('aria-label')
  await pc.getByRole('button', { name: 'Codes match' }).waitFor()
  assert.equal(await pc.locator('.code').getAttribute('aria-label'), code)
  await shot(phone, 'phone-code')
  await shot(pc, 'pc-code')
  await pc.getByRole('button', { name: 'Codes match' }).click()

  const cta = phone.getByRole('button', { name: 'Request sync on PC' })
  await cta.waitFor()
  assert.ok(await cta.isDisabled())
  const picture = await pc.evaluate(async () => {
    const out: string[] = []
    const hues = [190, 28, 210, 95, 340, 45, 160, 12, 225]
    for (const h of hues) {
      const c = new OffscreenCanvas(640, 480)
      const x = c.getContext('2d')!
      const sky = x.createLinearGradient(0, 0, 0, 480)
      sky.addColorStop(0, `hsl(${h} 60% 45%)`)
      sky.addColorStop(1, `hsl(${h + 30} 70% 80%)`)
      x.fillStyle = sky
      x.fillRect(0, 0, 640, 480)
      x.fillStyle = `hsl(${h + 120} 30% 25%)`
      x.beginPath()
      x.moveTo(0, 480)
      x.lineTo(180 + h / 2, 210)
      x.lineTo(400, 380)
      x.lineTo(520, 280)
      x.lineTo(640, 480)
      x.fill()
      const bytes = new Uint8Array(await (await c.convertToBlob({ type: 'image/jpeg' })).arrayBuffer())
      out.push(btoa(String.fromCharCode(...bytes)))
    }
    return out
  })
  const photos = picture.map((p, i) => ({ name: `IMG_${2040 + i}.jpg`, mimeType: 'image/jpeg', buffer: Buffer.from(p, 'base64') }))
  const video = { name: 'VID_0001.mp4', mimeType: 'video/mp4', buffer: randomBytes(24 * 1024 * 1024) }
  await phone.locator('input[accept="image/*,video/*"]').setInputFiles([...photos, video])
  const vcf = ['Ada Lovelace', 'Grace Hopper', 'Zoë Kravitz'].map((n) => `BEGIN:VCARD\r\nVERSION:3.0\r\nFN:${n}\r\nTEL;TYPE=CELL:+1555010${n.length}\r\nEND:VCARD\r\n`).join('')
  await phone.locator('input[accept*=vcf]').setInputFiles({ name: 'contacts.vcf', mimeType: 'text/vcard', buffer: Buffer.from(vcf) })
  await phone.getByText('9 new').waitFor()
  await phone.getByText('3 new').waitFor()
  await shot(phone, 'phone-ready')

  await cta.click()
  await pc.getByRole('button', { name: 'Accept sync' }).waitFor()
  await phone.getByText('Accept the sync on your PC').waitFor()
  await shot(phone, 'phone-waiting')
  await pc.getByRole('button', { name: 'View items' }).click()
  await shot(pc, 'pc-request')
  await app.admin('/settings', 'PUT', { limitMBps: 4 })
  await pc.getByRole('button', { name: 'Accept sync' }).click()
  await phone.getByText('Copying to your PC').waitFor()
  await phone.waitForTimeout(1500)
  await shot(phone, 'phone-copying')
  await shot(pc, 'pc-copying')

  // A dropped connection must resume, not restart.
  await phoneContext.setOffline(true)
  await phone.getByText('Reconnecting to your PC').waitFor()
  await phoneContext.setOffline(false)
  await app.admin('/settings', 'PUT', { limitMBps: 0 })
  await phone.getByText('Backup complete').waitFor({ timeout: 30_000 })
  await shot(phone, 'phone-complete')
  await shot(pc, 'pc-complete')

  const saved = join(app.root, 'Pixel 9')
  const all = readdirSync(saved, { recursive: true }).map(String)
  const copy = all.find((f) => f.endsWith('VID_0001.mp4'))!
  assert.equal(hash(readFileSync(join(saved, copy))), hash(video.buffer))
  assert.equal(all.filter((f) => f.endsWith('.jpg')).length, 9)
  assert.ok(existsSync(join(saved, 'Contacts', 'Zoë Kravitz.vcf')))

  await phone.getByRole('button', { name: 'Done' }).click()
  await phone.getByText('All backed up').first().waitFor()
  assert.equal(await phone.getByText('All backed up').count(), 3)
  assert.ok(await cta.isDisabled())

  for (const tab of ['History', 'Settings']) {
    await phone.getByRole('link', { name: tab }).click()
    await shot(phone, `phone-${tab.toLowerCase()}`)
  }
  for (const tab of ['Overview', 'Activity', 'Devices', 'Settings']) {
    await pc.getByRole('link', { name: tab }).click()
    if (tab === 'Activity') await pc.getByRole('row').nth(5).waitFor()
    await shot(pc, `pc-${tab.toLowerCase()}`)
  }
  await pc.getByRole('button', { name: 'Change folder' }).click()
  await pc.getByRole('button', { name: 'Up one level' }).waitFor()
  await shot(pc, 'pc-folder')
  await pc.keyboard.press('Escape')
  await pc.setViewportSize({ width: 420, height: 800 })
  for (const tab of ['Overview', 'Activity']) {
    await pc.getByRole('link', { name: tab }).click()
    await shot(pc, `pc-narrow-${tab.toLowerCase()}`)
  }

  await pc.setViewportSize({ width: 1280, height: 860 })

  // Audio and documents from the web version.
  await phone.getByRole('link', { name: 'Backup' }).click()
  await phone.locator('input[accept="audio/*"]').setInputFiles({ name: 'Voice note.wav', mimeType: 'audio/wav', buffer: tone() })
  await phone.locator('input[accept*=".pdf"]').setInputFiles({ name: 'Rental contract.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 rental contract') })
  await phone.getByText('1 new').nth(1).waitFor()
  await shot(phone, 'phone-more-types')
  await cta.click()
  await pc.getByRole('button', { name: 'Accept sync' }).click()
  await phone.getByText('Backup complete').waitFor()
  await phone.getByRole('button', { name: 'Done' }).click()

  // A second phone brings older files, a video that really plays and a format that browsers cannot show.
  const clip = Buffer.from(
    await pc.evaluate(async () => {
      const canvas = document.createElement('canvas')
      canvas.width = 480
      canvas.height = 270
      const x = canvas.getContext('2d')!
      const recorder = new MediaRecorder(canvas.captureStream(25), { mimeType: 'video/webm' })
      const parts: Blob[] = []
      recorder.ondataavailable = (e) => parts.push(e.data)
      const stopped = new Promise((r) => (recorder.onstop = r))
      recorder.start()
      for (let i = 0; i < 45; i++) {
        x.fillStyle = `hsl(${180 + i * 3} 60% 45%)`
        x.fillRect(0, 0, 480, 270)
        x.fillStyle = '#ffd37a'
        x.fillRect(40 + i * 6, 95, 80, 80)
        await new Promise((r) => setTimeout(r, 40))
      }
      recorder.stop()
      await stopped
      const bytes = new Uint8Array(await new Blob(parts).arrayBuffer())
      return btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(''))
    }),
    'base64',
  )
  const galaxy = new Phone(app)
  const pairing = await galaxy.pair('Galaxy S24')
  await app.admin(`/pairing/${pairing.pairId}/approve`)
  await galaxy.signIn()
  const old = [1, 2, 3, 4, 5].map((n) => ({
    // Bytes after the end of a JPEG do not change the picture, but make it another file.
    name: `Lisbon ${n}.jpg`, path: `Pictures/Lisbon/Lisbon ${n}.jpg`, category: 'photo' as const,
    data: Buffer.concat([Buffer.from(picture[n], 'base64'), Buffer.from(`copy ${n}`)]), at: new Date(2025, 7, 10 + n, 15),
  }))
  await backUp(galaxy, [
    ...old,
    { name: 'Tram.webm', path: 'DCIM/Camera/Tram.webm', category: 'video', data: clip, at: new Date(2025, 7, 20, 9) },
    { name: 'IMG_0007.heic', path: 'DCIM/Camera/IMG_0007.heic', category: 'photo', data: randomBytes(90_000), at: new Date(2025, 7, 2, 9) },
    { name: 'Fado.wav', path: 'Music/Lisbon/Fado.wav', category: 'audio', data: Buffer.concat([tone(), randomBytes(8)]), at: new Date(2025, 7, 20, 22) },
    { name: 'Tickets.pdf', path: 'Documents/Travel/Tickets.pdf', category: 'document', data: Buffer.from('%PDF-1.4 tickets'), at: new Date(2025, 6, 30) },
  ])

  // Gallery: the browser makes the missing thumbnails and stores them.
  await pc.getByRole('link', { name: 'Gallery' }).click()
  await pc.getByRole('heading', { name: 'August 2025' }).waitFor()
  const loaded = () => pc.locator('.gallery-tile img').evaluateAll((list) => list.filter((i) => (i as HTMLImageElement).naturalWidth > 0).length)
  await until(async () => (await loaded()) === 15, '15 thumbnails')
  assert.equal(await pc.locator('.gallery-tile').count(), 21)
  await until(async () => (await pc.locator('.no-thumb').count()) === 6, 'placeholders for files without a picture')
  await shot(pc, 'pc-gallery')
  const first = await pc.getByRole('button', { name: /^Lisbon 1\.jpg/ }).getAttribute('data-id')
  assert.equal((await call(`${app.console}/admin/files/${first}/thumb`)).status, 200, 'the thumbnail was stored')

  await pc.getByRole('button', { name: /^Lisbon 5\.jpg/ }).click()
  const viewer = pc.getByRole('dialog', { name: 'File viewer' })
  await viewer.getByRole('heading', { name: 'Lisbon 5.jpg' }).waitFor()
  await viewer.getByRole('img', { name: 'Lisbon 5.jpg' }).waitFor()
  await viewer.getByRole('button', { name: 'Check copy' }).click()
  await viewer.getByText('The copy on this PC is intact').waitFor()
  await shot(pc, 'pc-viewer')
  await pc.keyboard.press('ArrowRight')
  await viewer.getByRole('heading', { name: 'Lisbon 4.jpg' }).waitFor()
  await viewer.getByRole('button', { name: 'Previous file' }).click()
  await pc.keyboard.press('ArrowLeft')
  await viewer.getByRole('heading', { name: 'Tram.webm' }).waitFor()
  await until(() => viewer.locator('video').evaluate((v) => (v as HTMLVideoElement).readyState >= 2), 'the video loads')
  await shot(pc, 'pc-viewer-video')
  await pc.setViewportSize({ width: 420, height: 800 })
  await shot(pc, 'pc-narrow-viewer')
  const download = pc.waitForEvent('download')
  await viewer.getByRole('link', { name: 'Download' }).click()
  assert.equal((await download).suggestedFilename(), 'Tram.webm')
  await pc.keyboard.press('Escape')
  await viewer.waitFor({ state: 'hidden' })
  await until(() => pc.evaluate(() => document.activeElement?.getAttribute('aria-label')?.startsWith('Tram.webm') ?? false), 'focus returns to the last file')
  await shot(pc, 'pc-narrow-gallery')
  await pc.setViewportSize({ width: 1280, height: 860 })

  await pc.getByLabel('Type').selectOption('audio')
  await pc.getByRole('button', { name: /^Voice note\.wav/ }).waitFor()
  await until(async () => (await pc.locator('.gallery-item').count()) === 2, 'two recordings')
  await shot(pc, 'pc-gallery-audio')
  await pc.getByRole('button', { name: /^Fado\.wav/ }).click()
  await until(() => viewer.locator('audio').evaluate((a) => (a as HTMLAudioElement).readyState >= 1), 'the recording loads')
  await shot(pc, 'pc-viewer-audio')
  await viewer.getByRole('button', { name: 'Close' }).click()
  await pc.getByLabel('Type').selectOption('')
  await pc.getByLabel('Phone').selectOption('Galaxy S24')
  await pc.getByLabel('Month').selectOption('2025-08')
  await pc.getByLabel('Search the gallery').fill('lisbon 3')
  await until(async () => (await pc.locator('.gallery-tile').count()) === 1, 'one file matches')

  // Thousands of files: only the ones near the window exist in the page.
  await pc.route('**/admin/gallery?*', (route) => {
    const after = Number(new URL(route.request().url()).searchParams.get('after') ?? 0)
    const items = Array.from({ length: 200 }, (_, i) => ({
      id: 1_000_000 + after + i, deviceName: 'Pixel 9', category: 'photo', name: `Made up ${after + i}.jpg`, album: 'Camera', size: 1000,
      capturedAt: new Date(2026, 5, 1).getTime() - (after + i) * 3_600_000, viewable: false,
    }))
    return route.fulfill({ json: { items, next: after < 9800 ? String(after + 200) : null } })
  })
  await pc.reload()
  await pc.getByRole('button', { name: /^Made up 0\.jpg/ }).waitFor()
  let end = false
  for (let i = 0; i < 400 && !end; i++) {
    await pc.evaluate(() => scrollTo(0, document.documentElement.scrollHeight))
    await pc.waitForTimeout(60)
    end = await pc.getByRole('button', { name: /^Made up 9999\.jpg/ }).isVisible()
  }
  assert.ok(end, 'scrolling reaches the last of 10,000 files')
  assert.ok((await pc.locator('.gallery-tile').count()) < 150, 'files far away are not in the page')
  await pc.unroute('**/admin/gallery?*')

  // Contact restore with single contacts left out.
  await galaxy.send('/contacts/restore', 'POST', {})
  await pc.getByRole('button', { name: 'A phone is waiting for an answer' }).click()
  await pc.getByRole('button', { name: 'Choose contacts' }).click()
  await pc.getByLabel('Choose Grace Hopper').click()
  await pc.getByText('2 contacts of 3 chosen.').waitFor()
  await shot(pc, 'pc-contacts')
  await pc.setViewportSize({ width: 420, height: 800 })
  await shot(pc, 'pc-narrow-contacts')
  await pc.setViewportSize({ width: 1280, height: 860 })
  await pc.getByRole('button', { name: 'Send 2 contacts' }).click()

  // Media restore to the second phone.
  const { restoreId } = (await galaxy.send('/media/restore', 'POST', {})).body
  const ask = pc.getByRole('region', { name: 'File restore request' })
  await ask.waitFor()
  await ask.getByLabel('Backup of').selectOption({ label: 'Pixel 9, 12 files' })
  await ask.getByText('12 files').last().waitFor()
  await ask.getByRole('checkbox', { name: /Videos/ }).uncheck()
  await ask.getByText('11 files', { exact: true }).waitFor()
  await ask.getByLabel('Only from certain dates').check()
  await pc.evaluate(() => scrollTo(0, 0))
  await shot(pc, 'pc-media-restore')
  await pc.setViewportSize({ width: 420, height: 800 })
  await shot(pc, 'pc-narrow-media-restore')
  await pc.setViewportSize({ width: 1280, height: 860 })
  await ask.getByRole('button', { name: 'Send files' }).click()
  await pc.getByText('Sending files to Galaxy S24').waitFor()
  const plan = (await galaxy.send(`/media/restore/${restoreId}`)).body as { status: string; files: MediaRestoreFile[] }
  assert.equal(plan.files.length, 11)
  for (const [i, f] of plan.files.entries()) {
    if (i > 1) await galaxy.send(`/media/restore/${restoreId}/files/${f.id}`)
    await galaxy.send(`/media/restore/${restoreId}/report`, 'POST', { fileId: f.id, result: i === 0 ? 'failed' : i === 1 ? 'skipped' : 'saved' })
    if (i === 5) await shot(pc, 'pc-media-copying')
  }
  await galaxy.send(`/media/restore/${restoreId}/finish`, 'POST', {})
  await pc.getByRole('link', { name: 'Overview' }).click()
  await pc.getByText('Restore for Galaxy S24 finished').waitFor()
  await shot(pc, 'pc-media-done')

  // Second copy, and a check that finds a damaged file.
  await pc.getByRole('link', { name: 'Settings' }).click()
  const second = join(app.root, '..', 'second')
  mkdirSync(second)
  await pc.getByRole('button', { name: 'Choose folder' }).click()
  await pc.getByLabel('Folder path').fill(second)
  await pc.getByRole('button', { name: 'Use this folder' }).click()
  await pc.getByText('Up to date').waitFor({ timeout: 30_000 })
  await pc.getByText('This folder is on the same drive as the backup.').waitFor()
  const mirrored = readdirSync(second, { recursive: true }).map(String)
  assert.ok(mirrored.some((f) => f.endsWith('VID_0001.mp4')))
  await pc.getByLabel('Check by itself').selectOption('7')
  await until(async () => (await app.state()).settings.integrityDays === 7, 'the setting is saved')
  await pc.getByRole('button', { name: 'Check now' }).click()
  await pc.getByText('All of them are intact').waitFor({ timeout: 30_000 })
  await pc.getByRole('heading', { name: 'Second copy' }).scrollIntoViewIfNeeded()
  await shot(pc, 'pc-second-copy')
  const target = join(saved, copy)
  const bytes = readFileSync(target)
  bytes[1000] ^= 1
  writeFileSync(target, bytes)
  await pc.getByRole('button', { name: 'Check now' }).click()
  await pc.getByText('1 file is damaged.').waitFor({ timeout: 30_000 })
  await pc.getByRole('heading', { name: 'Check all files' }).scrollIntoViewIfNeeded()
  await shot(pc, 'pc-damaged')
  await pc.setViewportSize({ width: 420, height: 800 })
  await pc.getByRole('heading', { name: 'Second copy' }).scrollIntoViewIfNeeded()
  await shot(pc, 'pc-narrow-storage')
  await pc.setViewportSize({ width: 1280, height: 860 })
  await pc.getByRole('link', { name: 'Show damaged files' }).click()
  await pc.locator('td.path', { hasText: 'VID_0001.mp4' }).waitFor()
  assert.equal(await pc.getByLabel('Status').inputValue(), 'failed')
  assert.equal(await pc.locator('tbody tr').count(), 1)

  // An edit in the middle of a large document leaves the fast fingerprint as it was.
  const budget = randomBytes(400_000)
  const edited = Buffer.from(budget)
  edited[90_000] ^= 1
  assert.equal(item('a', budget).id, item('a', edited).id)
  await phone.bringToFront()
  for (const buffer of [budget, edited]) {
    await phone.locator('input[accept*=".pdf"]').setInputFiles({ name: 'Budget.xlsx', mimeType: 'application/octet-stream', buffer })
    await phone.getByText('1 new · 400 KB').waitFor()
    // The phone notices that the PC lost its good copy of the video, and offers it again.
    if (buffer === budget) await phone.getByText('1 new · 25.2 MB').waitFor()
    await cta.click()
    await pc.getByRole('button', { name: 'Accept sync' }).click()
    await phone.getByText('Backup complete').waitFor()
    await phone.getByRole('button', { name: 'Done' }).click()
    await until(async () => (await phone.getByText('1 new').count()) === 0, 'everything is backed up')
  }
  // The damaged video was copied again with it, so the warning is over.
  await pc.getByRole('link', { name: 'Overview' }).click()
  await pc.getByText('1 file is damaged.').waitFor({ state: 'detached' })
  const budgets = readdirSync(join(saved, 'Documents')).filter((f) => f.startsWith('Budget'))
  assert.deepEqual(new Set(budgets.map((f) => hash(readFileSync(join(saved, 'Documents', f))))), new Set([hash(budget), hash(edited)]))

  // The backup drive is gone, and comes back.
  const away = `${app.root}-away`
  renameSync(app.root, away)
  await pc.getByRole('link', { name: 'Overview' }).click()
  await pc.getByText('The backup folder cannot be found').waitFor({ timeout: 30_000 })
  await shot(pc, 'pc-drive-missing')
  await phone.bringToFront()
  await phone.getByText('The backup drive is not connected to the PC.').waitFor({ timeout: 30_000 })
  await shot(phone, 'phone-drive-missing')
  await pc.getByRole('button', { name: 'Use this folder anyway' }).click()
  await pc.getByRole('heading', { name: 'Start with an empty folder?' }).waitFor()
  await shot(pc, 'pc-drive-confirm')
  await pc.getByRole('button', { name: 'Cancel' }).click()
  renameSync(away, app.root)
  await pc.getByText('The backup folder cannot be found').waitFor({ state: 'detached', timeout: 30_000 })
  await pc.getByRole('heading', { name: 'Ready for a backup' }).waitFor()

  // The console is a real installable app: manifest valid, service worker active, shell opens offline.
  await pc.evaluate(() => navigator.serviceWorker.ready.then(() => {}))
  await pc.reload()
  await pcContext.setOffline(true)
  await pc.reload()
  await pc.getByRole('navigation').waitFor()
  await pcContext.setOffline(false)

  const unexpected = problems.filter((p) => !/ERR_INTERNET_DISCONNECTED|SSL certificate|status of 403/.test(p) && !/status of 404.*\/thumb$/.test(p))
  assert.deepEqual(unexpected, [])
  console.log(`Passed. Screenshots are in ${shots}`)
} finally {
  await browser.close()
  await app.close()
}
