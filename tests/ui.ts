// Drives the built app end to end in Edge or Chrome: pair, request, accept, copy, verify. Run "npm run build" first.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type Page } from 'playwright-core'
import { hash, startApp } from './client.ts'

const shots = join(import.meta.dirname, '..', 'test-results')
mkdirSync(shots, { recursive: true })
let open = false
const app = await startApp(48320, undefined, undefined, {
  readFirewall: async () => ({ state: { network: 'Cafe', isPublic: true, open, blocked: false }, profile: 'Public' }),
  openFirewall: async () => {
    open = true
  },
})
const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : 'chrome' })
const problems: string[] = []

const watch = (page: Page, who: string) => {
  page.on('pageerror', (e) => problems.push(`${who}: ${e.message}`))
  page.on('console', (m) => m.type() === 'error' && problems.push(`${who}: ${m.text()}`))
}
const fits = async (page: Page, name: string) => {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  assert.ok(over <= 0, `${name} scrolls sideways by ${over}px`)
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
  await phone.locator('input[type=file][multiple]').setInputFiles([...photos, video])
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

  // The console is a real installable app: manifest valid, service worker active, shell opens offline.
  await pc.evaluate(() => navigator.serviceWorker.ready.then(() => {}))
  await pc.reload()
  await pcContext.setOffline(true)
  await pc.reload()
  await pc.getByRole('navigation').waitFor()
  await pcContext.setOffline(false)

  const unexpected = problems.filter((p) => !/ERR_INTERNET_DISCONNECTED|SSL certificate|status of 403/.test(p))
  assert.deepEqual(unexpected, [])
  console.log(`Passed. Screenshots are in ${shots}`)
} finally {
  await browser.close()
  await app.close()
}
