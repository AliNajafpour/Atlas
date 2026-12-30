import { randomBytes } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { formattedText, type Content, type Prepared } from './content.js'
import { checkBinary, checkCache, savedLogin, workspace, type LoginPrompt, type Run } from './gotd.js'
import { AtlasError, checkChannel, connectionName, scheduleTime } from './policy.js'
import type { LiveReader } from './live.js'
import { checkDownload, mediaBatch, type Quality } from './media.js'
import { editPost, publishPost, type Post } from './telegram.js'
import { askProxy } from './setup.js'
import { dataDir, loadEncrypted, saveEncrypted } from './vault.js'

const filename = 'background.dpapi'
const positive = z.int().positive()
const profile = z.object({
  accountId: positive, channelId: z.int().nonnegative(), username: z.string().optional(), session: z.base64().min(1),
  proxyLink: z.string().min(1).nullable(), storageKey: z.string().regex(/^[a-f0-9]{64}$/),
})
export type BackgroundProfile = z.infer<typeof profile>
const user = z.object({ id: positive, bot: z.literal(false) })
const identity = z.object({
  peer: z.object({ type: z.literal('channel'), username: z.string(), id: positive }),
  participants_count: z.int().optional(),
})
const admins = z.object({ peers: z.array(z.object({ id: positive, type: z.string() })) })
const history = z.object({
  peer: z.object({ type: z.string(), id: z.int() }),
  messages: z.array(z.object({
    id: positive, date: positive, text: z.string().default(''), media: z.string().optional(),
  })).nullable(),
})
const receipt = z.object({ peer: z.string(), message_id: positive })

export function hasBackground() { return existsSync(join(dataDir(), filename)) }
export function loadBackground() {
  const result = profile.safeParse(loadEncrypted(filename))
  if (!result.success) throw new AtlasError('Ask Atlas to connect Telegram first.')
  return result.data
}

export async function verifyAccount(run: Run, id: number) {
  if (user.parse(await run(['whoami'])).id !== id) throw new AtlasError('Account identity mismatch.')
}

export async function checkAccount(config = loadBackground(), username?: string) {
  const { accountId, session, proxyLink, channelId } = config
  await workspace(proxyLink, session, async (run, dir) => {
    await verifyAccount(run, accountId)
    if (username) await verifyBackground(run, dir, accountId, channelId, username)
  })
  return connectionName(proxyLink)
}

export async function verifyBackground(run: Run, dir: string, accountId: number, pinned: number | undefined, username: string) {
  const info = identity.safeParse(await run(['chat', 'full', '@' + username]))
  if (!info.success || info.data.peer.username.toLowerCase() !== username.toLowerCase() ||
      (pinned !== undefined && info.data.peer.id !== pinned)) {
    throw new AtlasError('Channel identity mismatch. Access stopped.')
  }
  const id = info.data.peer.id
  checkCache(dir, id)
  const list = admins.parse(await run(['admins', 'id:' + id]))
  if (!list.peers.some(admin => admin.type === 'user' && admin.id === accountId)) {
    throw new AtlasError('The linked account must be an administrator of @' + username + '.')
  }
  checkCache(dir, id)
  return { username, id, administrator: true, subscribers: info.data.participants_count ?? null, mode: 'gotd' }
}

export async function setupBackground(username: string, changeProxy?: typeof askProxy, prompt?: LoginPrompt) {
  checkBinary()
  const previous = hasBackground() ? loadBackground() : undefined
  if (changeProxy && !previous) throw new AtlasError('Run Connect Atlas.cmd first.')
  if (previous?.channelId && !username) throw new AtlasError('Keep the original managed channel.')
  if (!prompt) console.log('Atlas | Telegram user session')
  const proxyLink = await (changeProxy ?? prompt?.proxy ?? askProxy)()
  await workspace(proxyLink, changeProxy ? previous?.session : undefined, async (run, dir) => {
    if (!prompt) console.log(proxyLink === null ? 'Connecting directly...' : 'Connecting through MTProxy...')
    const me = user.parse(await run([changeProxy ? 'whoami' : 'login']))
    if (previous && me.id !== previous.accountId) throw new AtlasError('Use the original Telegram account.')
    const info = username ? await verifyBackground(run, dir, me.id, previous?.channelId, username) : { id: 0 }
    prompt?.signal.throwIfAborted()
    saveEncrypted(filename, profile.parse({
      accountId: me.id, channelId: info.id, username, session: savedLogin(dir), proxyLink,
      storageKey: previous?.storageKey ?? randomBytes(32).toString('hex'),
    }))
    if (!prompt) console.log('Connected. No posts sent.')
  }, prompt)
}

export function readMessages(data: unknown, channelId: number, scheduled: boolean): Post[] {
  const { peer, messages } = history.parse(data)
  if (!messages?.length) return []
  if (peer.type !== 'channel' || peer.id !== channelId) throw new AtlasError('Unexpected message origin.')
  return messages.map(m => ({
    id: m.id, date: new Date(m.date * 1000).toISOString(), text: m.text, media: m.media ?? null,
    scheduled, album: null, forwarded: null, views: null, reactions: null, forwards: null, comments: null,
  })).sort((a, b) => b.id - a.id)
}

