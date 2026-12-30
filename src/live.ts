import { createHash } from 'node:crypto'
import { Chat, ReactionCount, User, type Message, type Peer, type TelegramClient } from '@mtcute/node'
import { defaultProductionFallbackDcs } from '@mtcute/node/utils.js'
import { z } from 'zod'
import { loadBackground, type BackgroundProfile } from './background.js'
import { level, policy, type Dialog } from './chats.js'
import { workspace } from './gotd.js'
import { downloadParams } from './media.js'
import { AtlasError } from './policy.js'
import type { Store } from './store.js'
import { groupPosts } from './reports.js'
import { makeClient, reactionCounts, summarize } from './telegram.js'

// gotd/session v1. Import the existing authorization only into mtcute's MemoryStorage.
// Login stays on gotd. Reuse its session and proxy for verified reads and writes.
const saved = z.object({
  Version: z.literal(1),
  Data: z.object({ DC: z.int().positive(), AuthKey: z.base64() }),
})

type Target = { dialog: Dialog, channel: Chat, managed: boolean }
type Conversation = { dialog: Dialog, peer: Peer }
export function dialogOf(peer: Peer): Dialog {
  const type = peer.type === 'user' ? 'user' : peer.chatType === 'group' ? 'chat' : 'channel'
  const id = peer.raw.id
  return { type, id, key: type + ':' + id, name: peer.displayName, username: peer.username ?? undefined }
}
export class LiveReader {
  private connection?: Promise<TelegramClient>
  private verified = false
  private closed = false
  private peers = new Map<string, { target: Target | Conversation, until: number }>()
  mediaPeer?: Conversation & { name: string, until: number }

  constructor(private config: BackgroundProfile, private store: Store) {}

  private async open() {
    const { session, accountId, proxyLink } = this.config
    const { Data } = saved.parse(JSON.parse(Buffer.from(session, 'base64').toString('utf8')))
    const dc = defaultProductionFallbackDcs.find(d => d.id === Data.DC && !d.ipv6)
    const authKey = Buffer.from(Data.AuthKey, 'base64')
    if (!dc || authKey.length !== 256) throw new AtlasError('Unsupported Telegram session format.')
    const key = 'reader-app:' + createHash('sha256').update(session).digest('hex')
    // Only keep the current application's numeric ID. Never persist device listings.
    const apiId = this.store.get<number>(key) ?? await workspace(proxyLink, session, async run =>
      z.object({ current: z.object({ app_id: z.int().positive() }) }).parse(await run(['devices'])).current.app_id)
    if (this.closed) throw new AtlasError('Reader closed.')
    const client = makeClient({ apiId, apiHash: '', proxyLink })
    client.onConnectionState.add(state => {
      if (state === 'offline' || state === 'connecting') {
        this.verified = false
        this.mediaPeer = undefined
        for (const peer of this.peers.values()) peer.until = 0
      }
    })
    try {
      await client.importSession({ authKey, primaryDcs: { main: dc, media: dc } })
      await client.connect()
      await this.verify(client.withParams({ timeout: 30_000, maxRetryCount: 0 }), accountId)
      this.store.set(key, apiId, null)
      return client
    } catch (error) {
      await client.destroy()
      throw error
    }
  }

  private async verify(client: TelegramClient, id: number) {
    const me = await client.getMe()
    if (me.id !== id || me.isBot) throw new AtlasError('Account identity mismatch.')
    this.verified = true
  }

  async connect(signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (this.closed) throw new AtlasError('Reader closed.')
    this.connection ??= this.open().catch(error => { this.connection = undefined; throw error })
    const raw = await this.connection
    signal?.throwIfAborted()
    const client = signal ? raw.withParams(downloadParams(signal)) : raw
    if (!this.verified) await this.verify(client, this.config.accountId)
    return client
  }

  async close() {
    this.closed = true
    this.mediaPeer = undefined
    this.peers.clear()
    const client = await this.connection?.catch(() => undefined)
    await client?.destroy()
  }

  checkConnection() {
    const current = loadBackground()
    const { accountId, channelId, session, proxyLink } = this.config
    if (this.closed || current.accountId !== accountId || current.session !== session ||
        current.proxyLink !== proxyLink || current.channelId !== channelId || current.storageKey !== this.config.storageKey ||
        current.username !== this.config.username) {
      void this.close().catch(() => {})
      throw new AtlasError('Connection changed. Refresh Atlas before continuing.')
    }
    // A network interruption requires fresh verification on connect(), not permanent session closure.
    if (!this.verified) throw Object.assign(new AtlasError('Connection interrupted.'), { code: 'ECONNRESET' })
    return current
  }

  checkDialog(dialog: Dialog, operation: 'read' | 'media' | 'write' = 'read') {
    const { accountId, channelId } = this.checkConnection()
    const access = level(policy(accountId), dialog.key)
    if (dialog.key === 'channel:' + channelId || access === 'blocked' ||
        operation === 'media' && access === 'read' || operation === 'write' && access !== 'write') {
      throw new AtlasError('Chat permission denied.')
    }
    return accountId
  }

  private check(target: Target, chat = target.channel) {
    const { accountId, channelId } = this.checkConnection()
    if (chat.id !== target.channel.id || chat.chatType !== 'channel' || !chat.isMember ||
        chat.username?.toLowerCase() !== target.dialog.username?.toLowerCase()) {
      throw new AtlasError('Channel identity changed or unavailable.')
    }
    if (target.managed) {
      if (target.dialog.id !== channelId || !(chat.isCreator || chat.isAdmin)) throw new AtlasError('Managed channel access changed.')
    } else if (target.dialog.id === channelId || level(policy(accountId), target.dialog.key) === 'blocked') {
      throw new AtlasError('Chat permission denied.')
    }
  }

