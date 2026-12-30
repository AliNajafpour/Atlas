import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, statfsSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { writeDownload } from '../src/download-file.js'
import { Downloads } from '../src/downloads.js'
import type { Source } from '../src/media.js'
import { AtlasError } from '../src/policy.js'
import type { Context } from '../src/server.js'
import { Store } from '../src/store.js'

const file = 'chat-17-' + randomUUID() + '.mp4'
const part = '.' + file + '.part'
const chunk = Buffer.alloc(512 * 1024, 7)
let root: string
let store: Store
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'atlas-media-'))
  store = new Store(':memory:', randomBytes(32))
  vi.stubEnv('ATLAS_DOWNLOAD_MAX_MIB', undefined)
})
afterEach(() => {
  vi.unstubAllEnvs()
  store.close()
  rmSync(root, { recursive: true, force: true })
})

const video: Source = {
  accountId: 1, chat: 'channel:2', id: 17, quality: 'original', mediaId: 'video:87', originalName: null,
  extension: '.mp4', type: 'video', mimeType: 'video/mp4', date: '', check() {},
  size: chunk.length, async *stream() { yield chunk },
}

function save(source: Partial<Source>, signal = new AbortController().signal, progress = (_: number) => {}, name = file) {
  return writeDownload(root, name, { ...video, ...source }, signal, progress, store)
}

function context(source: Source, db = store): Context {
  const channel = { async media() { return { ...source, items: new Map([[source.id, source]]) } } }
  return { mediaRoot: root, store: db, channel: channel as unknown as Context['channel'] }
}

it('streams a video above 50 MiB to disk without publishing it early', async () => {
  const size = 104 * chunk.length
  let bytes = 0
  await save({ size, async *stream() {
    for (let i = 0; i < 104; i++) {
      expect(bytes).toBe(i * chunk.length)
      expect(existsSync(join(root, file))).toBe(false)
      yield chunk
    }
  } }, undefined, n => { bytes = n })
  expect(bytes).toBe(size)
  expect(statSync(join(root, file)).size).toBe(size)
  expect(existsSync(join(root, part))).toBe(false)
}, 15000)

it.each([false, true])('resumes a disconnected stream at an authenticated boundary (tampered=%s)', async tampered => {
  const size = chunk.length + 2
  await expect(save({ size, async *stream() {
    yield chunk
    yield Buffer.from('x')
    throw new Error('offline')
  } })).rejects.toThrow('offline')
  await expect(save({ size, accountId: 2 })).rejects.toThrow(/conflicting/)
  if (tampered) writeFileSync(join(root, part), Buffer.alloc(chunk.length, 9))
  await save({ size, async *stream(offset) {
    expect(offset).toBe(tampered ? 0 : chunk.length)
    if (!offset) yield chunk
    yield Buffer.from('ok')
  } })
  expect(readFileSync(join(root, file)).equals(Buffer.concat([chunk, Buffer.from('ok')]))).toBe(true)
})

it('retains a cancelled checkpoint and discards it on permission revocation', async () => {
  const controller = new AbortController()
  const size = 2 * chunk.length
  await expect(save({ size, async *stream() {
    yield chunk
    throw new Error('Requested another block after cancellation.')
  } }, controller.signal, n => { if (n) controller.abort() })).rejects.toThrow(/abort/i)
  expect(statSync(join(root, part)).size).toBe(chunk.length)
  let offline = false
  await expect(save({ size, check() {
    if (offline) throw Object.assign(new AtlasError('Connection interrupted.'), { code: 'ECONNRESET' })
  } }, undefined, () => { offline = true })).rejects.toThrow(/interrupted/)
  expect(existsSync(join(root, part))).toBe(true)
  let revoked = false
  await expect(save({ size, check() { if (revoked) throw new AtlasError('Permission denied.') } },
    undefined, n => { revoked = n === size })).rejects.toThrow(/denied/)
  expect(existsSync(join(root, file))).toBe(false)
  expect(existsSync(join(root, part))).toBe(false)
})

