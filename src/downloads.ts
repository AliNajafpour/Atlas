import { createHash, randomUUID } from 'node:crypto'
import { setMaxListeners } from 'node:events'
import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import { chatMedia } from './chats.js'
import { resumable, writeDownload } from './download-file.js'
import { DownloadQueue } from './download-queue.js'
import type { Quality, Source } from './media.js'
import { AtlasError, safeError } from './policy.js'
import type { Context } from './server.js'

const week = 7 * 86_400_000
const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const identity = (s: Source) => digest([s.accountId, s.chat, s.id, s.mediaId, s.quality, s.size])
const changed = () => new AtlasError('The media or destination changed. Start a new download.')

type Item = {
  id: number, key?: string, file: string, bytes: number, size: number, error?: string,
  status: 'queued' | 'downloading' | 'cached' | 'completed' | 'failed' | 'cancelled',
  date?: string, originalName?: string | null, type?: string, mimeType?: string, stamp?: string,
}
type Job = {
  jobId: string, accountId: number, chat: string, managed: boolean, quality: Quality, root: string,
  items: Item[], started: number, ended?: number, transferred: number,
}
type Running = { job: Job, check: () => void, controller: AbortController, done: Promise<void> }
type Transfer = { controller: AbortController, listeners: Map<Item, Job>, done: Promise<void>, file: string }
type Cache = { key: string, file: string, stamp: string, size: number, saved: number }
const complete = (item: Pick<Item, 'status'>) => item.status === 'completed' || item.status === 'cached'

function stamp(root: string, file: string, size: number) {
  if (!lstatSync(root).isDirectory() || relative(root, realpathSync.native(root))) throw new AtlasError('Unsafe media folder.')
  const stat = lstatSync(join(root, file), { bigint: true, throwIfNoEntry: false })
  if (stat?.isFile() && stat.nlink === 1n && stat.size === BigInt(size)) {
    return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join(':')
  }
}

function snapshot(job: Job, check: () => void) {
  try { check() } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ECONNRESET') throw error
    throw new AtlasError('Connection interrupted. Resume after reconnecting. Job ID ' + job.jobId)
  }
  const done = job.items.filter(complete).length
  const bytes = job.items.reduce((n, item) => n + item.bytes, 0)
  const size = job.items.reduce((n, item) => n + item.size, 0)
  const speed = Math.round(1000 * job.transferred / Math.max(1, (job.ended ?? Date.now()) - job.started))
  const status = !job.ended ? 'running' : done === job.items.length ? 'completed' :
    job.items.some(item => item.status === 'cancelled') ? 'cancelled' : done ? 'partial' : 'failed'
  return {
    jobId: job.jobId, chat: job.chat, quality: job.quality, status, bytes, size,
    percent: size ? Math.floor(bytes * 100 / size) : 0, bytesPerSecond: speed,
    etaSeconds: status === 'completed' ? 0 : speed && !job.ended ? Math.ceil((size - bytes) / speed) : null,
    items: job.items.map(({ file, key, stamp, ...item }) => ({
      ...item, ...(complete(item) ? { file: join(basename(job.root), file), path: join(job.root, file) } : {}),
    })),
  }
}

export class Downloads {
  private queue = new DownloadQueue()
  private running = new Map<string, Running>()
  private transfers = new Map<string, Transfer>()
  private closing = new AbortController()

  private async fetch(ctx: Context, chat: string | undefined, ids: number[], quality: Quality, signal: AbortSignal) {
    if (!chat) return ctx.channel.media(ids, quality, signal)
    if (!('live' in ctx.channel) || !ctx.channel.live) throw new AtlasError('Live Telegram connection required.')
    return chatMedia(chat, ids, quality, ctx.channel.live, ctx.store, signal)
  }

