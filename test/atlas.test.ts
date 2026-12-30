import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { TelegramClient, MtProxyTcpTransport, type Message } from '@mtcute/node'
import { checkChannel, parseProxy, scheduleTime } from '../src/policy.js'
import { permissions } from '../src/policy.js'
import { createServer } from '../src/server.js'
import { Store } from '../src/store.js'
import { Channel, makeClient, summarize, verify } from '../src/telegram.js'
import { prepare, content } from '../src/content.js'
import { protect } from '../src/vault.js'
import { archived, search, sync, writing } from '../src/archive.js'
import { duplicateKeys } from '../src/delivery.js'
import { register } from '../src/register.js'
import { profileName } from '../src/vault.js'
import { report } from '../src/reports.js'

const channelId = -1000000000123
const peer = { _: 'inputPeerChannel', channelId: 123 }
const identity = { id: channelId, username: 'ExampleFeed', channel: true, canPost: true }
const secret = 'ab'.repeat(16)
const proxyLink = 'tg://proxy?server=localhost&port=443&secret=' + secret
const folders: string[] = []

function temporary() {
  const path = mkdtempSync(join(tmpdir(), 'atlas-test-'))
  folders.push(path)
  return path
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.useRealTimers()
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('channel policy', () => {
  it('rejects peer substitutions, groups, lost rights and renamed channels', () => {
    for (const change of [{ id: 123 }, { id: channelId - 1 }, { username: 'elsewhere' }, { channel: false }, { canPost: false }]) {
      expect(() => checkChannel({ ...identity, ...change }, 'ExampleFeed', channelId)).toThrow()
    }
    expect(() => summarize({ chat: { id: 123 } } as Message, channelId)).toThrow()
  })

  it('stops before requesting any history or details for a reassigned username', async () => {
    const client = { resolvePeer: vi.fn().mockResolvedValue(peer), getChat: vi.fn() }
    await expect(verify(client as unknown as TelegramClient, 'ExampleFeed', channelId - 1)).rejects.toThrow()
    expect(client.getChat).not.toHaveBeenCalled()
  })

  it('accepts standard, DD and Fake TLS proxy links with the domain intact', () => {
    const tls = 'ee' + secret + Buffer.from('example.org').toString('hex')
    for (const key of [secret, 'dd' + secret, tls]) {
      const parsed = parseProxy('https://t.me/proxy?server=localhost&port=1234&secret=' + key)
      expect(parsed.secret).toBe(key)
      expect(new MtProxyTcpTransport(parsed)).toBeDefined()
    }
    expect(parseProxy(proxyLink).port).toBe(443)
    expect(() => parseProxy('')).toThrow()
    expect(() => parseProxy(proxyLink + '&port=80')).toThrow()
    expect(() => parseProxy(proxyLink.replace('tg://proxy', 'tg://socks'))).toThrow()
  })

  it('checks time zones and refuses near-immediate scheduled delivery', () => {
    expect(scheduleTime('2031-02-03T19:30:00+03:30', 0)?.toISOString()).toBe('2031-02-03T16:00:00.000Z')
    expect(() => scheduleTime('2031-02-03T19:30:00')).toThrow()
    expect(() => scheduleTime(new Date(Date.now() + 5_000).toISOString())).toThrow()
  })
})

describe('local content and persistence', () => {
  it('counts an album once and keeps unknown views separate from zero', () => {
    const sample = {
      text: 'نمونه', media: null, album: '1', forwarded: false, views: 5,
      reactions: 1, forwards: 2, scheduled: false, date: '2026-12-15T10:00:00Z',
    }
    const stats = report([
      { ...sample, id: 4 }, { ...sample, id: 3 },
      { ...sample, id: 2, album: null, views: null },
      { ...sample, id: 1, album: null, views: 0, date: '2026-12-04T10:00:00Z' },
    ], 7, '2026-12-16T00:00:00Z')
    expect(stats.current).toMatchObject({ posts: 2, medianViews: 5, measuredViews: 1 })
    expect(stats.previous).toMatchObject({ posts: 1, medianViews: 0 })
  })

  it('reserves a write across concurrent processes before delivery', async () => {
    const file = join(temporary(), 'parallel.sqlite')
    const key = randomBytes(32)
    const first = new Store(file, key)
    const second = new Store(file, key)
    const send = vi.fn(async () => 57)
    try {
      const calls = await Promise.allSettled([first.once('key', 'p', send), second.once('key', 'p', send)])
      expect(calls.map(result => result.status)).toEqual(['fulfilled', 'rejected'])
      expect(await second.once('key', 'p', send)).toBe(57)
      expect(send).toHaveBeenCalledTimes(1)
    } finally {
      first.close()
      second.close()
    }
  })

  it('preserves Persian formatting and blocks filesystem escapes and oversized captions', async () => {
    const root = temporary()
    const file = 'cover.png'
    writeFileSync(join(root, file), Buffer.from('89504e470d0a1a0a', 'hex'))
    const post = content.parse({ text: '<b>سلام</b>\nAtlas', format: 'html', files: [file] })
    const prepared = await prepare(post, root)
    expect(prepared.text.text).toBe('سلام\nAtlas')
    expect(prepared.text.entities).toHaveLength(1)
    for (const name of ['../test.png', 'https://example.com/img.jpg', '.env', 'cover.png:secret']) {
      await expect(prepare({ ...post, files: [name] }, root)).rejects.toThrow()
    }
    await expect(prepare({ ...post, text: 'آ'.repeat(1025) }, root)).rejects.toThrow()
  })

  it.runIf(process.platform === 'win32')('round-trips a dummy Windows secret without writing a session', () => {
    const value = randomBytes(64)
    const encrypted = protect(value, 'Protect')
    expect(encrypted.equals(value)).toBe(false)
    expect(protect(encrypted, 'Unprotect').equals(value)).toBe(true)
  })

  it('encrypts content, expires records, and blocks uncertain retries after restart', async () => {
    const file = join(temporary(), 'test.sqlite')
    const key = randomBytes(32)
    let db = new Store(file, key)
    db.set('recent', 'secret-post', 1000)
    await expect(db.once('req', 'hash', async () => { throw new Error('timeout') })).rejects.toThrow()
    db.close()
    expect(readFileSync(file).includes('secret-post')).toBe(false)
    db = new Store(file, key)
    try {
      expect(db.get('recent')).toBe('secret-post')
      const retry = vi.fn()
      await expect(db.once('req', 'hash', retry)).rejects.toThrow(/uncertain/)
      expect(retry).not.toHaveBeenCalled()
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000)
      expect(db.get('recent')).toBeUndefined()
    } finally { db.close() }
  })
})

