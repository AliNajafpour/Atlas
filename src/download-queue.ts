import { setTimeout as sleep } from 'node:timers/promises'
import { MtTimeoutError } from '@mtcute/node'
import { AtlasError } from './policy.js'

const limits = new Map([['photo', 6], ['voice', 6], ['audio', 4], ['document', 4], ['video', 2]])
type Slot = { type: string, large: boolean }

function retryable(error: unknown) {
  const e = error as { code?: unknown, text?: string, name?: string }
  if (error instanceof AtlasError) return e.code === 'ECONNRESET'
  return error instanceof MtTimeoutError || e?.name === 'TimeoutError' ||
    // mtcute's session timer resolves the RPC with 400 TIMEOUT.
    (e?.code === 400 && e.text === 'TIMEOUT') ||
    (typeof e?.code === 'number' && (e.code === -503 || e.code >= 500 && e.code < 600)) ||
    /^(ECONNRESET|ECONNABORTED|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ENETDOWN|ETIMEDOUT|EPIPE|EAI_AGAIN)$/.test(String(e?.code)) ||
    /^(FILEREF_UPGRADE_NEEDED|FILE_REFERENCE_((%d|\d+)_)?EXPIRED)$/.test(e?.text ?? '')
}

function floodError(ms: number) {
  return new AtlasError('Telegram rate limit. Retry after ' + Math.ceil(ms / 1000) + ' seconds.')
}

export class DownloadQueue {
  private readonly maximum = Number(process.env.ATLAS_DOWNLOAD_CONCURRENCY ?? 6)
  private limit = this.maximum
  private successes = 0
  private until = 0
  private timer?: NodeJS.Timeout
  private active = new Set<Slot>()
  private pending = new Map<Slot, (error?: Error) => void>()

  constructor() {
    if (!Number.isInteger(this.maximum) || this.maximum < 1 || this.maximum > 12) {
      throw new AtlasError('ATLAS_DOWNLOAD_CONCURRENCY must be an integer from 1 to 12.')
    }
  }

  private schedule() {
    clearTimeout(this.timer)
    if (!this.pending.size) return
    const wait = this.until - Date.now()
    if (wait > 30_000) {
      for (const done of this.pending.values()) done(floodError(wait))
    } else if (wait > 0) {
      this.timer = setTimeout(() => this.schedule(), wait)
    } else {
      for (const [slot, done] of this.pending) {
        if (this.active.size >= this.limit) break
        const active = [...this.active]
        if (slot.large && active.filter(s => s.large).length >= 2) continue
        if (active.filter(s => s.type === slot.type).length >= limits.get(slot.type)!) continue
        this.active.add(slot)
        done()
      }
    }
  }

  async run<T>(type: string, size: number, signal: AbortSignal, task: (attempt: number) => Promise<T>): Promise<T> {
    const slot = { type: limits.has(type) ? type : 'document', large: size >= 50 * 1024 * 1024 }
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted()
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          this.pending.delete(slot)
          if (!this.pending.size) clearTimeout(this.timer)
          reject(signal.reason)
        }
        signal.addEventListener('abort', abort, { once: true })
        this.pending.set(slot, error => {
          this.pending.delete(slot)
          signal.removeEventListener('abort', abort)
          if (error) reject(error)
          else resolve()
        })
        this.schedule()
      })
      let backoff = 0
      try {
        signal.throwIfAborted()
        const value = await task(attempt)
        // Recover one slot per successful round after Telegram's cooldown.
        if (this.limit < this.maximum && Date.now() >= this.until && ++this.successes >= this.limit) {
          this.limit++
          this.successes = 0
        }
        return value
      } catch (error) {
        signal.throwIfAborted()
        const rpc = error as { text?: string, seconds?: number }
        // mtcute converts FLOOD_WAIT_3 to FLOOD_WAIT_%d with seconds = 3.
        const match = /^FLOOD_(?:PREMIUM_)?WAIT_(%d|\d+)$/.exec(rpc?.text ?? '')
        const seconds = Number(match?.[1] === '%d' ? rpc.seconds : match?.[1])
        if (Number.isSafeInteger(seconds) && seconds >= 0) {
          const now = Date.now()
          if (now >= this.until) this.limit = Math.max(1, Math.floor(this.limit / 2))
          this.successes = 0
          this.until = Math.max(this.until, now + Math.max(1, seconds) * 1000)
          if (attempt >= 2 || this.until - now > 30_000) throw floodError(this.until - now)
        } else {
          if (attempt >= 2 || !retryable(error)) throw error
          backoff = 250 * 2 ** attempt
        }
      } finally {
        this.active.delete(slot)
        this.schedule()
      }
      if (backoff) await sleep(backoff, undefined, { signal })
    }
  }
}