  async resolve(username: string, managed = false, refresh = managed, signal?: AbortSignal): Promise<Target | undefined> {
    const target = await this.lookup(username, managed, refresh, signal)
    if (target && 'channel' in target) return target
  }

  async lookup(username: string, managed = false, refresh = managed, signal?: AbortSignal): Promise<Target | Conversation | undefined> {
    const name = username.toLowerCase()
    const client = await this.connect(signal)
    this.checkConnection()
    const cached = this.peers.get(name)
    if (!refresh && cached && cached.until > Date.now() && (!managed || 'channel' in cached.target && cached.target.managed)) {
      if ('channel' in cached.target) {
        if (!managed && cached.target.managed) throw new AtlasError('Use managed channel tools.')
        this.check(cached.target)
      } else this.checkDialog(cached.target.dialog)
      return cached.target
    }
    const { peer, chats, users } = await client.call({ _: 'contacts.resolveUsername', username: name })
    const raw = peer._ === 'peerChannel' && chats.find(c => c._ === 'channel' && c.id === peer.channelId)
    const user = peer._ === 'peerUser' && users.find(u => u._ === 'user' && u.id === peer.userId)
    const resolved = raw && raw._ === 'channel' ? new Chat(raw) : user && user._ === 'user' ? new User(user) : undefined
    if (!resolved || managed && (resolved.type !== 'chat' || resolved.chatType !== 'channel')) {
      if (cached) throw new AtlasError('Channel identity changed or unavailable.')
      return
    }
    const dialog = dialogOf(resolved)
    if (dialog.username?.toLowerCase() !== name || cached && cached.target.dialog.key !== dialog.key) {
      throw new AtlasError('Username changed ownership. Check the destination.')
    }
    let target: Target | Conversation
    if (resolved.type === 'chat' && resolved.chatType === 'channel') {
      target = { channel: resolved, managed, dialog }
      this.check(target)
    } else {
      this.checkDialog(dialog)
      const [current] = await client.getPeerDialogs(resolved.inputPeer)
      if (!current || current.peer.id !== resolved.id || current.peer.username?.toLowerCase() !== name ||
          (current.peer.type === 'user' ? current.peer.isDeleted : !current.peer.isMember)) {
        throw new AtlasError('No matching existing dialog. Check the chat name.')
      }
      this.checkDialog(dialog)
      target = { dialog, peer: current.peer }
    }
    this.peers.set(name, { target, until: Date.now() + 300_000 })
    return target
  }

  async scheduled(target: Target) {
    const client = await this.connect()
    this.check(target)
    const scheduled = await client.getAllScheduledMessages(target.channel.inputPeer)
    this.check(target)
    return scheduled.map(m => summarize(m, target.channel.id))
  }

  async page(target: Target, limit: number, before?: number, query?: string, ids?: number[]) {
    const client = await this.connect()
    this.check(target)
    const peer = target.channel.inputPeer
    const messages: Message[] = []
    let cursor = before
    for (let page = 0; ; page++) {
      const size = limit - messages.length
      const data = ids ? await client.getMessages(peer, ids)
        : query ? await client.searchMessages({ chatId: peer, query, limit: size, offset: cursor })
        : await client.getHistory(peer, { limit: size, offset: cursor ? { id: cursor, date: 0 } : undefined })
      const head = data.find(m => m)?.chat
      if (head && head.type !== 'chat') throw new AtlasError('Unexpected message origin.')
      this.check(target, head)
      for (const m of data) {
        if (!m) continue
        if (cursor && m.id >= cursor || ids && !ids.includes(m.id)) throw new AtlasError('Unexpected message ID.')
        if (!m.isService) messages.push(m)
      }
      // Fill holes from service messages. Never mark a partial scan complete on exhaustion.
      if (ids || data.length < size || messages.length >= limit) break
      if (page === 9) throw new AtlasError('Too many service messages. Retry with a smaller page.')
      cursor = data.at(-1)!.id
    }
    const rows = messages.map(m => ({
      ...summarize(m, target.channel.id),
      mine: m.raw.fromId?._ === 'peerUser' && m.raw.fromId.userId === this.config.accountId,
    }))
    // Telegram generally omits reactions on album children. Only query missing posts.
    const groups = groupPosts(rows)
    const byId = new Map(rows.map(row => [row.id, row]))
    const views = groups.filter(p => p.views === null).map(p => p.id)
    const missing = groups.filter(p => p.reactions === null).map(p => p.id)
    if (views.length) {
      const result = await client.call({ _: 'messages.getMessagesViews', peer, id: views, increment: false })
      if (result.views.length === views.length) views.forEach((id, i) => {
        byId.get(id)!.views = result.views[i]?.views ?? null
      })
    }
    if (missing.length) {
      const result = await client.call({ _: 'messages.getMessagesReactions', peer, id: missing })
      if ('updates' in result) for (const u of result.updates) {
        if (u._ !== 'updateMessageReactions' || u.peer._ !== 'peerChannel' ||
            u.peer.channelId !== target.dialog.id || !missing.includes(u.msgId)) continue
        Object.assign(byId.get(u.msgId)!, reactionCounts(u.reactions.results.map(r => new ReactionCount(r))))
      }
    }
    if (missing.length || views.length) this.check(target)
    return rows.sort((a, b) => b.id - a.id)
  }
}