it('runs real MCP handlers with a mocked Telegram connection, including the native scheduled album path', async () => {
  const mediaRoot = temporary()
  const store = new Store(':memory:', randomBytes(32))
  const mock = TelegramClient.prototype
  vi.spyOn(mock, 'importSession').mockResolvedValue()
  vi.spyOn(mock, 'connect').mockResolvedValue()
  vi.spyOn(mock, 'getMe').mockResolvedValue({ id: 7 } as never)
  vi.spyOn(mock, 'resolvePeer').mockResolvedValue(peer as never)
  const getChat = vi.spyOn(mock, 'getChat').mockResolvedValue({ ...identity, isCreator: true, chatType: 'channel' } as never)
  const msg = { id: 57, chat: { id: channelId }, text: 'سلام', date: new Date(), isScheduled: false }
  const history = vi.spyOn(mock, 'getHistory').mockResolvedValue([msg, { ...msg, id: 56, text: 'forward', forward: {} }] as never)
  const send = vi.spyOn(mock, 'sendText').mockResolvedValue(msg as never)
  vi.spyOn(mock, 'getAllScheduledMessages').mockResolvedValue([])
  vi.spyOn(mock, 'uploadFile').mockResolvedValue({} as never)
  const album = vi.spyOn(mock, 'sendMediaGroup').mockResolvedValue([{ ...msg, isScheduled: true }, { ...msg, id: 58, isScheduled: true }] as never)
  vi.spyOn(mock, 'getMessages').mockResolvedValue([msg] as never)
  vi.spyOn(mock, 'getScheduledMessages').mockResolvedValue([{ ...msg, isScheduled: true }] as never)
  const edit = vi.spyOn(mock, 'editMessage').mockResolvedValue(msg as never)
  const cancel = vi.spyOn(mock, 'deleteScheduledMessages').mockResolvedValue()
  const channel = await Channel.connect({ apiId: 1, apiHash: 'a'.repeat(32), proxyLink, session: '', storageKey: '', accountId: 7, channelId }, 'ExampleFeed')
  const server = createServer('ExampleFeed', async () => ({ channel, store, mediaRoot }), false, permissions)
  const client = new Client({ name: 'local-tests', version: '1.0' }, { capabilities: { elicitation: { form: {} } } })
  const confirm = vi.fn(async () => ({ action: 'decline' as const }))
  client.setRequestHandler(ElicitRequestSchema, confirm)
  const [left, right] = InMemoryTransport.createLinkedPair()
  await server.connect(left)
  await client.connect(right)
  const call = (name: string, args = {}) => client.callTool({ name, arguments: args })
  try {
    const tools = (await client.listTools()).tools
    expect(tools.map(t => t.name)).toEqual(expect.arrayContaining(['reply_comment', 'sync_archive', 'download_media', 'get_performance_report']))
    expect(tools.every(t => t.inputSchema.additionalProperties === false)).toBe(true)
    expect((await call('get_posts', { chatId: 'other' })).isError).toBe(true)
    expect(history).not.toHaveBeenCalled()
    const samples = await call('get_writing_context')
    expect(JSON.stringify(samples)).toContain('سلام')
    expect(JSON.stringify(samples)).not.toContain('"forward"')
    expect((await call('get_channel_brief')).isError).toBeFalsy()
    expect(history).toHaveBeenCalledTimes(1)
    const draft = await call('manage_drafts', { action: 'save', post: { text: 'پیش‌نویس' } })
    expect(draft.isError).toBeFalsy()
    expect(JSON.stringify(await call('manage_drafts', { action: 'list' }))).toContain('پیش‌نویس')
    expect((await call('edit_post', { text: 'ویرایش', id: 57, requestId: 'edit-manual' })).isError).toBeFalsy()
    expect(edit).toHaveBeenCalledWith(expect.objectContaining({ chatId: peer, message: 57 }))
    const post = { text: 'سلام', requestId: 'test-send-1' }
    expect((await call('publish_post', { ...post, peer: 'someone' })).isError).toBe(true)
    expect(send).not.toHaveBeenCalled()
    expect((await call('publish_post', post)).isError).toBeFalsy()
    expect((await call('publish_post', post)).isError).toBeFalsy()
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]![0]).toEqual(peer)
    expect((await call('publish_post', { ...post, text: 'changed' })).isError).toBe(true)
    const files = ['one.png', 'two.png']
    for (const file of files) writeFileSync(join(mediaRoot, file), Buffer.from('89504e470d0a1a0a', 'hex'))
    const scheduleAt = new Date(Date.now() + 3600_000).toISOString()
    expect((await call('publish_post', { ...post, files, scheduleAt, requestId: 'test-album' })).isError).toBeFalsy()
    expect(album).toHaveBeenCalledWith(peer, expect.any(Array), { schedule: new Date(scheduleAt), sendAs: peer })
    expect((await call('manage_schedule', { action: 'reschedule', id: 57, scheduleAt, requestId: 'reschedule-1' })).isError).toBeFalsy()
    expect(edit).toHaveBeenCalledWith({ chatId: peer, message: 57, scheduleDate: new Date(scheduleAt) })
    expect((await call('manage_schedule', { action: 'cancel', id: 57, requestId: 'cancel-1' })).isError).toBeFalsy()
    expect(cancel).toHaveBeenCalledWith(peer, [57])
    const discussion = { id: -1000000000456, inputPeer: { _: 'inputPeerChannel', channelId: 456 } }
    const root = { id: 90, chat: discussion }
    const comment = { ...msg, id: 91, chat: discussion, replyToMessage: { id: 90 }, text: 'چرا؟' }
    const other = { ...comment, id: 92, replyToMessage: { id: 89 } }
    vi.spyOn(mock, 'getMessages').mockImplementation(async (_, id) => [id === 57 ? { ...msg, replies: { hasComments: true, discussion: discussion.id } } : id === 91 ? comment : other] as never)
    vi.spyOn(mock, 'getDiscussionMessage').mockResolvedValue(root as never)
    vi.spyOn(mock, 'searchMessages').mockResolvedValue([comment, other] as never)
    const comments = await call('get_comments', { id: 57 })
    expect(JSON.stringify(comments)).toContain('چرا؟')
    expect(JSON.parse((comments.content as any)[0].text).comments.map((row: { id: number }) => row.id)).toEqual([91])
    const reply = { id: 57, text: 'توضیح', comment: 92, requestId: 'comment-1' }
    expect((await call('reply_comment', reply)).isError).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
    send.mockResolvedValue(comment as never)
    expect((await call('reply_comment', { ...reply, comment: 91, requestId: 'comment-2' })).isError).toBeFalsy()
    expect(send).toHaveBeenLastCalledWith(discussion.inputPeer, expect.anything(), expect.objectContaining({ replyTo: 91, threadId: 90, sendAs: peer }))
    getChat.mockResolvedValue({ ...identity, username: 'changed', isCreator: true, chatType: 'channel' } as never)
    expect((await call('get_posts')).isError).toBe(true)
    expect((await call('publish_post', { ...post, requestId: 'after-rename' })).isError).toBe(true)
    expect(send).toHaveBeenCalledTimes(2)
    expect(confirm).not.toHaveBeenCalled()
  } finally {
    await client.close()
    await channel.close()
    store.close()
  }
})

