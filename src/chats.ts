import { createHash } from 'node:crypto'
import type { Message, Peer as TelegramPeer } from '@mtcute/node'
import { dialogOf, type LiveReader } from './live.js'
import { mediaBatch, type Quality } from './media.js'
import { groupPosts, summarizePosts } from './reports.js'
import type { Store } from './store.js'
import { z } from 'zod'
import { AtlasError } from './policy.js'
import { checkCache, restorePeers, snapshotPeers, workspace, type Run } from './gotd.js'
import { loadBackground, verifyAccount } from './background.js'
import { loadEncrypted, saveEncrypted } from './vault.js'

const peer = z.object({ type: z.enum(['user', 'chat', 'channel']), id: z.int().positive(), name: z.string().default(''), username: z.string().optional() })
type Peer = z.infer<typeof peer>
export type Dialog = Peer & { key: string }
const accessFile = 'dialogs.dpapi'
export const chatLevel = z.enum(['blocked', 'read', 'media', 'write'])
// Profiles from 0.4 and earlier stored write access under the name "review".
const savedLevel = chatLevel.or(z.literal('review').transform(() => 'write' as const))
export const grantMinutes = z.int().min(1).max(10_080)
const chatKey = z.string().regex(/^(user|chat|channel):[1-9]\d{0,15}$/)
export const accessSchema = z.strictObject({
  mode: z.enum(['selected', 'on-demand']),
  modeUntil: z.int().positive().optional(),
  rules: z.record(chatKey, z.union([savedLevel, z.strictObject({ level: savedLevel, until: z.int().positive() })])),
})
export type Access = z.infer<typeof accessSchema>
export function policy(account: number): Access {
  const saved = loadEncrypted(accessFile)
  if (saved === undefined) return { mode: 'selected', rules: {} }
  const record = z.object({ account: z.literal(account), access: accessSchema }).parse(saved)
  const access = record.access
  if (access.modeUntil !== undefined && Date.now() >= access.modeUntil) {
    access.mode = 'selected'
    delete access.modeUntil
  }
  return access
}
export function saveAccess(account: number, access: Access) {
  saveEncrypted(accessFile, { account, access: accessSchema.parse(access) })
}

export function level(access: Access, key: string) {
  const rule = access.rules[key]
  if (typeof rule === 'object') return Date.now() < rule.until ? rule.level : 'blocked'
  return rule ?? (access.mode === 'on-demand' && (!access.modeUntil || Date.now() < access.modeUntil) ? 'write' : 'blocked')
}

export function describeAccess(account: number) {
  const access = policy(account)
  return {
    mode: access.mode, expiresAt: access.modeUntil ? new Date(access.modeUntil).toISOString() : undefined,
    chats: Object.entries(access.rules).map(([chat, rule]) => ({
      chat, level: level(access, chat), expiresAt: typeof rule === 'object' ? new Date(rule.until).toISOString() : undefined,
    })),
  }
}

async function listDialogs(run: Run) {
  let limited = false
  const dialogs = new Map<string, Dialog>()
  // ponytail: gotd lacks dialog cursors. Use a paginated adapter for folders over 1,000 dialogs.
  for (const archived of [false, true]) {
    const result = z.object({ chats: z.array(z.object({ peer: z.unknown() })).nullable() })
      .parse(await run(['chats', 'list', '--limit', '1000', ...(archived ? ['--archived'] : [])]))
    if (result.chats?.length === 1000) limited = true
    for (const item of result.chats ?? []) {
      const p = peer.safeParse(item.peer)
      if (!p.success) continue
      const key = p.data.type + ':' + p.data.id
      dialogs.set(key, { ...p.data, key })
    }
  }
  return { items: [...dialogs.values()], limited }
}
function normalized(value: string) {
  return value.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}\p{Cf}]+/gu, ' ').trim()
}
export function matches(dialogs: Dialog[], name: string, exact: boolean) {
  const raw = name.trim()
  if (/^(channel|user|chat):\d+$/.test(raw)) return dialogs.filter(p => p.key === raw)
  if (raw.startsWith('@')) return dialogs.filter(p => p.username && p.username.toLowerCase() === raw.slice(1).toLowerCase())
  const q = normalized(raw)
  if (!q) return []
  return dialogs.filter(p => [p.name, p.username ?? ''].some(s => exact ? normalized(s) === q : normalized(s).includes(q)))
}

