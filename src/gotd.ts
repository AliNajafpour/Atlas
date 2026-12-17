import { setTimeout as delay } from 'node:timers/promises'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, unlinkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import QRCode from 'qrcode'
import { z } from 'zod'
import { AtlasError, parseProxy } from './policy.js'
import { secret } from './setup.js'

const executable = fileURLToPath(new URL('../.tools/tg.exe', import.meta.url))
const digest = '8a9e954d7448defd05788179b7eee13d759f7555aaa513f27023967bbee3c6f1'
const output = z.object({ schema: z.literal(1), data: z.object({}).passthrough() })

// Never use a default gotd account or the user's Telegram Desktop profile.
export function proxyUrl(input: string | null) {
  if (input === null) return undefined
  const { host, port, secret } = parseProxy(input)
  return 'tg://proxy?' + new URLSearchParams({ server: host, port: String(port), secret })
}

export function checkBinary() {
  let hash
  try { hash = createHash('sha256').update(readFileSync(executable)).digest('hex') } catch {}
  if (hash !== digest) throw new AtlasError('Missing or unverified gotd CLI. Run npm run install:tg.')
}

export type Run = (args: string[], watch?: Watch) => Promise<unknown>

export type LoginPrompt = {
  signal: AbortSignal
  proxy: () => Promise<string | null>
  qr: (path: string) => void
  password: () => Promise<string>
}
type Watch = { signal: AbortSignal, ready: () => void, notify: (event: unknown) => void }
function runCommand(dir: string, proxy: string | undefined, args: string[], watch?: Watch, prompt?: LoginPrompt): Promise<unknown> {
  const login = args[0] === 'login'
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['-c', join(dir, 'config.yaml'), '-a', 'default', '-o', 'json', ...args], {
      cwd: dir, windowsHide: true, shell: false, timeout: watch ? 0 : login ? 300000 : 90000, signal: watch?.signal ?? prompt?.signal,
      env: {
        SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE, APPDATA: process.env.APPDATA,
        LOCALAPPDATA: process.env.LOCALAPPDATA, TEMP: dir, TMP: dir, TG_PROXY: proxy,
      },
    })
    let stdout = '', stderr = '', qr = 0
    child.stdin.on('error', () => {})
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk
      if (watch) {
        const lines = stdout.split('\n')
        stdout = lines.pop()!
        for (const line of lines) {
          try { watch.notify(JSON.parse(line)) } catch { child.kill() }
        }
      }
      if (stdout.length > 4_000_000) child.kill()
    })
    child.stderr.setEncoding('utf8').on('data', chunk => {
      stderr = (stderr + chunk).slice(-16000)
      if (watch && stderr.includes('for new messages (Ctrl-C to stop)')) {
        stderr = ''
        // The watcher has authenticated and no longer needs its staged session on disk.
        try { unlinkSync(join(dir, sessionFile)); watch.ready() } catch { child.kill() }
      }
      if (!login) return
      const token = stderr.match(/or open: (tg:\/\/login\?token=[\w=-]+)\r?\n/)
      if (token) {
        stderr = stderr.slice(stderr.indexOf(token[0]) + token[0].length)
        if (prompt) {
          const seq = ++qr
          const file = join(dir, 'login-' + seq + '.png')
          void QRCode.toBuffer(token[1]!, { width: 320, margin: 4 }).then(png => {
            if (seq !== qr || child.exitCode !== null || prompt.signal.aborted) return
            writeFileSync(file, png, { flag: 'wx', mode: 0o600 })
            prompt.qr(file)
          }).catch(() => child.kill())
        } else void QRCode.toString(token[1]!, { type: 'terminal', small: true, margin: 2 }).then(code => {
          if (child.exitCode === null) process.stdout.write('\x1b[2J\x1b[HTelegram > Settings > Devices > Link Desktop Device\n' + code)
        }).catch(() => child.kill())
      }
      if (stderr.includes('2FA password:')) {
        stderr = ''
        qr++
        void (prompt ? prompt.password() : secret('Telegram two-step verification password')).then(password => {
          child.stdin.write(password + '\n')
        }).catch(() => child.kill())
      }
    })
    child.once('error', () => { if (!watch?.signal.aborted && !prompt?.signal.aborted) reject(new AtlasError('Failed to launch the Atlas CLI.')) })
    child.once('close', code => {
      if (watch?.signal.aborted) return resolve(null)
      qr++
      if (prompt?.signal.aborted) return reject(new AtlasError('Login cancelled.'))
      if (login && !prompt) process.stdout.write('\x1b[2J\x1b[H')
      if (code !== 0) {
        const rpc = stderr.match(/\b(?:FLOOD_WAIT_\d+|CHAT_ADMIN_REQUIRED|CHANNEL_PRIVATE|CHAT_WRITE_FORBIDDEN|SESSION_REVOKED|SESSION_EXPIRED|AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|USERNAME_NOT_OCCUPIED|MESSAGE_NOT_MODIFIED|API_ID_INVALID)\b/)
        const expired = /SESSION_(REVOKED|EXPIRED)|AUTH_KEY_(UNREGISTERED|INVALID)|not logged in|authorization required/i.test(stderr)
        reject(new AtlasError(expired ? 'Telegram session expired or revoked. Ask the owner to reconnect with connect_telegram.' :
          'Telegram command failed. ' + (rpc?.[0] ?? 'Check the connection and login. Check delivery before retrying a write.')))
        return
      }
      try { resolve(output.parse(JSON.parse(stdout)).data) }
      catch { reject(new AtlasError('Unexpected CLI reply. Check delivery before retrying a write.')) }
    })
  })
}