it('continues encrypted history, reconciles deletions, filters forwards and retains reaction samples', async () => {
  const store = new Store(':memory:', randomBytes(32))
  const post = (id: number, text = 'متن #API') => ({ id, text, forwarded: id === 2 ? true : null, reactions: null })
  const scan = vi.fn().mockResolvedValueOnce({ posts: [post(4), post(3)], next: 3 })
    .mockResolvedValueOnce({ posts: [post(2), post(1)], next: null })
    .mockResolvedValueOnce({ posts: [post(5), post(4, 'ویرایش')], next: null })
    .mockResolvedValueOnce({ posts: [post(5), post(1)], next: null })
  const channel = { scan } as unknown as Channel
  try {
    store.set('authored:4', true)
    expect((await sync(store, channel, false)).complete).toBe(false)
    expect((await sync(store, channel, false)).stored).toBe(4)
    expect(scan).toHaveBeenLastCalledWith(3, undefined)
    const a = archived(store)
    a.posts[0]!.reactions = 9
    store.set('archive', a)
    expect((await sync(store, channel, false)).stored).toBe(5)
    expect(scan).toHaveBeenLastCalledWith(undefined, 4)
    const page = search(store, 'api', 2)
    expect(page.posts.map(p => p.id)).toEqual([5, 3])
    expect(search(store, 'api', 2, page.nextBefore).posts.map(p => p.id)).toEqual([2, 1])
    const written = writing(archived(store).posts, 10, undefined, true)
    expect(written.examples).toMatchObject([{ id: 4, text: 'ویرایش', reactions: 9 }])
    expect((await sync(store, channel, true)).stored).toBe(2)
  } finally { store.close() }
})