const history = z.object({
  peer: z.object({ type: z.string(), id: z.int(), name: z.string().optional(), username: z.string().optional() }),
  messages: z.array(z.object({
    id: z.int().positive(), date: z.int().positive(), out: z.boolean(),
    from: z.object({ type: z.string(), id: z.int() }).optional(),
    text: z.string().default(''), media: z.string().optional(),
  })).nullable(),
})
export function messages(data: unknown, dialog: Peer, account: number) {
  const result = history.parse(data)
  if (!result.messages?.length) return []
  if (result.peer.id !== dialog.id || result.peer.type !== dialog.type) throw new AtlasError('Message origin mismatch.')
  return result.messages.map(m => ({
    id: m.id, date: new Date(m.date * 1000).toISOString(),
    mine: m.from ? m.from.type === 'user' && m.from.id === account : dialog.type !== 'channel' && m.out,
    text: m.text, media: m.media,
  })).sort((a,b) => b.id - a.id)
}

type Lookup = { store: Store, refresh?: boolean, live?: LiveReader, signal?: AbortSignal }
type Index = { scope: string, items: Dialog[], peers: string, limited: boolean, indexedAt: string }
const indexKey = 'chat-index'

async function dialogs<T>(owner: boolean,
  fn: (items: Dialog[], run: Run, dir: string, id: number, meta: { cached: boolean, limited: boolean, indexedAt: string }) => Promise<T>,
  lookup?: Lookup, name?: string) {
  const { accountId, session, proxyLink, channelId } = loadBackground()
  const access = policy(accountId)
  if (!owner && access.mode === 'selected' && !Object.keys(access.rules).some(k => level(access, k) !== 'blocked')) {
    throw new AtlasError('No chat access. Ask the user in chat which access to grant. Never expand access automatically.')
  }
  return workspace(proxyLink, session, async (run, dir) => {
    await verifyAccount(run, accountId)
    const current = policy(accountId)
    const visible = (items: Dialog[], rules: Access) => items.filter(p =>
      p.key !== 'channel:' + channelId && (owner || level(rules, p.key) !== 'blocked'))
    const scope = createHash('sha256').update(JSON.stringify([accountId, channelId, session, current])).digest('hex')
    const index = lookup && !lookup.refresh ? lookup.store.get<Index>(indexKey) : undefined
    if (index?.scope === scope) {
      const items = visible(index.items, current)
      if (!name || matches(items, name, true).length) {
        if (name) restorePeers(dir, index.peers)
        return fn(items, run, dir, accountId, { cached: true, limited: index.limited, indexedAt: index.indexedAt })
      }
    }
    const result = await listDialogs(run)
    const indexedAt = new Date().toISOString()
    const latest = policy(accountId)
    const items = visible(result.items, latest)
    if (lookup && JSON.stringify(current) === JSON.stringify(latest)) {
      const peers = snapshotPeers(dir, items)
      const now = Date.now()
      let end = Math.min(now + 5 * 60_000, latest.modeUntil ?? Infinity)
      for (const rule of Object.values(latest.rules)) {
        if (typeof rule === 'object' && rule.until > now) end = Math.min(end, rule.until)
      }
      if (peers && end > now) lookup.store.set(indexKey, { scope, items, peers, limited: result.limited, indexedAt }, end - now)
    }
    return fn(items, run, dir, accountId, { cached: false, limited: result.limited, indexedAt })
  })
}

function resolveChat(items: Dialog[], name: string) {
  const found = matches(items, name, true)
  if (found.length !== 1) throw new AtlasError(found.length ? 'Ambiguous name. Ask the user in chat for a unique @username or exact chat key.' : 'No exact match in the available chats. Ask the user in chat to clarify the destination or access.')
  return found[0]!
}

