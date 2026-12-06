import { execFile } from 'node:child_process';
import { isIPv4 } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { DesktopLanFirewallBlock } from '@varin/application-client';

const runFile = promisify(execFile);

export async function findWindowsLanFirewallBlock(address: string, port: number): Promise<DesktopLanFirewallBlock | null> {
  const systemRoot = process.env.SystemRoot;
  if (process.platform !== 'win32' || !systemRoot || !isIPv4(address) || !Number.isInteger(port)) return null;

  // Only identify a block when it applies to this listener and to peers on
  // its subnet. A missing match says nothing about end-to-end reachability.
  const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$address = '${address}'
$adapter = Get-NetIPAddress -AddressFamily IPv4 -IPAddress $address | Select-Object -First 1
$network = Get-NetConnectionProfile -InterfaceIndex $adapter.InterfaceIndex | Select-Object -First 1
$category = if ($network.NetworkCategory -eq 'DomainAuthenticated') { 'Domain' } else { [string]$network.NetworkCategory }
if ((Get-NetFirewallProfile -PolicyStore ActiveStore -Name $category).Enabled -ne 'True') { return }

$program = (Get-Process -Id ${process.pid}).Path
$rules = Get-NetFirewallApplicationFilter -PolicyStore ActiveStore | Where-Object {
  $_.Program -and -not $_.Package -and [Environment]::ExpandEnvironmentVariables($_.Program) -eq $program
} | Get-NetFirewallRule -PolicyStore ActiveStore

$blockedProfiles = foreach ($rule in $rules) {
  if ($rule.Enabled -ne 'True' -or $rule.Direction -ne 'Inbound' -or $rule.Action -ne 'Block' -or $rule.PrimaryStatus -ne 'OK') { continue }

  $ports = $rule | Get-NetFirewallPortFilter
  if ($ports.Protocol -notin @('TCP', 'Any') -or $ports.RemotePort -notcontains 'Any' -or $ports.DynamicTarget -ne 'Any') { continue }
  if ($ports.LocalPort -notcontains 'Any' -and $ports.LocalPort -notcontains '${port}') { continue }

  $addresses = $rule | Get-NetFirewallAddressFilter
  if ($addresses.LocalAddress -notcontains 'Any' -and $addresses.LocalAddress -notcontains $address) { continue }
  if ($addresses.RemoteAddress -notcontains 'Any' -and $addresses.RemoteAddress -notcontains 'LocalSubnet') { continue }

  $interfaces = ($rule | Get-NetFirewallInterfaceFilter).InterfaceAlias
  if ($interfaces -notcontains 'Any' -and $interfaces -notcontains $network.InterfaceAlias) { continue }
  if (($rule | Get-NetFirewallInterfaceTypeFilter).InterfaceType -notcontains 'Any') { continue }
  if (($rule | Get-NetFirewallServiceFilter).Service -ne 'Any') { continue }
  $security = $rule | Get-NetFirewallSecurityFilter
  if ($security.Authentication -ne 'NotRequired' -or $security.Encryption -ne 'NotRequired' -or
      $security.LocalUser -ne 'Any' -or $security.RemoteUser -ne 'Any' -or $security.RemoteMachine -ne 'Any') { continue }

  ([string]$rule.Profile) -split ',\\s*'
}
if ($blockedProfiles -contains 'Any' -or $blockedProfiles -contains $category) {
  [pscustomobject]@{
    interfaceName = $network.InterfaceAlias
    suggestPrivateNetwork = $category -eq 'Public' -and $blockedProfiles -notcontains 'Any' -and $blockedProfiles -notcontains 'Private'
  } | ConvertTo-Json -Compress
}
`;

  try {
    const executable = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const { stdout } = await runFile(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true });
    return stdout.trim() ? JSON.parse(stdout) as DesktopLanFirewallBlock : null;
  } catch {
    return null;
  }
}
