// Renders the PNG app icons from public/icon.svg with an installed Edge or Chrome.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'

const dir = join(import.meta.dirname, '..', 'public')
const svg = readFileSync(join(dir, 'icon.svg'), 'utf8')
const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : 'chrome' })
const page = await browser.newPage()

for (const [name, size, maskable] of [['icon-192', 192, false], ['icon-512', 512, false], ['icon-maskable-512', 512, true]] as const) {
  const art = maskable ? svg.replace('rx="15"', '').replace('viewBox="0 0 64 64"', 'viewBox="-4 -4 72 72"') : svg
  await page.setViewportSize({ width: size, height: size })
  await page.setContent(`<style>body{margin:0;${maskable ? 'background:#0b4f45' : ''}}svg{display:block;width:100vw;height:100vh}</style>${art}`)
  writeFileSync(join(dir, `${name}.png`), await page.screenshot({ omitBackground: true }))
}
await browser.close()