async function directDialog(name: string, lookup?: Lookup) {
  if (!lookup?.live || !/^@[a-z][a-z0-9_]{0,31}$/i.test(name)) return
  const access = policy(loadBackground().accountId)
  if (access.mode === 'selected' && !Object.keys(access.rules).some(k => level(access, k) !== 'blocked')) {
    throw new AtlasError('No chat access. Ask the user in chat which access to grant.')
  }
  const target = await lookup.live.lookup(name.slice(1), false, lookup.refresh, lookup.signal)
  if (target) {
    const prior = lookup.store.get<Index>(indexKey)
    if (prior && matches(prior.items, name, true).some(p => p.key !== target.dialog.key)) {
      throw new AtlasError('Username changed ownership. Check the destination.')
    }
  }
  return target
}

export async function findChats(name: string, lookup?: Lookup, offset = 0) {
  const target = await directDialog(name, lookup)
  if (target) return { chats: offset ? [] : [target.dialog], nextOffset: null, cached: false, limited: false, indexedAt: new Date().toISOString() }
  return dialogs(false, async (items, _, __, ___, meta) => {
    const found = matches(items, name, false)
    return { chats: found.slice(offset, offset + 20), nextOffset: found.length > offset + 20 ? offset + 20 : null, ...meta }
  }, lookup)
}

export async function requestAccess(input: { mode?: Access['mode'], chat?: string, level?: z.infer<typeof chatLevel>, minutes?: number }) {
  const { mode, chat, level: grant } = input
  const minutes = grantMinutes.optional().parse(input.minutes)
  if (minutes && (mode === 'selected' || grant === 'blocked')) throw new AtlasError('Only grants can be temporary.')
  const expiry = () => minutes ? Date.now() + minutes * 60_000 : undefined
  if (mode && !chat && !grant) {
    const { accountId } = loadBackground()
    const modeUntil = expiry()
    saveAccess(accountId, { ...policy(accountId), mode, modeUntil })
    return { mode, expiresAt: modeUntil ? new Date(modeUntil).toISOString() : undefined }
  }
  if (!chat || !grant || mode) throw new AtlasError('Specify mode alone, or chat and level together.')
  const save = (account: number, key: string) => {
    const access = policy(account)
    const until = expiry()
    access.rules[key] = until ? { level: grant, until } : grant
    saveAccess(account, access)
    return { chat: key, level: grant, expiresAt: until ? new Date(until).toISOString() : undefined }
  }
  if (grant === 'blocked' && chatKey.safeParse(chat).success) return save(loadBackground().accountId, chat)
  return dialogs(true, async (items, _, __, account) => {
    return save(account, resolveChat(items, chat).key)
  })
}

async function withDialog<T>(name: string, operation: 'read' | 'write',
  fn: (dialog: Dialog, run: Run, dir: string, accountId: number) => Promise<T>, lookup?: Lookup) {
  return dialogs(false, async (items, run, dir, accountId, meta) => {
    const target = resolveChat(items, name)
    const check = () => {
      const current = level(policy(accountId), target.key)
      if (current === 'blocked' || operation === 'write' && current !== 'write') throw new AtlasError('Chat permission denied.')
      checkCache(dir, target.id, target.type)
    }
    if (operation === 'write') check()
    const result = await fn(target, async args => {
      check()
      const data = await run(args)
      if (meta.cached && (args[0] === 'history' || args[0] === 'context')) {
        const live = history.parse(data)
        const identity = peer.safeParse(live.peer)
        if (live.messages?.length && (!identity.success || identity.data.id !== target.id ||
            identity.data.type !== target.type || !matches([{ ...identity.data, key: target.key }], name, true).length)) {
          lookup?.store.delete(indexKey)
          throw new AtlasError('Chat identity changed. Refresh the chat list before retrying.')
        }
      }
      return data
    }, dir, accountId)
    if (operation !== 'write') check()
    return result
  }, lookup, name)
}

function outgoing(m: Message, account: number) {
  const from = m.raw.fromId
  return from ? from._ === 'peerUser' && from.userId === account : m.chat.type === 'user' && !!m.isOutgoing
}

