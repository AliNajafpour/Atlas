import { TelegramClient, InputMedia, MemoryStorage, MtProxyTcpTransport, getMarkedPeerId, type Message, type ReactionCount, type tl } from '@mtcute/node'
import { type Content, formattedText, type Prepared } from './content.js'
import { checkDownload, downloadParams, mediaBatch, type Quality } from './media.js'
import { AtlasError, checkChannel, connectionName, parseProxy, type Profile, scheduleTime } from './policy.js'
import { loadProfile } from './vault.js'

export function makeClient(config: Pick<Profile, 'apiId' | 'apiHash' | 'proxyLink'>, login = false) {
  return new TelegramClient({
    apiId: config.apiId, apiHash: config.apiHash,
    storage: new MemoryStorage(),
    ...(config.proxyLink === null ? {} : { transport: new MtProxyTcpTransport(parseProxy(config.proxyLink)) }),
    disableUpdates: !login, logLevel: 0,
    reconnectionStrategy: state => state.consequentFails >= 3 ? false : 1000,
    initConnectionOptions: { deviceModel: 'Atlas local MCP', appVersion: '0.9.0' },
  })
}

export async function verify(client: TelegramClient, username: string, pinned?: number) {
  const peer = await client.resolvePeer(username, true)
  if (peer._ !== 'inputPeerChannel') throw new AtlasError('Expected a broadcast channel.')
  if (pinned !== undefined && getMarkedPeerId(peer) !== pinned) {
    throw new AtlasError('The configured username now belongs to another channel. Access stopped.')
  }
  const chat = await client.getChat(peer)
  const info = {
    id: chat.id, username: chat.username, channel: chat.chatType === 'channel',
    canPost: chat.isCreator || !!chat.adminRights?.postMessages,
    canEditOthers: chat.isCreator || !!chat.adminRights?.editMessages,
    subscribers: chat.membersCount,
  }
  checkChannel(info, username, pinned ?? getMarkedPeerId(peer))
  return { peer, info }
}

export function reactionCounts(counts?: ReactionCount[]) {
  const regular = counts?.filter(r => !r.isPaid)
  const byEmoji = regular?.map(r => ({ emoji: typeof r.emoji === 'string' ? r.emoji : 'custom:' + r.emoji.toString(), count: r.count }))
  return {
    reactions: regular?.reduce((total, r) => total + r.count, 0) ?? null,
    byEmoji: byEmoji ?? null,
    stars: counts?.reduce((total, r) => total + (r.isPaid ? r.count : 0), 0) ?? null,
  }
}

export function summarize(message: Message, channelId: number) {
  if (message.chat.id !== channelId) throw new AtlasError('Unexpected message origin.')
  return {
    id: message.id, date: message.date.toISOString(), text: message.text,
    media: message.media?.type ?? null, album: message.groupedId?.toString() ?? null,
    forwarded: !!message.forward, views: message.views, forwards: message.forwards,
    ...reactionCounts(message.reactions?.reactions),
    peerId: channelId, source: 'telegram-api' as const, measuredAt: new Date().toISOString(),
    scheduled: message.isScheduled, comments: message.replies?.hasComments ? message.replies.count : null,
  }
}
export type Post = Omit<ReturnType<typeof summarize>, 'media' | 'forwarded' | 'reactions' | 'comments' | 'byEmoji' | 'stars' | 'measuredAt' | 'source' | 'peerId'> & {
  peerId?: number
  source?: 'telegram-api'
  media: string | null
  forwarded: boolean | null
  reactions: number | null
  comments?: number | null
  byEmoji?: { emoji: string, count: number }[] | null
  stars?: number | null
  measuredAt?: string
}

type AuthorizePost = () => Promise<{ peer: tl.TypeInputPeer }>

