import { spawnSync } from 'node:child_process'
import { randomUUID, randomBytes, scryptSync, createCipheriv, createDecipheriv, createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AtlasError, profile, type Profile } from './policy.js'

export function profileName() {
  const name = process.env.ATLAS_PROFILE ?? 'personal'
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(name) || /^(con|prn|aux|nul|com\d|lpt\d)$/.test(name)) throw new AtlasError('Invalid profile name.')
  return name
}

export function dataDir() {
  if (process.platform === 'win32' && !process.env.APPDATA) throw new AtlasError('Windows user profile unavailable.')
  const base = process.platform === 'win32' ? process.env.APPDATA! : join(homedir(), '.local', 'share')
  return join(base, 'AtlasTelegram', profileName())
}

export function protect(data: Buffer, operation: 'Protect' | 'Unprotect') {
  if (process.platform !== 'win32') {
    const pass = process.env.ATLAS_PASSPHRASE
    if (!pass || pass.length < 16) throw new AtlasError('Provide ATLAS_PASSPHRASE (16+ characters) through the host secret manager.')
    const encrypt = operation === 'Protect'
    const salt = encrypt ? randomBytes(16) : data.subarray(0, 16)
    const iv = encrypt ? randomBytes(12) : data.subarray(16, 28)
    const key = scryptSync(pass, salt, 32, { N: 65536, maxmem: 128 * 1024 * 1024 })
    if (encrypt) {
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const body = Buffer.concat([cipher.update(data), cipher.final()])
      return Buffer.concat([salt, iv, cipher.getAuthTag(), body])
    }
    const cipher = createDecipheriv('aes-256-gcm', key, iv)
    cipher.setAuthTag(data.subarray(28, 44))
    return Buffer.concat([cipher.update(data.subarray(44)), cipher.final()])
  }
  const shell = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())',
    '$out = [Security.Cryptography.ProtectedData]::' + operation +
      '($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($out))',
  ].join('\n')
  const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, encoding: 'utf8', timeout: 15000, input: data.toString('base64'),
  })
  if (result.status !== 0 || !result.stdout) throw new AtlasError('Windows credential protection failed.')
  return Buffer.from(result.stdout, 'base64')
}

// Recheck the file and credential on each chunk without repeating PowerShell or scrypt.
const unlocked = new Map<string, { bytes: Buffer, value: unknown, credential?: string }>()

export function loadEncrypted(name: string): unknown {
  const path = join(dataDir(), name)
  let raw: Buffer
  try {
    raw = readFileSync(path)
  } catch (err) {
    unlocked.delete(path)
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new AtlasError('Cannot read the local Atlas connection.')
  }
  try {
    const cached = unlocked.get(path)
    const credential = process.platform === 'win32' ? undefined :
      createHash('sha256').update(process.env.ATLAS_PASSPHRASE ?? '').digest('hex')
    if (cached?.bytes.equals(raw) && cached.credential === credential) return structuredClone(cached.value)
    const value = JSON.parse(protect(raw, 'Unprotect').toString('utf8'))
    unlocked.set(path, { bytes: raw, value: structuredClone(value), credential })
    return value
  } catch {
    unlocked.delete(path)
    throw new AtlasError('Cannot unlock this connection. Check your OS account or vault passphrase.')
  }
}

export function loadProfile(): Profile | undefined {
  return profile.optional().parse(loadEncrypted('connection.dpapi'))
}

export function saveProfile(value: Profile) {
  saveEncrypted('connection.dpapi', profile.parse(value))
}

export function saveEncrypted(name: string, value: unknown) {
  const bytes = protect(Buffer.from(JSON.stringify(value)), 'Protect')
  const directory = dataDir()
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temporary = join(directory, randomUUID() + '.tmp')
  try {
    writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 })
    renameSync(temporary, join(directory, name))
  } finally {
    rmSync(temporary, { force: true })
  }
}