export async function readChat(name: string, mine = false, count = 5, query = '', before?: number, lookup?: Lookup) {
  const live = lookup?.live
  const direct = await directDialog(name, lookup)
  async function collect<T extends { id: number, mine: boolean, text: string }>(fetch: (size: number, cursor?: number) => Promise<T[]>) {
    const rows: T[] = []
    let cursor = before
    let nextBefore: number | null = null
    for (let i = 0; i < 10; i++) {
      const limit = query || mine ? 100 : count
      const page = await fetch(limit, cursor)
      for (const m of page) {
        if ((!mine || m.mine) && (!query || m.text.toLowerCase().includes(query.toLowerCase()))) rows.push(m)
        if (rows.length === count) break
      }
      nextBefore = rows.length === count ? rows.at(-1)!.id : page.length < limit ? null : page.at(-1)!.id
      if (nextBefore === null || rows.length === count) break
      cursor = nextBefore
    }
    return { rows, nextBefore }
  }
  async function channelPage(target: NonNullable<Awaited<ReturnType<LiveReader['resolve']>>>) {
    const { rows, nextBefore } = await collect((size, cursor) => live!.page(target, size, cursor))
    const posts = groupPosts(rows)
    return { dialog: target.dialog, messages: rows, nextBefore, source: 'telegram-api',
      measuredAt: new Date().toISOString(), analysis: summarizePosts(posts),
      albums: posts.filter(p => p.album).map(p => ({ id: p.id, messageIds: p.messageIds })) }
  }
  if (direct && 'channel' in direct) return channelPage(direct)
  if (live && direct) {
    const { dialog, peer } = direct
    const client = await live.connect()
    const { rows, nextBefore } = await collect(async (limit, cursor) => {
      const account = live.checkDialog(dialog)
      const page = await client.getHistory(peer.inputPeer, { limit, offset: cursor ? { id: cursor, date: 0 } : undefined })
      live.checkDialog(dialog)
      return page.map(m => {
        if (m.chat.id !== peer.id || m.chat.username?.toLowerCase() !== dialog.username?.toLowerCase() || cursor && m.id >= cursor) {
          throw new AtlasError('Unexpected message origin or ID.')
        }
        return { id: m.id, date: m.date.toISOString(), mine: outgoing(m, account), text: m.text, media: m.media?.type }
      })
    })
    return { dialog, messages: rows, nextBefore }
  }
  return withDialog(name, 'read', async (dialog, run, _, account) => {
    if (live && dialog.type === 'channel' && dialog.username) {
      const target = await live.resolve(dialog.username, false, lookup?.refresh)
      if (target && target.dialog.key !== dialog.key) throw new AtlasError('Channel identity changed.')
      if (target) return channelPage(target)
    }
    const result = []
    const address = 'id:' + dialog.id
    for (let i = 0; i < 10; i++) {
      const args = before ? ['context', address, String(before), '--radius', '49'] : ['history', address, '--limit', '100']
      const batch = messages(await run(args), dialog, account).filter(m => !before || m.id < before)
      for (const m of batch) {
        if ((!mine || m.mine) && (!query || m.text.toLowerCase().includes(query.toLowerCase()))) result.push(m)
        if (result.length >= count) return { dialog, messages: result, nextBefore: m.id }
      }
      if (!batch.length || (!before && batch.length < 100)) return { dialog, messages: result, nextBefore: null }
      before = batch.at(-1)!.id
    }
    return { dialog, messages: result, nextBefore: before }
  }, lookup)
}

async function liveTarget(name: string, live: LiveReader, store: Store, operation: 'media' | 'write', signal?: AbortSignal) {
  const direct = await directDialog(name, { live, store, refresh: operation === 'write', signal })
  if (direct) return { dialog: direct.dialog, peer: 'channel' in direct ? direct.channel : direct.peer }
  if (name.startsWith('@')) throw new AtlasError('No matching dialog.')
  const client = await live.connect(signal)
  const { accountId, channelId } = live.checkConnection()
  const access = policy(accountId)
  const keys = Object.keys(access.rules).filter(k => k !== 'channel:' + channelId && level(access, k) !== 'blocked')
  if (access.mode === 'selected' && !keys.some(k => level(access, k) === 'write' || level(access, k) === operation)) {
    throw new AtlasError('Chat permission denied.')
  }
  const cached = live.mediaPeer
  // Reuse a display name only if a second permitted peer cannot have the same name.
  const only = access.mode === 'selected' && keys.length === 1 ? keys[0] : undefined
  if (operation === 'media' && cached && cached.until > Date.now() &&
      (cached.dialog.key === name || cached.name === name && cached.dialog.key === only)) return cached
  const found = new Map<string, { dialog: Dialog, peer: TelegramPeer }>()
  // Check both folders for duplicate display names. Never pick the first match.
  const exactKey = chatKey.safeParse(name).success
  for await (const { peer } of client.iterDialogs({ archived: 'keep' })) {
    const dialog = dialogOf(peer)
    if (dialog.key !== 'channel:' + channelId && level(access, dialog.key) !== 'blocked' && matches([dialog], name, true).length) {
      found.set(dialog.key, { dialog, peer })
      if (exactKey || found.size > 1 || only) break
    }
  }
  const match = resolveChat([...found.values()].map(item => item.dialog), name)
  const target = found.get(match.key)!
  if (operation === 'media') live.mediaPeer = { ...target, name, until: Date.now() + 300_000 }
  return target
}

