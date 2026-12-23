import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { BlockList, isIPv4 } from 'node:net'
import { homedir, networkInterfaces } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { LAN_PORT } from '../shared/protocol.ts'

const windows = process.platform === 'win32'
const VIRTUAL = /vethernet|docker|veth|virtualbox|vmware|wsl|^br-|virbr/i

const privateRanges = new BlockList()
privateRanges.addSubnet('10.0.0.0', 8)
privateRanges.addSubnet('172.16.0.0', 12)
privateRanges.addSubnet('192.168.0.0', 16)

export interface LanAddress {
  address: string
  prefix: number
}

/** Private IPv4 addresses on real network adapters. */
export function lanAddresses(): LanAddress[] {
  return Object.entries(networkInterfaces())
    .filter(([name]) => !VIRTUAL.test(name))
    .flatMap(([, list]) => list ?? [])
    .filter((a) => a.family === 'IPv4' && !a.internal && privateRanges.check(a.address))
    .map((a) => ({ address: a.address, prefix: Number(a.cidr?.split('/')[1] ?? 24) }))
}

export function subnetCheck(addresses: LanAddress[]) {
  const list = new BlockList()
  for (const a of addresses) list.addSubnet(a.address, a.prefix)
  return (remote: string | undefined) => {
    const ip = remote?.replace(/^::ffff:/, '') ?? ''
    return isIPv4(ip) && list.check(ip)
  }
}

function run(command: string, args: string[], verbatim = false) {
  const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsVerbatimArguments: verbatim })
  child.on('error', () => {})
  child.unref()
}

export function openUrl(url: string) {
  if (windows) run('rundll32', ['url.dll,FileProtocolHandler', url])
  else run('xdg-open', [url])
}

export function revealFile(path: string) {
  if (windows) run('explorer.exe', [`/select,"${path}"`], true)
  else run('xdg-open', [dirname(path)])
}

/** Asks Windows for permission, then opens the port to the local subnet on private networks only. */
export function addFirewallRule() {
  if (!windows) return false
  const rule = `advfirewall firewall add rule name=LocalSync dir=in action=allow protocol=TCP localport=${LAN_PORT} profile=private remoteip=localsubnet`
  run('powershell.exe', ['-NoProfile', '-Command', `Start-Process netsh -Verb RunAs -WindowStyle Hidden -ArgumentList '${rule}'`])
  return true
}

/** Keeps the PC awake while at least one transfer holds the guard. */
export class SleepGuard {
  private child: ChildProcess | null = null

  set(active: boolean) {
    if (active === !!this.child) return
    if (!active) {
      this.child?.kill()
      this.child = null
      return
    }
    // Both helpers exit when our end of stdin closes, so a crash cannot leave the PC awake.
    const script =
      "$k=Add-Type -PassThru -Name P -Namespace W -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);';" +
      '[void]$k::SetThreadExecutionState([uint32]2147483649);[void][Console]::In.ReadToEnd()'
    this.child = windows
      ? spawn('powershell.exe', ['-NoProfile', '-Command', script], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
      : spawn('systemd-inhibit', ['--what=sleep', '--who=LocalSync', '--why=Phone backup', 'cat'], { stdio: ['pipe', 'ignore', 'ignore'] })
    this.child.on('error', () => {})
  }
}

export async function listFolders(path: string) {
  if (!path && windows) {
    const drives = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((l) => `${l}:\\`).filter((d) => existsSync(d))
    return { path: '', parent: null, folders: drives.map((d) => ({ name: d, path: d })) }
  }
  const here = resolve(path || '/')
  const up = dirname(here)
  const entries = await readdir(here, { withFileTypes: true })
  return {
    path: here,
    parent: up === here ? (windows ? '' : null) : up,
    folders: entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('$'))
      .map((e) => ({ name: e.name, path: join(here, e.name) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  }
}

export const defaultRoot = () => join(homedir(), 'LocalSync')
export const defaultDataDir = () =>
  windows
    ? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'LocalSync')
    : join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'localsync')
