import { extname } from 'node:path'
import { getMarkedPeerId, tl, type FileLocation, type Message, type Peer, type TelegramClient } from '@mtcute/node'
import { AtlasError, settings } from './policy.js'
import { loadEncrypted } from './vault.js'

export type Quality = 'thumbnail' | 'preview' | 'original'
export const downloadParams = (abortSignal: AbortSignal) => ({ timeout: 30_000, maxRetryCount: 0, floodSleepThreshold: 0, abortSignal })
type Target = { accountId: number, chat: string, check: () => void }
export type Batch = Target & { items: Map<number, Source | Error> }
export type Source = Target & {
  id: number, mediaId: string, quality: Quality, type: string, mimeType: string, extension: string,
  originalName: string | null, date: string, size: number,
  stream: (offset: number, signal: AbortSignal) => AsyncIterable<Uint8Array>
}

export function checkDownload(username: string, mode: 'background' | 'native') {
  const result = settings.safeParse(loadEncrypted('settings.dpapi'))
  if (!result.success || result.data.mode !== mode || result.data.username !== username ||
      !result.data.permissions.includes('download')) throw new AtlasError('Channel download permission denied.')
}

const tehran = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Tehran', timeZoneName: 'longOffset', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
})
function messageDate(date: Date) {
  const p = Object.fromEntries(tehran.formatToParts(date).map(part => [part.type, part.value]))
  return p.year + '-' + p.month + '-' + p.day + 'T' + p.hour + ':' + p.minute + ':' + p.second + p.timeZoneName!.slice(3)
}

// Telegram filenames and MIME types are sender-controlled. Never save an arbitrary extension.
const extensions = new Map([
  ['image/jpeg', '.jpg'], ['image/png', '.png'], ['image/gif', '.gif'], ['image/webp', '.webp'], ['image/heic', '.heic'],
  ['video/mp4', '.mp4'], ['video/webm', '.webm'], ['video/x-matroska', '.mkv'], ['video/quicktime', '.mov'], ['video/x-msvideo', '.avi'],
  ['audio/ogg', '.ogg'], ['application/ogg', '.ogg'], ['audio/opus', '.opus'], ['audio/mpeg', '.mp3'], ['audio/mp3', '.mp3'],
  ['audio/mp4', '.m4a'], ['audio/x-m4a', '.m4a'], ['audio/aac', '.aac'], ['audio/flac', '.flac'], ['audio/wav', '.wav'],
  ['application/pdf', '.pdf'], ['text/plain', '.txt'], ['text/csv', '.csv'], ['application/json', '.json'],
  ['application/msword', '.doc'], ['application/vnd.ms-excel', '.xls'], ['application/vnd.ms-powerpoint', '.ppt'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.docx'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xlsx'],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', '.pptx'],
  ['application/zip', '.zip'], ['application/x-zip-compressed', '.zip'], ['application/x-7z-compressed', '.7z'],
  ['application/vnd.rar', '.rar'], ['application/x-rar-compressed', '.rar'], ['application/gzip', '.gz'], ['application/x-tar', '.tar'],
])
const allowed = new Set(extensions.values())