it('rejects unsafe paths, hard links and size mismatches, cleaning only expired Atlas parts', async () => {
  const stale = join(root, '.post-98-' + randomUUID() + '.jpg.part')
  const keep = join(root, 'other.part')
  for (const path of [stale, keep]) { writeFileSync(path, 'keep'); utimesSync(path, 1, 1) }
  for (const name of ['../x.mp4', 'x:secret.mp4', 'CON.mp4']) await expect(save({}, undefined, undefined, name)).rejects.toThrow(/Unsafe/)
  await expect(save({ size: chunk.length - 1 })).rejects.toThrow(/exceeds/)
  await expect(save({ size: chunk.length + 1 }, undefined, undefined, 'short.mp4')).rejects.toMatchObject({ code: 'ECONNRESET' })
  expect(existsSync(stale)).toBe(false)
  linkSync(keep, join(root, part))
  await expect(save({})).rejects.toThrow(/Unsafe/)
  expect(readFileSync(keep, 'utf8')).toBe('keep')
  vi.stubEnv('ATLAS_DOWNLOAD_MAX_MIB', '1')
  await expect(save({ size: 1024 ** 2 + 1 })).rejects.toThrow(/1 MiB/)
})

it('reserves available space across concurrent transfers before opening a stream', async () => {
  const disk = statfsSync(root)
  const size = Math.floor(disk.bavail * disk.bsize * 0.7)
  vi.stubEnv('ATLAS_DOWNLOAD_MAX_MIB', String(Math.ceil(size / 1024 ** 2)))
  const competing = vi.fn(async function* () { yield chunk })
  await expect(save({ size, async *stream() {
    await expect(save({ size, stream: competing }, undefined, undefined, 'other.mp4')).rejects.toThrow(/free disk/)
    yield chunk
  } })).rejects.toThrow(/interrupted/)
  expect(competing).not.toHaveBeenCalled()
  await save({}, undefined, undefined, 'other.mp4')
})

it('only lets the owner control an active job and resumes its checkpoint in another client after cancellation', async () => {
  const path = join(root, 'jobs.db')
  const key = randomBytes(32)
  const first = new Store(path, key)
  const second = new Store(path, key)
  const owner = new Downloads()
  const other = new Downloads()
  const offsets: number[] = []
  let ready!: () => void
  const paused = new Promise<void>(resolve => { ready = resolve })
  const source: Source = { ...video, size: 2 * chunk.length, async *stream(offset, signal) {
    offsets.push(offset)
    yield chunk
    if (offsets.length === 1) {
      ready()
      await once(signal, 'abort')
      signal.throwIfAborted()
    }
  } }
  const a = context(source, first)
  const b = context(source, second)
  try {
    const { jobId } = await owner.start(a, undefined, [source.id], 'original', true)
    await paused
    const status = await owner.control(a, jobId, 'status', true)
    expect(status).toMatchObject({ status: 'running', percent: 50, bytes: chunk.length })
    expect(status.bytesPerSecond).toBeGreaterThan(0)
    expect(status.etaSeconds).toBeGreaterThan(0)
    for (const action of ['status', 'cancel', 'resume'] as const) {
      await expect.soft(other.control(b, jobId, action, true), action).rejects.toThrow(/active in another client/)
    }
    expect(await owner.control(a, jobId, 'cancel', true)).toMatchObject({ status: 'cancelled', percent: 50 })
    await owner.close()
    await expect(other.control(b, jobId, 'resume', false)).rejects.toThrow(/unavailable/)
    const wrong = context({ ...source, accountId: 2 }, second)
    await expect(other.control(wrong, jobId, 'resume', true)).rejects.toThrow(/changed/)
    const result = await other.control(b, jobId, 'resume', true, false)
    expect(offsets).toEqual([0, chunk.length])
    expect(result).toMatchObject({ jobId, status: 'completed', percent: 100, etaSeconds: 0 })
    expect(readFileSync(result.items[0]!.path!).equals(Buffer.concat([chunk, chunk]))).toBe(true)
    await expect(other.control(wrong, jobId, 'status', true)).rejects.toThrow(/changed/)
  } finally {
    await Promise.all([owner.close(), other.close()])
    first.close()
    second.close()
  }
})

it('isolates account folders and evicts cache references by age and size without removing saved media', async () => {
  vi.stubEnv('ATLAS_DOWNLOAD_CACHE_MIB', '1')
  vi.stubEnv('ATLAS_DOWNLOAD_CACHE_HOURS', '1')
  const downloads = new Downloads()
  const get = async (id: number, accountId = 1) =>
    (await downloads.start(context({ ...video, id, accountId }), undefined, [id], 'original', false)).items[0]!
  const original = await get(1)
  expect((await get(1, 2)).path).toContain(store.downloadFolder(2))
  expect(await get(1)).toMatchObject({ status: 'cached', path: original.path })
  await get(2)
  await get(3)
  expect((await get(2)).status).toBe('cached')
  expect((await get(1)).status).toBe('completed')
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(Date.now() + 3_600_001)
    expect((await get(1)).status).toBe('completed')
  } finally { vi.useRealTimers() }
  expect(existsSync(original.path!)).toBe(true)
})