export function validateBackground(post: Prepared, live = false) {
  const { text, format, scheduleAt } = post.preview
  if (text.includes('\0')) throw new AtlasError('Remove null characters from the post.')
  if (live && !scheduleAt) return
  if (post.files.length > 1 && (format === 'html' || scheduleAt)) {
    throw new AtlasError('Background albums require a plain caption and immediate delivery.')
  }
  if (post.files.length === 1 && post.files[0]!.kind === 'photo') {
    post.preview.attachments[0]!.kind = 'document'
  }
}

export function postArgs(peer: string, post: Prepared, paths: string[]) {
  validateBackground(post)
  if (paths.length !== post.files.length) throw new AtlasError('Attachment count mismatch.')
  const { text, format, scheduleAt } = post.preview
  const html = format === 'html' ? ['--html'] : []
  if (paths.length > 1) {
    return ['album', '--peer', peer, '--caption', text, '--', ...paths]
  }
  const when = scheduleTime(scheduleAt)
  if (when && !paths.length && !html.length) {
    return ['schedule', 'send', '--at', when.toISOString(), '--', peer, text]
  }
  // gotd applies the relative delay after upload. Preview warns about the possible drift.
  const delay = when ? ['--schedule', (when.valueOf() - Date.now()) + 'ms'] : []
  if (paths.length) {
    const type = post.files[0]!.kind === 'video' ? ['--type', 'video'] : []
    return ['upload', '--peer', peer, ...type, ...html, ...delay, '--message', text, '--', ...paths]
  }
  return ['send', '--peer', peer, ...html, ...delay, '--', text]
}

export class BackgroundChannel {
  get accountId() { return this.config.accountId }
  constructor(private config: BackgroundProfile, private username: string, readonly live?: LiveReader) {}

  private async verified<T>(action: (run: Run, peer: string, dir: string, info: Awaited<ReturnType<typeof verifyBackground>>) => Promise<T>) {
    const { accountId, channelId, session, proxyLink } = this.config
    return workspace(proxyLink, session, async (run, dir) => {
      await verifyAccount(run, accountId)
      const info = await verifyBackground(run, dir, accountId, channelId, this.username)
      return action(run, 'id:' + channelId, dir, info)
    })
  }

  async info() {
    const via = connectionName(this.config.proxyLink)
    if (!this.live) return this.verified(async (_run, _peer, _dir, info) => ({ ...info, via, watch: this.watchState }))
    const { channel, dialog } = await this.target()
    let subscribers = channel.membersCount
    if (subscribers === null) {
      const details = await (await this.live.connect()).getFullChat(channel.inputPeer)
      this.live.checkConnection()
      if (details.id !== channel.id || details.full._ !== 'channelFull') throw new AtlasError('Unexpected channel details.')
      subscribers = details.full.participantsCount ?? null
    }
    return { id: dialog.id, username: this.username, administrator: true, subscribers, mode: 'gotd', via, watch: this.watchState }
  }
  private async target(refresh = true, signal?: AbortSignal) {
    const target = await this.live!.resolve(this.username, true, refresh, signal)
    if (!target || target.dialog.id !== this.config.channelId) throw new AtlasError('Managed channel unavailable.')
    return target
  }

  private async postingPeer() {
    const { channel } = await this.target()
    checkChannel({
      id: channel.id, username: channel.username, channel: channel.chatType === 'channel',
      canPost: channel.isCreator || !!channel.adminRights?.postMessages,
    }, this.username)
    return { peer: channel.inputPeer }
  }

  authorize() { return this.live ? this.target() : this.info() }
  private watchState: 'off' | 'starting' | 'connected' | 'stopped' = 'off'
  private watcher?: AbortController
  private watching?: Promise<void>
  watch(changed: () => void) {
    if (this.watcher) return
    const controller = this.watcher = new AbortController()
    this.watchState = 'starting'
    const event = z.object({ peer: z.object({ type: z.literal('channel'), id: z.literal(this.config.channelId) }) })
    this.watching = this.verified(async run => {
      // watch uses gotd's username resolver. Discard events unless their numeric ID also matches.
      if (!controller.signal.aborted) await run(['watch', '@' + this.username], {
        signal: controller.signal, ready: () => { this.watchState = 'connected' }, notify: data => { if (event.safeParse(data).success) changed() },
      })
    }).catch(() => console.error('Atlas watch stopped. History still refreshes on demand.'))
      .finally(() => { this.watcher = undefined; this.watchState = 'stopped' })
  }
  async close() {
    this.watcher?.abort()
    await Promise.all([this.watching, this.live?.close()])
  }

  private async read(run: Run, peer: string, before?: number, limit = 100, query?: string) {
    if (before && query) throw new AtlasError('Use search_archive to page through search results.')
    const args = before ? ['context', peer, String(before), '--radius', String(Math.min(49, limit))]
      : query ? ['search', '--limit', String(limit), '--', peer, query] : ['history', peer, '--limit', String(limit)]
    return readMessages(await run(args), this.config.channelId, false).filter(m => !before || m.id < before).slice(0, limit)
  }