export async function publishPost(client: TelegramClient, username: string, authorize: AuthorizePost, post: Prepared) {
  const { peer } = await authorize()
  const channelId = getMarkedPeerId(peer)
  const media = []
  for (const [index, file] of post.files.entries()) {
    const uploaded = await client.uploadFile({ file: file.bytes, fileName: file.name })
    const options = { caption: index === 0 ? post.text : undefined, fileName: file.name }
    if (file.kind === 'photo') media.push(InputMedia.photo(uploaded, options))
    else if (file.kind === 'video') media.push(InputMedia.video(uploaded, options))
    else media.push(InputMedia.document(uploaded, options))
  }
  if (media.length && getMarkedPeerId((await authorize()).peer) !== channelId) throw new AtlasError('Channel changed during upload.')
  const options = { sendAs: peer, schedule: scheduleTime(post.preview.scheduleAt) }
  let sent: Message[]
  if (media.length > 1) sent = await client.sendMediaGroup(peer, media, options)
  else if (media[0]) sent = [await client.sendMedia(peer, media[0], options)]
  else sent = [await client.sendText(peer, post.text, options)]
  if (sent.length !== Math.max(1, media.length) || sent.some(message => message.chat.id !== channelId || !!message.isScheduled !== !!options.schedule)) throw new AtlasError('Check delivery in Telegram.')
  return sent.map(message => ({
    id: message.id, scheduled: message.isScheduled, date: message.date.toISOString(),
    url: message.isScheduled ? undefined : 'https://t.me/' + username + '/' + message.id,
  }))
}

export async function editPost(client: TelegramClient, authorize: AuthorizePost, id: number, text: string, format: Content['format']) {
  const { peer } = await authorize()
  const channelId = getMarkedPeerId(peer)
  const [post] = await client.getMessages(peer, id)
  if (!post || post.id !== id || post.chat.id !== channelId || post.isService) throw new AtlasError('Post unavailable.')
  if (getMarkedPeerId((await authorize()).peer) !== channelId) throw new AtlasError('Channel changed before editing.')
  const result = await client.editMessage({
    chatId: peer, message: id, text: formattedText(text, format, !!post.media && post.media.type !== 'webpage'),
  })
  if (result.id !== id) throw new AtlasError('Check the edited message in Telegram.')
  return summarize(result, channelId)
}

export class Channel {
  get accountId() { return this.profile.accountId }
  private constructor(
    private client: TelegramClient,
    private username: string,
    private profile: Profile,
    private via: string,
  ) {}

  static async connect(config: Profile, username: string) {
    const client = makeClient(config)
    try {
      await client.importSession(config.session)
      await client.connect()
      if ((await client.getMe()).id !== config.accountId) throw new AtlasError('Account identity mismatch.')
      return new Channel(client, username, config, connectionName(config.proxyLink))
    } catch (err) {
      await client.destroy()
      throw err
    }
  }

  private get channelId() { return this.profile.channelId }

  async authorize() {
    return verify(this.client, this.username, this.channelId)
  }

  async info() {
    const { peer, info } = await this.authorize()
    if (info.subscribers !== null) return { ...info, via: this.via }
    const details = await this.client.getFullChat(peer)
    if (details.id !== this.channelId || details.full._ !== 'channelFull') {
      throw new AtlasError('Unexpected channel details.')
    }
    return { ...info, via: this.via, subscribers: details.full.participantsCount ?? null }
  }

  async posts(before?: number, query?: string, limit = 100, ids?: number[]) {
    const { peer } = await this.authorize()
    if (ids) return (await this.client.getMessages(peer, ids)).flatMap(m => m && !m.isService ? [summarize(m, this.channelId)] : [])
    const results = query
      ? await this.client.searchMessages({ chatId: peer, query, limit, offset: before })
      : await this.client.getHistory(peer, { limit, offset: before ? { id: before, date: 0 } : undefined })
    return results.filter(message => !message.isService).map(message => summarize(message, this.channelId))
  }

  async scan(before?: number, stopAt?: number) {
    const { peer } = await this.authorize()
    const posts: Post[] = []
    for (let page = 0; page < 10; page++) {
      const batch = await this.client.getHistory(peer, { limit: 100, offset: before ? { id: before, date: 0 } : undefined })
      if (!batch.length) return { posts, next: null }
      const cursor = batch.at(-1)!.id
      if (before && cursor >= before) throw new AtlasError('History did not advance.')
      for (const msg of batch) if (!msg.isService) posts.push(summarize(msg, this.channelId))
      before = cursor
      if (stopAt && cursor <= stopAt) return { posts, next: null }
    }
    return { posts, next: before! }
  }