export async function chatMedia(name: string, ids: number[], quality: Quality, live: LiveReader, store: Store, signal: AbortSignal) {
  const { dialog, peer } = await liveTarget(name, live, store, 'media', signal)
  const client = await live.connect(signal)
  const check = () => live.checkDialog(dialog, 'media')
  return mediaBatch(client, peer.inputPeer, ids, quality, { accountId: check(), chat: dialog.key, check }, chat => {
    if ((chat.type === 'user' ? !chat.isDeleted : chat.isMember) && matches([dialogOf(chat)], name, true).length) return true
    live.mediaPeer = undefined
    return false
  })
}

export async function changeChat(name: string, action: 'send' | 'edit' | 'delete', id: number | undefined, text: string | undefined,
  deliver: (chat: Dialog, data: unknown, execute: () => Promise<unknown>, original?: () => Promise<unknown>) => Promise<unknown>, lookup?: Lookup) {
  if ((action === 'send') !== (id === undefined) || (action === 'delete') !== (text === undefined) ||
      (text !== undefined && (!text.trim() || text.includes('\0')))) throw new AtlasError('Supply text for send/edit and a message ID for edit/delete.')
  const data = { id, text, deleteForEveryone: action === 'delete' }
  if (lookup?.live) {
    const { live, store } = lookup
    const { dialog, peer } = await liveTarget(name, live, store, 'write')
    const client = await live.connect()
    const account = live.checkDialog(dialog, 'write')
    const address = peer.inputPeer
    const original = async () => {
      live.checkDialog(dialog, 'write')
      const [m] = await client.getMessages(address, id!)
      live.checkDialog(dialog, 'write')
      if (!m || m.id !== id || m.chat.id !== peer.id || m.isService || !outgoing(m, account)) {
        throw new AtlasError('Only an outgoing message in this chat can be changed.')
      }
    }
    return deliver(dialog, data, async () => {
      live.checkDialog(dialog, 'write')
      if (action === 'delete') {
        await client.deleteMessagesById(address, [id!], { revoke: true })
        return { count: 1 }
      }
      const sent = action === 'send' ? await client.sendText(address, text!)
        : await client.editMessage({ chatId: address, message: id!, text: text! })
      if (sent.chat.id !== peer.id || sent.isScheduled || !(sent.id > 0) || id && sent.id !== id) {
        throw new AtlasError('Check delivery in Telegram before retrying.')
      }
      return { peer: 'id:' + dialog.id, message_id: sent.id }
    }, id ? original : undefined)
  }
  return withDialog(name, 'write', async (chat, run, _, account) => {
    const address = 'id:' + chat.id
    const original = async () => {
      const batch = messages(await run(['context', address, String(id), '--radius', '2']), chat, account)
      const message = batch.find(m => m.id === id && m.mine)
      if (!message) throw new AtlasError('Only an outgoing message in this chat can be changed.')
      return message
    }
    return deliver(chat, data, async () => {
      if (action === 'delete') {
        return z.object({ count: z.literal(1) }).parse(await run(['delete', '--yes', '--', address, String(id)]))
      }
      const args = action === 'edit' ? ['edit', '--', address, String(id), text!] : ['send', '--peer', address, '--', text!]
      return z.object({ peer: z.literal(address), message_id: z.int().positive() }).parse(await run(args))
    }, id ? original : undefined)
  })
}
