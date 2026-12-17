import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { AtlasError } from './policy.js'

const day = 86_400_000

// Only opaque keys and expiry times are visible in the SQLite file.
export class Store {
  private db: DatabaseSync

  constructor(path: string, private key: Buffer) {
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, expires INTEGER, data BLOB NOT NULL)')
    this.purge()
  }

  purge() {
    this.db.prepare('DELETE FROM records WHERE expires <= ?').run(Date.now())
  }

  private encrypt(id: string, value: unknown) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    cipher.setAAD(Buffer.from(id))
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted])
  }

  get<T>(id: string): T | undefined {
    const row = this.db.prepare('SELECT data FROM records WHERE id=? AND (expires IS NULL OR expires>?)').get(id, Date.now())
    if (!row) return
    const bytes = Buffer.from(row.data as Uint8Array)
    const cipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12))
    cipher.setAAD(Buffer.from(id))
    cipher.setAuthTag(bytes.subarray(12, 28))
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8'))
  }

  set(id: string, value: unknown, ttl: number | null = 30 * day) {
    this.purge()
    this.db.prepare('INSERT OR REPLACE INTO records VALUES (?, ?, ?)').run(
      id, ttl === null ? null : Date.now() + ttl, this.encrypt(id, value))
  }

  delete(id: string) {
    return this.db.prepare('DELETE FROM records WHERE id=?').run(id).changes
  }

  async track<T>(action: string, run: () => Promise<T>) {
    let result: unknown
    let outcome = 'failed'
    try {
      const value = await run()
      result = value
      outcome = 'completed'
      return value
    } catch (err) {
      if (err instanceof AtlasError && /declin|denied|permission|access|blocked/i.test(err.message)) outcome = 'denied'
      throw err
    } finally {
      try {
        const data = result as { dialog?: { key?: string }, chat?: string, expiresAt?: string, status?: string } | undefined
        const key = data?.dialog?.key ?? data?.chat
        const chat = typeof key === 'string' && /^(user|chat|channel):[1-9]\d+$/.test(key) ? key : undefined
        if (data?.status === 'approval_required') outcome = 'awaiting_approval'
        const expiresAt = action.startsWith('request_chat_access') ? data?.expiresAt : undefined
        this.set('activity:' + randomBytes(16).toString('hex'), { at: new Date().toISOString(), action, outcome, chat, expiresAt })
      } catch { console.error('Atlas could not record the activity.') }
    }
  }

  activity(limit = 20) {
    const rows = this.db.prepare("SELECT id FROM records WHERE id LIKE 'activity:%' AND expires > ? ORDER BY rowid DESC LIMIT ?")
      .all(Date.now(), Math.min(100, Math.max(1, limit)))
    return rows.map(row => this.get(String(row.id))).filter(Boolean)
  }

  draftIds() {
    return this.db.prepare("SELECT id FROM records WHERE id LIKE 'draft:%'").all().map(row => String(row.id).slice(6))
  }

  cachedWrite<T>(id: string, fingerprint: string) {
    const record = this.get<{ fingerprint: string, pending?: boolean, result: T }>('write:' + id)
    if (!record) return undefined
    if (record.fingerprint !== fingerprint) throw new AtlasError('Request ID already used with different content.')
    if (record.pending) throw new AtlasError('Delivery is uncertain. Check the channel and queue before retrying.')
    return record.result
  }

  async once<T>(id: string, fingerprint: string, execute: () => Promise<T>, duplicates: string[] = [], approval?: { key: string, fingerprint: string }): Promise<T> {
    this.purge()
    const key = 'write:' + id
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const prior = this.cachedWrite<T>(id, fingerprint)
      if (prior !== undefined) {
        this.db.exec('COMMIT')
        return prior
      }
      if (approval && (this.get(approval.key) !== approval.fingerprint || !this.delete(approval.key))) throw new AtlasError('Approval missing or expired.')
      if (duplicates.some(k => this.get('duplicate:' + k))) throw new AtlasError('Already submitted within 48 hours. Check the channel and scheduled queue.')
      this.set(key, { fingerprint, pending: true })
      for (const k of duplicates) this.set('duplicate:' + k, id, 2 * day)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    const result = await execute()
    this.set(key, { fingerprint, result })
    return result
  }

  close() {
    this.db.close()
  }
}
