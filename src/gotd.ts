import { setTimeout as delay } from 'node:timers/promises'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { unlinkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
export function proxyUrl(input: string) {
  const { host, port, secret } = parseProxy(input)
  return 'tg://proxy?' + new URLSearchParams({ server: host, port: String(port), secret })
}

export function checkBinary() {
  let hash
  try { hash = createHash('sha256').update(readFileSync(executable)).digest('hex') } catch {}
  if (hash !== digest) throw new AtlasError('Missing or unverified gotd CLI. Run npm run install:tg.')
}

export type Run = (args: string[], watch?: Watch) => Promise<unknown>

type Watch = { signal: AbortSignal, ready: () => void, notify: (event: unknown) => void }
function runCommand(dir: string, proxy: string, args: string[], watch?: Watch): Promise<unknown> {
  const login = args[0] === 'login'
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['-c', join(dir, 'config.yaml'), '-a', 'default', '-o', 'json', ...args], {
      cwd: dir, windowsHide: true, shell: false, timeout: watch ? 0 : login ? 300000 : 90000, signal: watch?.signal,
      env: {
        SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE, APPDATA: process.env.APPDATA,
        LOCALAPPDATA: process.env.LOCALAPPDATA, TEMP: dir, TMP: dir, TG_PROXY: proxy,
      },
    })
    let stdout = '', stderr = ''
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
        void QRCode.toString(token[1]!, { type: 'terminal', small: true, margin: 2 }).then(code => {
          if (child.exitCode === null) process.stdout.write('\x1b[2J\x1b[HTelegram > Settings > Devices > Link Desktop Device\n' + code)
        }).catch(() => child.kill())
      }
      if (stderr.includes('2FA password:')) {
        stderr = ''
        void secret('Telegram two-step verification password').then(password => {
          child.stdin.write(password + '\n')
        }).catch(() => child.kill())
      }
    })
    child.once('error', () => { if (!watch?.signal.aborted) reject(new AtlasError('Failed to launch the Atlas CLI.')) })
    child.once('close', code => {
      if (watch?.signal.aborted) return resolve(null)
      if (login) process.stdout.write('\x1b[2J\x1b[H')
      if (code !== 0) {
        const rpc = stderr.match(/\b(?:FLOOD_WAIT_\d+|CHAT_ADMIN_REQUIRED|CHANNEL_PRIVATE|CHAT_WRITE_FORBIDDEN|SESSION_REVOKED|AUTH_KEY_UNREGISTERED|USERNAME_NOT_OCCUPIED|MESSAGE_NOT_MODIFIED|API_ID_INVALID)\b/)
        reject(new AtlasError('Telegram command failed. ' + (rpc?.[0] ?? 'Check MTProxy and login. Check delivery before retrying a write.')))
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

export async function workspace<T>(link: string, session: string | undefined, fn: (run: Run, dir: string) => Promise<T>) {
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
      try { return await runCommand(dir, proxy, args, watch) }
      catch (error) {
        const seconds = error instanceof AtlasError && error.message.match(/FLOOD_WAIT_(\d+)/)?.[1]
        // Only explicit rate-limit refusals of reads are safe to replay.
        if (!seconds || +seconds > 10 || !['whoami', 'admins', 'chat', 'history', 'context', 'search', 'reactions'].includes(args[0]!)) throw error
        await delay((+seconds + 1) * 1000)
        return runCommand(dir, proxy, args)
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

// gotd resolves id:N through a type cache. Refuse collisions with users or chats.
export function checkCache(dir: string, id: number) {
  const file = join(dir, 'gotd.peers.' + suffix)
  const { peers } = JSON.parse(readFileSync(file, 'utf8'))
  if (!Object.hasOwn(peers, 'channel_:' + id) || Object.hasOwn(peers, 'users_:' + id) || Object.hasOwn(peers, 'chats_:' + id)) {
    throw new AtlasError('Cannot confirm a unique channel ID. Access stopped.')
  }
}
