import { execFile } from 'node:child_process'
import { LAN_PORT, type FirewallState } from '../shared/protocol.ts'

export interface FirewallFacts {
  network: string
  category: string
  /** False when the firewall is switched off for this kind of network. */
  enabled: boolean
  /** Profile lists such as "Private, Public" or "Any". */
  allow: string[]
  block: string[]
}

const powershell = (script: string) =>
  new Promise<string>((done, fail) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 120_000 }, (error, out) =>
      error ? fail(error) : done(out),
    )
  })

const profileOf = (category: string) => (category === 'DomainAuthenticated' ? 'Domain' : category)

export function judge(facts: FirewallFacts): FirewallState {
  const profile = profileOf(facts.category)
  const covers = (list: string[]) => list.some((p) => p === 'Any' || p.split(/,\s*/).includes(profile))
  // In Windows a block rule always beats an allow rule.
  const blocked = facts.enabled && covers(facts.block)
  return { network: facts.network, isPublic: profile === 'Public', open: !facts.enabled || (covers(facts.allow) && !blocked), blocked }
}

/** Reading the firewall needs no administrator rights. Returns null when the answer is unknown. */
export async function readFirewall(address: string): Promise<{ state: FirewallState; profile: string } | null> {
  if (process.platform !== 'win32') return null
  const quote = (text: string) => `'${text.replaceAll("'", "''")}'`
  try {
    const out = await powershell(`
      $ErrorActionPreference = 'Stop'
      [Console]::OutputEncoding = [Text.Encoding]::UTF8
      $index = (Get-NetIPAddress -IPAddress ${quote(address)}).InterfaceIndex
      $net = Get-NetConnectionProfile -InterfaceIndex $index
      $category = "$($net.NetworkCategory)"
      $name = if ($category -eq 'DomainAuthenticated') { 'Domain' } else { $category }
      $enabled = "$((Get-NetFirewallProfile -PolicyStore ActiveStore -Name $name).Enabled)" -eq 'True'
      $own = @(Get-NetFirewallRule -DisplayName 'LocalSync' -ErrorAction SilentlyContinue)
      $program = @(Get-NetFirewallApplicationFilter -Program ${quote(process.execPath)} -ErrorAction SilentlyContinue | Get-NetFirewallRule)
      $rules = @($own + $program | Where-Object { "$($_.Enabled)" -eq 'True' -and "$($_.Direction)" -eq 'Inbound' })
      ConvertTo-Json -Compress @{
        network = "$($net.Name)"; category = $category; enabled = $enabled
        allow = @($rules | Where-Object { "$($_.Action)" -eq 'Allow' } | ForEach-Object { "$($_.Profile)" })
        block = @($rules | Where-Object { "$($_.Action)" -eq 'Block' } | ForEach-Object { "$($_.Profile)" })
      }`)
    const facts = JSON.parse(out) as FirewallFacts
    return { state: judge(facts), profile: profileOf(facts.category) }
  } catch {
    return null
  }
}

/**
 * Asks Windows for permission, then opens the port to the local subnet.
 * Public networks are only included when the PC is on one right now.
 */
export async function openFirewall(profile: string) {
  const profiles = [...new Set(['private', profile.toLowerCase()])].filter((p) => /^(private|public|domain)$/.test(p)).join(',')
  const remove = 'netsh advfirewall firewall delete rule name=LocalSync'
  const add = `netsh advfirewall firewall add rule name=LocalSync dir=in action=allow protocol=TCP localport=${LAN_PORT} profile=${profiles} remoteip=localsubnet`
  await powershell(`$ErrorActionPreference = 'Stop'; Start-Process cmd.exe -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList '/c ${remove} & ${add}'`)
}
