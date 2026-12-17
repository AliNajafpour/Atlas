import { readFileSync, lstatSync } from 'node:fs'
import type { Store } from './store.js'
import type { Channel, Post } from './telegram.js'
import type { BackgroundChannel } from './background.js'
import { AtlasError } from './policy.js'

export type Snapshot = { posts: Post[], asOf: string }
type Archive = Snapshot & { complete: boolean, through: number | null }
// ponytail: one encrypted snapshot fits personal channels. Move to indexed per-post rows for large archives.
export function archived(store: Store): Archive {
  return store.get<Archive>('archive') ?? { posts: [], asOf: '', complete: false, through: null }
}

function rememberOrigins(store: Store, prior: Map<number, Post>, rows: Post[]) {
  return rows.map(p => ({ ...p, reactions: p.measuredAt ? p.reactions : p.reactions ?? prior.get(p.id)?.reactions ?? null,
    forwarded: p.forwarded ?? (store.get('authored:' + p.id) ? false : null) }))
}

export function merge(store: Store, rows: Post[], asOf: string, entire = false) {
  const old = archived(store)
  const floor = rows.at(-1)?.id ?? Infinity
  const head = rememberOrigins(store, new Map(old.posts.map(p => [p.id, p])), rows)
  const joined = old.posts.length > 0 && floor <= old.posts[0]!.id
  store.set('archive', { ...old, posts: entire ? head : head.concat(old.posts.filter(p => p.id < floor)), asOf,
    complete: entire || (old.complete && joined), through: entire ? null : old.through }, null)
}

export async function sync(store: Store, channel: Channel | BackgroundChannel, full: boolean) {
  const old = archived(store)
  const before = full ? undefined : old.through ?? undefined
  const stopAt = !full && old.complete ? old.posts[0]?.id : undefined
  const { posts, next } = await channel.scan(before, stopAt)
  const asOf = new Date().toISOString()
  if (archived(store).asOf !== old.asOf) throw new AtlasError('Archive changed during sync. Repeat the sync.')
  // Replace exactly the range Telegram visited, including edits and removed posts.
  const retained = old.posts.filter(p => (before && p.id >= before) ||
    (next !== null && p.id < next) || (stopAt && !next && p.id < (posts.at(-1)?.id ?? 0)))
  const prior = new Map(old.posts.map(p => [p.id, p]))
  const updated = rememberOrigins(store, prior, posts)
  const all = retained.concat(updated).sort((a, b) => b.id - a.id)
  const archive = { asOf, posts: all, through: next, complete: next === null }
  store.set('archive', archive, null)
  store.delete('recent')
  return { asOf, fetched: posts.length, stored: all.length, complete: archive.complete, next,
    continuation: next === null ? undefined : 'Call sync_archive again without full to continue.' }
}

export function search(store: Store, query: string, count: number, before?: number) {
  const { posts, ...coverage } = archived(store)
  const needle = query.normalize('NFKC').toLowerCase()
  const hits = posts.filter(p => (!before || p.id < before) && p.text.normalize('NFKC').toLowerCase().includes(needle))
  const page = hits.slice(0, count)
  return { ...coverage, stored: posts.length, matches: hits.length, posts: page, nextBefore: hits.length > count ? page.at(-1)?.id : undefined }
}

export function writing(posts: Post[], count: number, guide?: string, originalsOnly = false) {
  const texts = posts.filter(p => p.text.trim() && (p.forwarded === false || (!originalsOnly && p.forwarded == null)))
  const lengths = texts.map(p => [...p.text.trim()].length).sort((a, b) => a - b)
  let instructions: string | undefined
  if (guide) {
    try {
      const file = lstatSync(guide)
      if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1 || file.size > 64000) throw new AtlasError('Invalid local writing guide.')
      instructions = readFileSync(guide, 'utf8')
    } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
  }
  return {
    guide: instructions, mayIncludeForwards: texts.some(p => p.forwarded == null),
    style: { samples: texts.length, medianCharacters: lengths.length ? (lengths[Math.floor((lengths.length - 1) / 2)]! + lengths[Math.floor(lengths.length / 2)]!) / 2 : null,
      withTags: texts.filter(p => /(^|\s)#[\p{L}\d_]/u.test(p.text)).length,
      withEmoji: texts.filter(p => /\p{Extended_Pictographic}/u.test(p.text)).length,
      captions: texts.filter(p => p.media && p.media !== 'webpage').length },
    examples: texts.slice(0, count),
  }
}