// gotd v0.12.1 names files by label, configured app ID, auth kind and bot token.
// Only the session created by this launcher's QR flow is ever staged.
const suffix = 'default.user.' + createHash('md5').update('default:0:user:').digest('hex') + '.json'
const sessionFile = 'gotd.session.' + suffix

export async function workspace<T>(link: string | null, session: string | undefined, fn: (run: Run, dir: string) => Promise<T>, prompt?: LoginPrompt) {
  const proxy = proxyUrl(link)
  checkBinary()
  if (!process.env.LOCALAPPDATA) throw new AtlasError('A Windows user profile is required.')
  const base = join(process.env.LOCALAPPDATA, 'AtlasTelegram')
  mkdirSync(base, { recursive: true })
  const dir = mkdtempSync(join(base, 'run-'))
  const cleanup = () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  process.once('exit', cleanup)
  try {
    writeFileSync(join(dir, 'config.yaml'), '{}\n', { flag: 'wx' })
    if (session) writeFileSync(join(dir, sessionFile), Buffer.from(session, 'base64'), { flag: 'wx' })
    const run: Run = async (args, watch) => {
      try { return await runCommand(dir, proxy, args, watch, prompt) }
      catch (error) {
        const seconds = error instanceof AtlasError && error.message.match(/FLOOD_WAIT_(\d+)/)?.[1]
        // Only explicit rate-limit refusals of reads are safe to replay.
        if (!seconds || +seconds > 10 || !['whoami', 'admins', 'chat', 'history', 'context', 'search', 'reactions'].includes(args[0]!)) throw error
        await delay((+seconds + 1) * 1000)
        return runCommand(dir, proxy, args, undefined, prompt)
      }
    }
    return await fn(run, dir)
  } finally {
    process.off('exit', cleanup)
    cleanup()
  }
}

export function savedLogin(dir: string) {
  return readFileSync(join(dir, sessionFile)).toString('base64')
}

const kinds = { user: 'users_:', chat: 'chats_:', channel: 'channel_:' }
const peerFile = (dir: string) => join(dir, 'gotd.peers.' + suffix)
function uniquePeer(peers: Record<string, unknown>, id: number) {
  return Object.values(kinds).filter(k => Object.hasOwn(peers, k + id)).length === 1
}

// gotd stores signed 64-bit integers. Preserve their original digits and discard phone mappings.
export function snapshotPeers(dir: string, items: { type: keyof typeof kinds, id: number }[]) {
  if (!existsSync(peerFile(dir))) return
  const { peers } = JSON.parse(readFileSync(peerFile(dir), 'utf8'),
    (_, value, ctx?: { source: string }) => typeof value === 'number' ? ctx?.source : value)
  const entries = []
  for (const { type, id } of items) {
    const key = kinds[type] + id
    if (!uniquePeer(peers, id)) continue
    if (typeof peers[key] === 'string' && /^-?\d{1,19}$/.test(peers[key])) entries.push(JSON.stringify(key) + ':' + peers[key])
  }
  return '{"peers":{' + entries.join(',') + '}}'
}

export function restorePeers(dir: string, data: string) {
  writeFileSync(peerFile(dir), data, { mode: 0o600 })
}

// gotd resolves id:N through a type cache. Refuse collisions with users or chats.
export function checkCache(dir: string, id: number, type: 'user' | 'chat' | 'channel' = 'channel') {
  const { peers } = JSON.parse(readFileSync(peerFile(dir), 'utf8'))
  if (!Object.hasOwn(peers, kinds[type] + id) || !uniquePeer(peers, id)) {
    throw new AtlasError('Cannot confirm a unique chat ID. Access stopped.')
  }
}