  async posts(before?: number, query?: string, limit = 100, ids?: number[]) {
    if (this.live) return this.live.page(await this.target(), limit, before, query, ids)
    if (ids) throw new AtlasError('Batch metrics require the MCP server.')
    return this.verified((run, peer) => this.read(run, peer, before, limit, query))
  }

  async scan(before?: number, stopAt?: number) {
    const target = this.live ? await this.target() : undefined
    const posts: Post[] = []
    for (let page = 0; page < 8; page++) {
      const batch = target ? await this.live!.page(target, 100, before) : await this.posts(before, undefined, before ? 49 : 100)
      posts.push(...batch)
      if (!batch.length || ((target || !before) && batch.length < 100)) return { posts, next: null }
      before = batch.at(-1)!.id
      if (stopAt && before <= stopAt) return { posts, next: null }
    }
    return { posts, next: before! }
  }

  async brief(query?: string) {
    if (this.live) {
      const target = await this.target()
      const [posts, scheduled, matches] = await Promise.all([
        this.live.page(target, 100), this.live.scheduled(target),
        query ? this.live.page(target, 5, undefined, query) : [],
      ])
      return { posts, scheduled, matches }
    }
    return this.verified(async (run, peer, dir) => {
      const posts = await this.read(run, peer)
      checkCache(dir, this.config.channelId)
      const scheduled = readMessages(await run(['schedule', 'list', peer]), this.config.channelId, true)
      checkCache(dir, this.config.channelId)
      const matches = query ? await this.read(run, peer, undefined, 5, query) : []
      return { posts, scheduled, matches }
    })
  }

  async media(ids: number[], quality: Quality, signal: AbortSignal) {
    const live = this.live
    if (!live) throw new AtlasError('Downloads require the MCP server.')
    // Only reuse the peer address. Each message includes fresh channel identity and rights.
    const { channel, dialog } = await this.target(false, signal)
    const check = () => {
      checkDownload(this.username, 'background')
      live.checkConnection()
    }
    return mediaBatch(await live.connect(signal), channel.inputPeer, ids, quality,
      { accountId: this.config.accountId, chat: dialog.key, check },
      chat => chat.type === 'chat' && chat.chatType === 'channel' && chat.isMember && (chat.isCreator || chat.isAdmin) &&
        chat.username?.toLowerCase() === this.username.toLowerCase())
  }

  async queue() {
    if (this.live) return this.live.scheduled(await this.target())
    return this.verified(async (run, peer) => readMessages(await run(['schedule', 'list', peer]), this.config.channelId, true))
  }

  async publish(post: Prepared) {
    if (this.live && !post.preview.scheduleAt) {
      return publishPost(await this.live.connect(), this.username, () => this.postingPeer(), post)
    }
    return this.verified(async (run, peer, dir) => {
      const paths = post.files.map((file, index) => {
        const path = join(dir, index + '-' + file.name)
        writeFileSync(path, file.bytes, { flag: 'wx' })
        return path
      })
      const data = await run(postArgs(peer, post, paths))
      const id = paths.length === 1
        ? z.object({ files: z.array(z.object({ message_id: positive })).length(1) }).parse(data).files[0]!.message_id
        : receipt.extend({ peer: z.literal(peer) }).parse(data).message_id
      const scheduled = !!post.preview.scheduleAt
      return [{ id, scheduled, url: scheduled ? undefined : 'https://t.me/' + this.username + '/' + id }]
    })
  }

  async edit(id: number, text: string, format: Content['format']) {
    if (this.live) {
      await editPost(await this.live.connect(), () => this.postingPeer(), id, text, format)
      return { id, edited: true }
    }
    return this.verified(async (run, peer, dir) => {
      const posts = await this.read(run, peer, id + 1, 2)
      const post = posts.find(m => m.id === id)
      if (!post) throw new AtlasError('Post unavailable.')
      formattedText(text, format, !!post.media && post.media !== 'webpage')
      checkCache(dir, this.config.channelId)
      const result = await run(['edit', ...(format === 'html' ? ['--html'] : []), '--', peer, String(id), text])
      receipt.extend({ peer: z.literal(peer), message_id: z.literal(id) }).parse(result)
      return { id, edited: true }
    })
  }

  async changeSchedule(id: number, action: 'cancel' | 'reschedule') {
    if (action !== 'cancel') throw new AtlasError('Rescheduling is unavailable in background mode.')
    return this.verified(async (run, peer, dir) => {
      const queue = readMessages(await run(['schedule', 'list', peer]), this.config.channelId, true)
      if (!queue.some(post => post.id === id)) throw new AtlasError('Scheduled post unavailable.')
      checkCache(dir, this.config.channelId)
      await run(['schedule', 'delete', peer, String(id)])
      return { cancelled: id }
    })
  }
}
