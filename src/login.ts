import { execFile } from 'node:child_process'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { hasBackground, loadBackground, setupBackground } from './background.js'
import { policy } from './chats.js'
import { AtlasError, connectionName, safeError, settings, usernameSchema, type Settings } from './policy.js'
import { profileName, saveEncrypted } from './vault.js'

// Static script only. Labels are data on stdin, and the secret goes directly to Atlas.
const script = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$p = [Console]::In.ReadToEnd() | ConvertFrom-Json
if ($p.kind -eq 'confirm') {
  if ([Windows.MessageBox]::Show($p.label, $p.title, 'YesNo', 'Question', 'No') -eq 'Yes') { [Console]::Write('yes') }
  exit
}
$window = [Windows.Window]::new()
$window.Title = $p.title
$window.WindowStartupLocation = 'CenterScreen'
$window.SizeToContent = 'Height'
$window.Width = 420
$window.ResizeMode = 'NoResize'
$panel = [Windows.Controls.StackPanel]::new()
$panel.Margin = 22
$window.Content = $panel
$label = [Windows.Controls.TextBlock]::new()
$label.Text = $p.label
$label.TextWrapping = 'Wrap'
$label.FontSize = 15
$box = [Windows.Controls.PasswordBox]::new()
$box.Margin = '0,16,0,16'
$box.Padding = 7
[Windows.Automation.AutomationProperties]::SetName($box, $p.label)
$next = [Windows.Controls.Button]::new()
$next.Content = 'Continue'
$next.IsDefault = $true
$next.Padding = 6
foreach ($control in $label,$box) { [void]$panel.Children.Add($control) }
$noProxy = $null
if ($p.kind -eq 'proxy') {
  $noProxy = [Windows.Controls.CheckBox]::new()
  $noProxy.Content = 'No proxy'
  $noProxy.Margin = '0,0,0,16'
  $noProxy.Add_Checked({ $box.Clear(); $box.IsEnabled = $false })
  $noProxy.Add_Unchecked({ $box.IsEnabled = $true; [void]$box.Focus() })
  [void]$panel.Children.Add($noProxy)
}
[void]$panel.Children.Add($next)
$next.Add_Click({ if ($noProxy.IsChecked -or $box.Password.Length) { $window.DialogResult = $true } })
$window.Add_ContentRendered({ [void]$box.Focus() })
if ($window.ShowDialog()) {
  if ($noProxy.IsChecked) { [Console]::Write('direct') }
  elseif ($p.kind -eq 'proxy') { [Console]::Write('link:' + $box.Password) }
  else { [Console]::Write($box.Password) }
}
$box.Clear()
`

export function localPrompt(label: string, kind: 'password' | 'proxy' | 'confirm', signal?: AbortSignal): Promise<string> {
  if (process.platform !== 'win32') throw new AtlasError('Agent sign-in requires Windows. Use terminal setup on other systems.')
  const shell = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return new Promise((resolve, reject) => {
    const child = execFile(shell, ['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
      { signal, windowsHide: true, timeout: 180000, encoding: 'utf8', maxBuffer: 16384 },
      (err, value) => {
        if (err || !value || /[\r\n\0]/.test(value)) reject(new AtlasError('Local prompt cancelled or unavailable.'))
        else resolve(value)
      })
    child.stdin?.on('error', () => {})
    child.stdin?.end(JSON.stringify({ title: 'Atlas • ' + profileName(), label, kind }))
  })
}

export async function chooseConnection(channel?: string, signal?: AbortSignal) {
  const result = await localPrompt('Paste an MTProxy link or select No proxy to connect directly' + (channel ? ' and manage @' + channel : '') + '.', 'proxy', signal)
  if (result === 'direct') return null
  if (!result.startsWith('link:')) throw new AtlasError('Invalid connection choice.')
  return result.slice(5).trim()
}

export const loginInput = z.strictObject({
  action: z.enum(['status', 'start', 'cancel']).default('status'),
  channel: usernameSchema.optional().describe('Optional managed channel without @ for first login only. Leave out for chats only.'),
})
export function agentLogin(prior?: Settings) {
  let state = prior ? 'configured' : 'disconnected'
  let qr: string | undefined
  let message = ''
  let active: AbortController | undefined
  let task: Promise<void> | undefined
  function clearQR() {
    if (qr) rmSync(qr, { force: true })
    qr = undefined
  }
  async function cancel() {
    active?.abort()
    await task
  }
  async function call({ action, channel }: z.infer<typeof loginInput>) {
    if (prior) {
      const { accountId, proxyLink } = loadBackground()
      const access = policy(accountId)
      return { status: 'configured', profile: profileName(), via: connectionName(proxyLink), channel: prior.username || undefined, access: access.mode,
        rules: Object.keys(access.rules).length, message: message || 'Saved login found. No new Telegram session was opened.' }
    }
    if (action === 'cancel') await cancel()
    if (action === 'start' && !active) {
      if (hasBackground()) throw new AtlasError('Existing login found. Restart Atlas or repair this profile in the terminal.')
      const config = settings.parse({ username: channel ?? '', mode: 'background', permissions: ['read'] })
      const controller = active = new AbortController()
      const signal = controller.signal
      state = 'proxy'
      message = 'Use the local Atlas prompt to enter an MTProxy link or check No proxy. Poll status for the QR.'
      task = setupBackground(config.username, undefined, {
        signal,
        proxy: async () => {
          const link = await chooseConnection(channel, signal)
          state = 'connecting'
          message = 'Waiting for Telegram. Poll status.'
          return link
        },
        qr: path => {
          clearQR()
          qr = path
          state = 'scan'
          message = 'Display qrImage inline as local Markdown. Never read or upload its bytes. Scan in Telegram → Settings → Devices → Link Desktop Device. Poll status for a fresh image if expired.'
        },
        password: () => {
          clearQR()
          state = 'password'
          message = 'Enter the Telegram two-step password only in the local Atlas prompt. Never paste it in chat.'
          return localPrompt('Enter your Telegram two-step verification password. Atlas passes it to the local Telegram client once.', 'password', signal)
        },
      }).then(() => {
        saveEncrypted('settings.dpapi', config)
        prior = config
        state = 'configured'
        message = 'Connected. Ask which chats to allow.' + (channel ? ' Restart the MCP for managed channel tools.' : '')
      }).catch(err => {
        state = signal.aborted ? 'cancelled' : 'failed'
        message = signal.aborted ? 'Login cancelled.' : safeError(err)
      }).finally(() => {
        controller.abort()
        active = undefined
        clearQR()
      })
    } else if (action === 'status' && active && !qr) {
      await Promise.race([task, delay(2500, undefined, { ref: false })])
    }
    const qrImage = qr ? '![Scan in Telegram](<' + qr.replaceAll('\\', '/') + '>)' : undefined
    return { status: state, qrImage, message }
  }
  return { call, cancel }
}
