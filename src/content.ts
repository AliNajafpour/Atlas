import { createHash } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, extname, isAbsolute, relative, resolve } from 'node:path'
import { thtml } from '@mtcute/html-parser'
import { z } from 'zod'
import { AtlasError, scheduleTime } from './policy.js'

export const content = z.strictObject({
  text: z.string().max(16_384).default(''),
  format: z.enum(['text', 'html']).default('text'),
  files: z.array(z.string().min(1)).max(10).default([]).describe('Relative paths inside this profile’s media folder.'),
  scheduleAt: z.string().min(1).optional().describe('Future ISO timestamp with offset, e.g. +03:30 for Tehran.'),
})
export type Content = z.infer<typeof content>

export function formattedText(text: string, format: Content['format'], caption: boolean) {
  const parsed = format === 'html' ? thtml(text) : { text, entities: [] }
  if (!caption && !parsed.text.trim()) throw new AtlasError('Post text is empty.')
  const limit = caption ? 1024 : 4096
  if (parsed.text.length > limit) throw new AtlasError('Text exceeds ' + limit + ' UTF-16 units.')
  return parsed
}

function within(root: string, child: string) {
  const path = relative(root, child)
  return path && !isAbsolute(path) && !path.startsWith('..')
}

async function attachment(root: string, name: string, remaining: number, downloadFolder?: string) {
  if (isAbsolute(name) || name.includes(':') || name.split(/[\\/]/).some(part => part.startsWith('.'))) {
    throw new AtlasError('Use a relative file inside the media folder.')
  }
  const path = resolve(root, name)
  const base = await realpath(root)
  const target = await realpath(path)
  const folder = relative(base, target).split(/[\\/]/)[0]!
  if (!within(root, path) || (await lstat(root)).isSymbolicLink() || !within(base, target) ||
      /^atlas-[a-f0-9]{24}$/i.test(folder) && folder !== downloadFolder) {
    throw new AtlasError('Media path escapes the allowed folder.')
  }
  const extension = extname(name).toLowerCase()
  const handle = await open(path, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > remaining) {
      throw new AtlasError('Use regular nonempty files totaling at most 50 MiB.')
    }
    const bytes = await handle.readFile()
    const png = extension === '.png' && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    const jpg = ['.jpeg', '.jpg'].includes(extension) && bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
    const mp4 = extension === '.mp4' && bytes.toString('ascii', 4, 8) === 'ftyp'
    const pdf = extension === '.pdf' && bytes.toString('ascii', 0, 5) === '%PDF-'
    if (!png && !jpg && !mp4 && !pdf) throw new AtlasError('Use PNG, JPEG, MP4 or PDF files matching their extensions.')
    const kind = pdf ? 'document' : mp4 ? 'video' : 'photo'
    if (kind === 'photo' && bytes.length > 10 * 1024 * 1024) throw new AtlasError('Photos are limited to 10 MiB.')
    return { bytes, name: basename(name), kind, sha256: createHash('sha256').update(bytes).digest('hex') }
  } finally {
    await handle.close()
  }
}

export async function prepare(input: Content, mediaRoot: string, downloadFolder?: string) {
  const text = formattedText(input.text, input.format, input.files.length > 0)
  const scheduled = scheduleTime(input.scheduleAt)
  let remaining = 50 * 1024 * 1024
  const files = []
  for (const file of input.files) {
    const item = await attachment(mediaRoot, file, remaining, downloadFolder)
    remaining -= item.bytes.length
    files.push(item)
  }
  if (files.length > 1 && files.some(file => file.kind === 'document')) {
    throw new AtlasError('Send a PDF separately. Albums can contain photos and videos.')
  }
  const preview = {
    ...input, plainText: text.text, scheduleAt: scheduled?.toISOString(),
    attachments: files.map(({ name, kind, sha256 }) => ({ name, kind, sha256 })),
  }
  return { files, text, preview }
}
export type Prepared = Awaited<ReturnType<typeof prepare>>