  private async transfer(ctx: Context, job: Job, item: Item, source: Source, signal: AbortSignal) {
    const { root, managed, quality } = job
    const key = identity(source)
    const cacheId = 'media-cache:' + digest([root, job.accountId])
    const limit = Number(process.env.ATLAS_DOWNLOAD_CACHE_MIB ?? 4096) * 1024 ** 2
    const ttl = Number(process.env.ATLAS_DOWNLOAD_CACHE_HOURS ?? 168) * 3_600_000
    if (![limit, ttl].every(n => Number.isSafeInteger(n) && n >= 0)) throw new AtlasError('Invalid download cache limits.')
    const entries = () => ctx.store.get<Cache[]>(cacheId) ?? []
    source.check()
    const hit = entries().find(e => e.key === key && Date.now() - e.saved < ttl && e.size <= limit)
    if (hit && stamp(root, hit.file, source.size) === hit.stamp) {
      Object.assign(item, { file: hit.file, bytes: source.size, stamp: hit.stamp, status: 'cached' })
      return
    }
    const token = digest([root, key])
    let flight = this.transfers.get(token)
    if (!flight) {
      const controller = new AbortController()
      const listeners = new Map<Item, Job>()
      const file = item.file
      const release = ctx.store.claimDownload(token)
      const done = this.queue.run(source.type, source.size, controller.signal, async attempt => {
        if (attempt) {
          const fresh = await this.fetch(ctx, managed ? undefined : job.chat, [item.id], quality, controller.signal)
          const next = fresh.items.get(item.id)
          if (!next || next instanceof Error || identity(next) !== key) throw changed()
          source = next
        }
        let prior: number | undefined
        await writeDownload(root, file, source, controller.signal, bytes => {
          for (const [row, owner] of listeners) {
            if (prior !== undefined) owner.transferred += bytes - prior
            row.bytes = bytes
            row.status = 'downloading'
          }
          prior = bytes
        }, ctx.store)
        source.check()
        const mark = stamp(root, file, source.size)
        if (!mark) throw changed()
        if (ttl && limit >= source.size) {
          const saved = Date.now()
          let total = source.size
          // ponytail: bound the encrypted index to 512 references. Eviction never deletes user files.
          const keep = entries().filter(e => e.key !== key && saved - e.saved < ttl && (total += e.size) <= limit)
          ctx.store.set(cacheId, [{ key, file, size: source.size, stamp: mark, saved }, ...keep.slice(0, 511)], ttl)
        }
      }).finally(() => {
        this.transfers.delete(token)
        release()
      })
      flight = { controller, listeners, done, file }
      this.transfers.set(token, flight)
    }
    item.file = flight.file
    flight.listeners.set(item, job)
    let detach: () => void
    const cancelled = new Promise<never>((_, reject) => {
      detach = () => {
        flight.listeners.delete(item)
        if (!flight.listeners.size) flight.controller.abort()
        else reject(signal.reason)
      }
      signal.addEventListener('abort', detach, { once: true })
    })
    try {
      await Promise.race([flight.done, cancelled])
      source.check()
      signal.throwIfAborted()
      item.stamp = stamp(root, item.file, source.size)
      if (!item.stamp) throw changed()
      item.bytes = source.size
      item.status = 'completed'
    } finally {
      signal.removeEventListener('abort', detach!)
      flight.listeners.delete(item)
    }
  }