function source(client: TelegramClient, target: Target, message: Message, quality: Quality): Source {
  const media = message.media
  if (!media || !('thumbnails' in media) || message.isService || message.isScheduled) {
    throw new AtlasError('No downloadable attachment in this message.')
  }
  let file: FileLocation = media
  const originalName = media.type === 'photo' ? null : media.fileName
  let mimeType = media.type === 'photo' ? 'image/jpeg' : media.mimeType.toLowerCase().split(';')[0]!.trim()
  if (quality !== 'original') {
    const sizes = media.thumbnails.filter(t => t.raw._ === 'photoSize' || t.raw._ === 'photoSizeProgressive')
      .sort((a, b) => Math.max(a.width, a.height) - Math.max(b.width, b.height))
    const preview = quality === 'preview' && sizes.findLast(t => Math.max(t.width, t.height) <= 800)
    const thumb = preview || sizes[0] || media.thumbnails.find(t => t.raw._ === 'photoStrippedSize')
    if (!thumb) throw new AtlasError('No image preview available. Request original quality.')
    file = thumb
    mimeType = media.type === 'sticker' && thumb.raw._ !== 'photoStrippedSize' ? 'image/webp' : 'image/jpeg'
  }
  const { location, fileSize: size } = file
  if (!size || !Number.isSafeInteger(size) || size < 0 || typeof location === 'function' ||
      !(location instanceof Uint8Array || location._ === 'inputPhotoFileLocation' || location._ === 'inputDocumentFileLocation')) {
    throw new AtlasError('Invalid media location or size.')
  }
  const suffix = extname(originalName ?? '').toLowerCase()
  const extension = extensions.get(mimeType) ?? (allowed.has(suffix) ? suffix : media.type === 'voice' ? '.ogg' : '.bin')
  const variant = location instanceof Uint8Array ? 'inline' : location.thumbSize
  return {
    ...target, id: message.id, date: messageDate(message.date), type: media.type, originalName, quality, size,
    mediaId: media.raw._ + ':' + media.raw.id.toString() + ':' + variant, mimeType, extension,
    async *stream(offset, abortSignal) {
      abortSignal.throwIfAborted()
      if (location instanceof Uint8Array) {
        yield location.subarray(offset)
        return
      }
      // downloadAsIterable prefetches independently and swallows FLOOD_WAIT. Let the shared queue pace each file.
      const primary = size <= 128 * 1024 ? await client.getPrimaryDcId() : undefined
      let dcId = file.dcId
      let migrated = false
      while (offset < size) {
        abortSignal.throwIfAborted()
        // mtcute budgets the requested limit, even for tiny photos. Telegram requires divisors of 1 MiB.
        let limit = 16 * 1024
        while (limit < size - offset && limit < 512 * 1024) limit *= 2
        const kind = !primary ? 'download' : primary === dcId ? 'main' : 'downloadSmall'
        try {
          const chunk = await client.call({ _: 'upload.getFile', location, offset, limit }, {
            ...downloadParams(abortSignal), dcId, kind, timeout: primary ? 30_000 : 60_000,
          })
          if (chunk._ !== 'upload.file') throw new AtlasError('Unsupported Telegram download redirect.')
          if (chunk.bytes.length !== Math.min(limit, size - offset)) {
            throw Object.assign(new AtlasError('Incomplete Telegram chunk.'), { code: 'ECONNRESET' })
          }
          yield chunk.bytes
          offset += chunk.bytes.length
        } catch (error) {
          if (migrated || !tl.RpcError.is(error, 'FILE_MIGRATE_%d')) throw error
          dcId = error.newDc
          migrated = true
        }
      }
    },
  }
}

export async function mediaBatch(client: TelegramClient, peer: tl.TypeInputPeer, ids: number[], quality: Quality,
  target: Target, matches: (chat: Peer) => boolean): Promise<Batch> {
  target.check()
  const requested = new Set(ids)
  const expected = peer._ === 'inputPeerSelf' ? target.accountId : getMarkedPeerId(peer)
  const messages = await client.getMessages(peer, [...requested])
  target.check()
  const items = new Map<number, Source | Error>()
  for (const message of messages) {
    if (!message || !requested.has(message.id)) continue
    try {
      if (items.has(message.id) || message.chat.id !== expected || !matches(message.chat)) {
        throw new AtlasError('Unexpected message origin or ID.')
      }
      items.set(message.id, source(client, target, message, quality))
    } catch (error) {
      items.set(message.id, error instanceof AtlasError ? error : new AtlasError('Invalid media metadata.'))
    }
  }
  for (const id of requested) if (!items.has(id)) items.set(id, new AtlasError('No message in this chat at that ID.'))
  return { ...target, items }
}
