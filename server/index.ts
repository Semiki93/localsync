import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { CONSOLE_PORT, LAN_PORT } from '../shared/protocol.ts'
import { createApp } from './app.ts'
import { defaultDataDir, openUrl } from './system.ts'

const consoleUrl = `http://localhost:${CONSOLE_PORT}/`
const quiet = process.argv.includes('--background')
const dataDir = process.env.LOCALSYNC_DATA ?? defaultDataDir()

// The installed version has no console window, so a crash must leave a trace somewhere.
process.on('uncaughtExceptionMonitor', (error) => {
  mkdirSync(dataDir, { recursive: true })
  appendFileSync(join(dataDir, 'error.log'), `${new Date().toISOString()} ${error.stack}\n`)
})

try {
  const app = await createApp({
    dataDir,
    onQuit: () => stop(),
    distDir: join(import.meta.dirname, '..', 'dist'),
    apkFile: join(import.meta.dirname, '..', 'android', 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk'),
    lanPort: LAN_PORT,
    consolePort: CONSOLE_PORT,
    openConsole: true,
    tray: true,
  })
  console.log(`LocalSync is running.\n\n  On this PC:  ${consoleUrl}`)
  for (const address of app.addresses()) console.log(`  On a phone:  http://${address}:${LAN_PORT}/get`)
  if (!app.addresses().length) console.log('  No private network found yet. Connect to Wi-Fi or Ethernet.')
  console.log('\nPress Ctrl+C to stop.')
  if (!quiet) openUrl(consoleUrl)
  const stop = () => app.close().finally(() => process.exit(0))
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
  console.log('LocalSync is already running. Opening it now.')
  openUrl(consoleUrl)
}
