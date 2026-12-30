import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

export type TrayCommand = 'open' | 'folder' | 'quit'

/** The installed app and the source folder keep the icon in different places. */
const ICONS = [join(import.meta.dirname, '..', 'localsync.ico'), join(import.meta.dirname, '..', 'installer', 'localsync.ico')]

/**
 * Windows draws the icon through a small helper, so LocalSync needs no native module.
 * It reads one JSON message per line and answers with the chosen command. When LocalSync ends for any
 * reason, its input closes and the helper removes the icon.
 */
const SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$lines = New-Object IO.StreamReader([Console]::OpenStandardInput(), (New-Object Text.UTF8Encoding $false))
$say = { param($word) [Console]::Out.WriteLine($word); [Console]::Out.Flush() }
$icon = New-Object Windows.Forms.NotifyIcon
if ($env:LOCALSYNC_ICON) { $icon.Icon = New-Object Drawing.Icon($env:LOCALSYNC_ICON, [Windows.Forms.SystemInformation]::SmallIconSize) }
else { $icon.Icon = [Drawing.SystemIcons]::Application }
$menu = New-Object Windows.Forms.ContextMenuStrip
$open = $menu.Items.Add('Open LocalSync')
$open.Font = New-Object Drawing.Font($open.Font, [Drawing.FontStyle]::Bold)
$open.add_Click({ & $say 'open' })
$menu.Items.Add('Open backup folder').add_Click({ & $say 'folder' })
[void]$menu.Items.Add('-')
$menu.Items.Add('Quit LocalSync').add_Click({ & $say 'quit' })
$icon.ContextMenuStrip = $menu
$icon.add_MouseClick({ if ($_.Button -eq 'Left') { & $say 'open' } })
$icon.add_BalloonTipClicked({ & $say 'open' })
$icon.Text = 'LocalSync'
$icon.Visible = $true
$script:next = $lines.ReadLineAsync()
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 250
$timer.add_Tick({
  while ($script:next.IsCompleted) {
    if ($script:next.IsFaulted -or $null -eq $script:next.Result) { $timer.Stop(); [Windows.Forms.Application]::Exit(); return }
    $message = $script:next.Result | ConvertFrom-Json
    if ($message.text) { $icon.Text = $message.text }
    if ($message.title) { $icon.ShowBalloonTip(10000, $message.title, $message.body, 'None') }
    $script:next = $lines.ReadLineAsync()
  }
})
$timer.Start()
& $say 'ready'
[Windows.Forms.Application]::Run()
$icon.Visible = $false
$icon.Dispose()
`

/** An icon in the Windows notification area. Does nothing on other systems, or when the helper cannot start. */
export class Tray {
  /** The icon is visible, so notifications can go through it. */
  ready = false
  private child: ChildProcess | null = null
  private text = ''

  constructor(command: (name: TrayCommand) => void, changed: () => void) {
    if (process.platform !== 'win32') return
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Sta', '-Command', SCRIPT], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      env: { ...process.env, LOCALSYNC_ICON: ICONS.find((i) => existsSync(i)) ?? '' },
    })
    this.child = child
    child.on('error', () => this.lost(changed))
    child.on('exit', () => this.lost(changed))
    // Writing to a helper that has just ended must not stop the receiver.
    child.stdin.on('error', () => {})
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (line === 'ready') {
        this.ready = true
        changed()
      } else if (line === 'open' || line === 'folder' || line === 'quit') command(line)
    })
  }

  private lost(changed: () => void) {
    if (!this.child) return
    this.child = null
    this.ready = false
    changed()
  }

  private send(message: object) {
    this.child?.stdin?.write(`${JSON.stringify(message)}\n`)
  }

  /** Shown when the pointer rests on the icon. Windows allows 63 characters. */
  status(text: string) {
    const short = text.length > 63 ? `${text.slice(0, 62)}…` : text
    if (!this.ready || short === this.text) return
    this.text = short
    this.send({ text: short })
  }

  notify(title: string, body: string) {
    this.send({ title: title.slice(0, 63), body: body.slice(0, 250) })
  }

  close() {
    const child = this.child
    this.child = null
    this.ready = false
    child?.stdin?.end()
  }
}