  async start(ctx: Context, chat: string | undefined, ids: number[], quality: Quality, background: boolean, prior?: Job) {
    const controller = new AbortController()
    setMaxListeners(0, controller.signal)
    const unique = [...new Set(ids)]
    const signal = this.closing.signal
    const batch = await this.queue.run('metadata', 0, signal, () => this.fetch(ctx, chat, unique, quality, signal))
    signal.throwIfAborted()
    batch.check()
    if (!ctx.mediaRoot || !lstatSync(ctx.mediaRoot).isDirectory() || relative(ctx.mediaRoot, realpathSync.native(ctx.mediaRoot))) {
      throw new AtlasError('Unsafe media folder.')
    }
    const root = resolve(ctx.mediaRoot, ctx.store.downloadFolder(batch.accountId))
    if (prior && (prior.accountId !== batch.accountId || prior.chat !== batch.chat || prior.root !== root)) throw changed()
    mkdirSync(root, { recursive: true, mode: 0o700 })
    if (!lstatSync(root).isDirectory()) throw new AtlasError('Unsafe download folder.')
    const job: Job = {
      jobId: prior?.jobId ?? randomUUID(), accountId: batch.accountId, chat: batch.chat, managed: !chat,
      root, quality, started: Date.now(), transferred: 0,
      items: unique.map((id, i): Item => {
        const source = batch.items.get(id)
        const old = prior?.items[i]
        if (!source || source instanceof Error || old?.key && old.key !== identity(source)) {
          return { id, file: '', status: 'failed', bytes: 0, size: 0, key: old?.key,
            error: source instanceof Error ? safeError(source) : changed().message }
        }
        if (old && complete(old) && old.stamp && stamp(root, old.file, source.size) === old.stamp) return old
        const reuse = old && !complete(old) && old.file && resumable(root, old.file, source, ctx.store)
        const file = reuse ? old.file : (chat ? 'chat-' : 'post-') + id + '-' + randomUUID() + source.extension
        const { size, type, mimeType, date, originalName } = source
        return { id, file, status: 'queued', bytes: 0, key: identity(source), size, type, mimeType, date, originalName }
      }),
    }
    if (this.running.has(job.jobId)) throw new AtlasError('Download already running.')
    const save = () => ctx.store.set('download-job:' + job.jobId, job, week)
    const unlock = ctx.store.claimDownload(job.jobId)
    try { save() } catch (error) { unlock(); throw error }
    const done = Promise.all(job.items.map(async item => {
      const source = batch.items.get(item.id)
      if (!source || source instanceof Error || item.status !== 'queued') return
      try { await this.transfer(ctx, job, item, source, controller.signal) }
      catch (error) {
        item.status = controller.signal.aborted ? 'cancelled' : 'failed'
        item.error = controller.signal.aborted ? 'Download cancelled.' : safeError(error)
      }
    })).then(() => {
      job.ended = Date.now()
      save()
    }).finally(() => {
      this.running.delete(job.jobId)
      unlock()
    })
    this.running.set(job.jobId, { job, controller, check: batch.check, done })
    if (background) void done.catch(() => console.error('Could not persist download status.'))
    else await done
    return snapshot(job, batch.check)
  }

  async control(ctx: Context, jobId: string, action: 'status' | 'cancel' | 'resume', managedAllowed: boolean, background = true) {
    const running = this.running.get(jobId)
    const job = running?.job ?? ctx.store.get<Job>('download-job:' + jobId)
    if (!job || (job.managed && !managedAllowed)) throw new AtlasError('Unknown or unavailable download.')
    if (running) {
      if (action === 'cancel') {
        running.controller.abort()
        await running.done
      }
      return snapshot(job, running.check)
    }
    if (!job.ended) ctx.store.assertDownloadIdle(jobId)
    const chat = job.managed ? undefined : job.chat
    const ids = job.items.map(i => i.id)
    if (action === 'resume') return this.start(ctx, chat, ids, job.quality, background, job)
    const signal = this.closing.signal
    const batch = await this.queue.run('metadata', 0, signal, () => this.fetch(ctx, chat, ids, job.quality, signal))
    signal.throwIfAborted()
    if (batch.accountId !== job.accountId || batch.chat !== job.chat ||
        resolve(ctx.mediaRoot, ctx.store.downloadFolder(batch.accountId)) !== job.root) throw changed()
    for (const [i, item] of job.items.entries()) {
      const source = batch.items.get(item.id)
      if (!job.ended && !complete(item)) item.status = 'cancelled'
      if (item.key && (!source || source instanceof Error || identity(source) !== item.key ||
          complete(item) && item.stamp !== stamp(job.root, item.file, item.size))) {
        job.items[i] = { id: item.id, file: '', bytes: 0, size: 0, status: 'failed', error: changed().message }
      }
    }
    job.ended ??= Date.now()
    return snapshot(job, batch.check)
  }

  async close() {
    this.closing.abort()
    this.closing = new AbortController()
    for (const run of this.running.values()) run.controller.abort()
    await Promise.allSettled([...this.running.values()].map(r => r.done))
  }
}