it('compares canonical source URLs across different messages and requests', async () => {
  const keys = async (text: string) => duplicateKeys((await prepare(content.parse({ text }), '')).preview)
  const first = await keys('یکی https://example.org/page?utm_source=x&a=2#one')
  const next = await keys('دو https://EXAMPLE.ORG/page?a=2')
  expect(next[0]).not.toBe(first[0])
  expect(next[1]).toBeTruthy()
  expect(first[1]).toBe(next[1])
})

it('isolates client registrations and refuses path-shaped profile names', () => {
  vi.stubEnv('ATLAS_PROFILE', '../escape')
  expect(() => profileName()).toThrow()
  const dir = temporary()
  expect(() => register('cursor', 'work', 'file', 'relative')).toThrow(/full path/)
  const cursor = register('cursor', 'work', 'file', '"' + dir + '"')
  register('cursor', 'another', 'file', dir)
  expect(Object.keys(JSON.parse(readFileSync(cursor, 'utf8')).mcpServers)).toEqual(['atlas_work', 'atlas_another'])
  expect(() => register('cursor', 'work', 'changed', dir)).toThrow()
  const codex = register('codex', 'work', 'entry', dir)
  expect(readFileSync(codex, 'utf8')).toContain('[mcp_servers.atlas_work]')
})

it('constructs the native client for direct connections and rejects invalid proxy strings', async () => {
  const config = { apiId: 1, apiHash: '0'.repeat(32), proxyLink: null }
  const client = makeClient(config)
  await client.destroy()
  expect(() => makeClient({ ...config, proxyLink: '' })).toThrow(/MTProxy/)
})

it('counts an album once across periods, uses preview views and keeps different channels separate', () => {
  const first = { id: 9, peerId: 1, date: '2026-12-08T23:59:59Z', text: 'caption', media: 'photo', album: '1',
    views: 120, reactions: 5, stars: 2, forwarded: false, forwards: 0, scheduled: false }
  const last = { ...first, id: 10, date: '2026-12-09T00:00:01Z', views: 100, reactions: null, stars: null }
  const stats = report([last, first, { ...first, peerId: 2, views: null, reactions: 40 }], 7, '2026-12-16T00:00:00Z')
  expect(stats.current.posts).toBe(0)
  expect(stats.previous).toMatchObject({ posts: 2, messages: 3, paired: 1, pairedViews: 100, reactions: 45,
    pairedReactions: 5, reactionsPer100Views: 5, stars: 4, partial: true })
})