  async media(ids: number[], quality: Quality, signal: AbortSignal) {
    const client = this.client.withParams(downloadParams(signal))
    const { peer } = await verify(client, this.username, this.channelId)
    if (peer._ !== 'inputPeerChannel') throw new AtlasError('Expected a broadcast channel.')
    const check = () => {
      checkDownload(this.username, 'native')
      const current = loadProfile()
      if (!current || current.accountId !== this.profile.accountId || current.channelId !== this.channelId ||
          current.session !== this.profile.session || current.storageKey !== this.profile.storageKey ||
          current.proxyLink !== this.profile.proxyLink) throw new AtlasError('Connection changed. Refresh Atlas before continuing.')
    }
    return mediaBatch(client, peer, ids, quality,
      { accountId: this.profile.accountId, chat: 'channel:' + peer.channelId, check },
      chat => chat.type === 'chat' && chat.chatType === 'channel' && chat.isMember && (chat.isCreator || !!chat.adminRights?.postMessages) &&
        chat.username?.toLowerCase() === this.username.toLowerCase())
  }

  private async discussion(id: number) {
    const { peer } = await this.authorize()
    const [post] = await this.client.getMessages(peer, id)
    if (!post || post.id !== id || post.chat.id !== this.channelId || !post.replies?.hasComments) {
      throw new AtlasError('Comments unavailable for this post.')
    }
    const root = await this.client.getDiscussionMessage({ chatId: peer, message: id })
    if (!root || root.chat.id !== post.replies.discussion) throw new AtlasError('Discussion identity mismatch.')
    return { group: root.chat.inputPeer, threadId: root.id, groupId: root.chat.id, peer }
  }

  async comments(id: number, limit: number, before?: number) {
    const { group, groupId, threadId } = await this.discussion(id)
    const rows = await this.client.searchMessages({ chatId: group, threadId, limit, offset: before })
    return rows.filter(m => m.chat.id === groupId && !m.isService &&
      (m.replyToMessage?.threadId ?? m.replyToMessage?.id) === threadId)
      .map(m => ({ id: m.id, date: m.date.toISOString(), text: m.text, reactions: summarize(m, groupId).reactions }))
  }

  async reply(id: number, comment: number, text: string) {
    const { group, groupId, threadId, peer } = await this.discussion(id)
    const [msg] = await this.client.getMessages(group, comment)
    if (!msg || msg.id !== comment || msg.chat.id !== groupId || (msg.replyToMessage?.threadId ?? msg.replyToMessage?.id) !== threadId) {
      throw new AtlasError('Comment does not belong to this post.')
    }
    const sent = await this.client.sendText(group, formattedText(text, 'text', false), {
      replyTo: comment, threadId, mustReply: true, sendAs: peer,
    })
    if (sent.chat.id !== groupId) throw new AtlasError('Check reply delivery.')
    return { id: sent.id, post: id, comment }
  }

  async queue() {
    const { peer } = await this.authorize()
    return (await this.client.getAllScheduledMessages(peer)).map(message => summarize(message, this.channelId))
  }

  publish(post: Prepared) {
    return publishPost(this.client, this.username, () => this.authorize(), post)
  }

  edit(id: number, text: string, format: Content['format']) {
    return editPost(this.client, () => this.authorize(), id, text, format)
  }

  async changeSchedule(id: number, action: 'cancel' | 'reschedule', when?: string) {
    const { peer } = await this.authorize()
    const [post] = await this.client.getScheduledMessages(peer, id)
    if (!post || post.chat.id !== this.channelId || !post.isScheduled) throw new AtlasError('Scheduled post unavailable.')
    if (action === 'cancel') {
      await this.client.deleteScheduledMessages(peer, [id])
      return { cancelled: id }
    }
    if (!when) throw new AtlasError('Provide scheduleAt.')
    await this.client.editMessage({ chatId: peer, message: id, scheduleDate: scheduleTime(when) })
    return { id, scheduleAt: when }
  }

  close() { return this.client.destroy() }
}
