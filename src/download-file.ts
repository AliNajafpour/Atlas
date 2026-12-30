import { createHash } from 'node:crypto'
import { constants, linkSync, lstatSync, readdirSync, realpathSync, statfsSync, unlinkSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join, relative } from 'node:path'
import type { Source } from './media.js'
import { AtlasError } from './policy.js'
import type { Store } from './store.js'

const block = 512 * 1024
const week = 7 * 86_400_000
const swept = new Set<string>()
// ponytail: reservations cover one MCP process. Use cross-process quotas if profiles share a disk budget.
const reserved = new Map<bigint, number>()
type Checkpoint = { bytes: number, hash: string }

function checkpointKey(file: string, { accountId, chat, id, mediaId, quality, size }: Source) {
  return 'part:' + createHash('sha256').update(JSON.stringify([file, accountId, chat, id, mediaId, quality, size])).digest('hex')
}

export function resumable(root: string, file: string, source: Source, store: Store) {
  // An abrupt exit before the first complete block can leave an unverified part. Start a new file.
  return !!store.get<Checkpoint>(checkpointKey(file, source)) && !lstatSync(join(root, file), { throwIfNoEntry: false })
}

function sweep(root: string) {
  if (swept.has(root)) return
  swept.add(root)
  for (const name of readdirSync(root)) {
    if (!/^\.(chat|post)-\d+-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.[a-z0-9]+\.part$/.test(name)) continue
    const path = join(root, name)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat?.isFile() && stat.nlink === 1 && stat.mtimeMs < Date.now() - week) {
      try { unlinkSync(path) } catch { /* Another process may still have this part open. */ }
    }
  }
}

export async function writeDownload(root: string, file: string, source: Source, signal: AbortSignal,
  progress: (bytes: number) => void, store: Store) {
  const max = Number(process.env.ATLAS_DOWNLOAD_MAX_MIB ?? 4096)
  if (!Number.isSafeInteger(max) || max <= 0) throw new AtlasError('ATLAS_DOWNLOAD_MAX_MIB must be a positive integer.')
  const { size } = source
  if (!Number.isSafeInteger(size) || size <= 0 || size > max * 1024 ** 2) throw new AtlasError('Invalid file size or download exceeds ' + max + ' MiB.')
  signal.throwIfAborted()
  source.check()
  const dir = lstatSync(root, { bigint: true })
  const unsafe = new AtlasError('Unsafe download destination or conflicting file.')
  if (!dir.isDirectory() || relative(root, realpathSync.native(root)) ||
      !/^[a-z0-9][a-z0-9_-]{0,180}\.[a-z0-9]{1,12}$/i.test(file) || /^(con|prn|aux|nul|com\d|lpt\d)\./i.test(file)) throw unsafe
  sweep(root)
  const final = join(root, file)
  const part = join(root, '.' + file + '.part')
  if (lstatSync(final, { throwIfNoEntry: false })) throw unsafe
  const key = checkpointKey(file, source)
  const prior = lstatSync(part, { bigint: true, throwIfNoEntry: false })
  let saved = prior && store.get<Checkpoint>(key)
  if (prior && (!prior.isFile() || prior.nlink !== 1n || !saved)) throw unsafe
  const flags = constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (prior ? 0 : constants.O_CREAT | constants.O_EXCL)
  const handle = await open(part, flags, 0o600)
  let pending = 0
  let discard = false
  const check = () => {
    try { source.check() } catch (err) {
      discard = (err as NodeJS.ErrnoException)?.code !== 'ECONNRESET'
      throw err
    }
    signal.throwIfAborted()
  }
  const reserve = (change: number) => {
    reserved.set(dir.dev, (reserved.get(dir.dev) ?? 0) + change)
    pending += change
  }
  try {
    const opened = await handle.stat({ bigint: true })
    const unchanged = () => {
      const current = lstatSync(part, { bigint: true, throwIfNoEntry: false })
      return current?.isFile() && current.nlink === 1n && current.ino === opened.ino &&
        current.dev === dir.dev && opened.dev === dir.dev && lstatSync(root, { bigint: true }).ino === dir.ino
    }
    if (!unchanged() || prior && (prior.ino !== opened.ino || prior.dev !== opened.dev)) throw unsafe
    let bytes = 0
    let hash = createHash('sha256')
    try {
      // Only authenticated, aligned bytes can become part of a resumed download.
      if (saved) {
        const buffer = Buffer.allocUnsafe(block)
        if (saved.bytes <= size && saved.bytes % block === 0 && saved.bytes <= opened.size) {
          while (bytes < saved.bytes) {
            check()
            const { bytesRead } = await handle.read(buffer, 0, Math.min(block, saved.bytes - bytes), bytes)
            if (!bytesRead) break
            hash.update(buffer.subarray(0, bytesRead))
            bytes += bytesRead
          }
        }
        if (bytes !== saved.bytes || hash.copy().digest('hex') !== saved.hash) {
          bytes = 0
          hash = createHash('sha256')
          saved = undefined
        }
        await handle.truncate(bytes)
      }
      const disk = statfsSync(root)
      if (size - bytes + (reserved.get(dir.dev) ?? 0) > disk.bavail * disk.bsize) throw new AtlasError('Not enough free disk space.')
      reserve(size - bytes)
      progress(bytes)
      check()
      if (bytes < size) for await (const chunk of source.stream(bytes, signal)) {
        if (chunk.length > pending) {
          discard = true
          throw new AtlasError('Download exceeds the expected size.')
        }
        for (let offset = 0; offset < chunk.length;) {
          check()
          const length = Math.min(chunk.length - offset, block - bytes % block)
          const { bytesWritten } = await handle.write(chunk, offset, length, bytes)
          if (!bytesWritten) throw new AtlasError('Could not write download.')
          hash.update(chunk.subarray(offset, offset + bytesWritten))
          offset += bytesWritten
          bytes += bytesWritten
          reserve(-bytesWritten)
          if (bytes % block === 0) {
            saved = { bytes, hash: hash.copy().digest('hex') }
            // Save every complete block on interruption, and periodically in case of a process crash.
            if (bytes === block || bytes % (32 * block) === 0) store.set(key, saved, week)
          }
        }
        progress(bytes)
        check() // Stop before asking the iterator for another block after revocation.
      }
      check()
      if (bytes !== size) throw Object.assign(new AtlasError('Download interrupted.'), { code: 'ECONNRESET' })
      await handle.close()
      check()
      if (!unchanged() || lstatSync(part).size !== size) throw unsafe
      linkSync(part, final) // Publish atomically without replacing an existing file.
    } catch (err) {
      await handle.close()
      if (unchanged()) {
        if (saved && !discard) store.set(key, saved, week)
        else { unlinkSync(part); store.delete(key) }
      }
      if ((err as NodeJS.ErrnoException)?.code === 'ENOSPC') throw new AtlasError('Not enough free disk space.')
      throw err
    }
    unlinkSync(part)
    if (saved || prior) store.delete(key)
  } finally {
    reserve(-pending)
    await handle.close()
  }
}
