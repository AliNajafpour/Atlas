import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Chat, User } from '@mtcute/node'
import { content, prepare } from '../src/content.js'
import { deliver } from '../src/delivery.js'
import { LiveReader } from '../src/live.js'
import * as telegram from '../src/telegram.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, expect, it, vi } from 'vitest'
import * as background from '../src/background.js'
import * as gotd from '../src/gotd.js'
import * as vault from '../src/vault.js'
import { AtlasError, settings } from '../src/policy.js'
import { agentLogin, loginInput } from '../src/login.js'
import { changeChat, describeAccess, findChats, level, matches, messages, policy, readChat, requestAccess, type Access } from '../src/chats.js'
import { createServer } from '../src/server.js'
import { Store } from '../src/store.js'

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

const group = { type: 'channel' as const, id: 55, name: 'Book Club', key: 'channel:55' }
const me = { id: 7, type: 'user', bot: false }
const history = { peer: group, messages: [
  { id: 1, date: 1, out: true, from: me, text: 'one' },
  { id: 2, date: 2, out: true, from: group, text: 'anonymous' },
  { id: 3, date: 3, out: true, from: me, text: 'three' },
  { id: 4, date: 4, out: false, from: { ...me, id: 4 }, text: 'other' },
] }
function offline() {
  const config = { accountId: 7, channelId: 99, proxyLink: '', session: '', storageKey: '' }
  let access: Access = { mode: 'selected', rules: {} }
  const thread = structuredClone(history)
  const run = vi.fn(async (args: string[]) => {
    if (args[0] === 'devices') return { current: { app_id: 123 } }
    if (args[0] === 'whoami') return me
    if (args[0] === 'chats') return { chats: [
      { peer: group, last_message: 'private preview' },
      { peer: { ...group, name: 'Managed', id: 99 } },
      { peer: { ...group, name: 'Book Club', id: 60 } },
    ] }
    if (args[0] === 'send') return { peer: 'id:55', message_id: 88 }
    if (args[0] === 'history' || args[0] === 'context') return thread
    if (args[0] === 'edit') {
      thread.messages.find(m => m.id === Number(args[3]))!.text = args[4]!
      return { peer: 'id:55', message_id: Number(args[3]) }
    }
    if (args[0] === 'delete') {
      thread.messages = thread.messages.filter(m => m.id !== Number(args[4]))
      return { count: 1 }
    }
    throw Error('Unexpected operation')
  })
  vi.spyOn(background, 'loadBackground').mockReturnValue(config)
  vi.spyOn(vault, 'loadEncrypted').mockImplementation(() => ({ account: 7, access }))
  vi.spyOn(vault, 'saveEncrypted').mockImplementation((_, value) => { access = (value as { access: Access }).access })
  vi.spyOn(gotd, 'workspace').mockImplementation(async (_, __, fn) => fn(run, ''))
  vi.spyOn(gotd, 'checkCache').mockImplementation(() => {})
  return { run, config, thread, access: () => access }
}

it('scopes each read to an allowed peer and filters only the owner’s messages', async () => {
  const { run, access } = offline()
  await expect(readChat(group.name)).rejects.toThrow(/access/)
  expect(run).not.toHaveBeenCalled()
  access().mode = 'on-demand'
  await expect(readChat('Book Club')).rejects.toThrow(/Ambiguous/)
  await expect(readChat('Managed')).rejects.toThrow(/No exact match/)
  access().rules['channel:60'] = 'blocked'
  const page = await readChat('book CLUB', true)
  expect(page.messages.map(m => m.id)).toEqual([3, 1])
  expect(JSON.stringify(page)).not.toContain('private preview')
  expect(matches([group], 'book', true)).toHaveLength(0)
  expect(matches([group], 'book', false)).toEqual([group])
  expect(messages({ peer: me, messages: [{ id: 1, date: 1, out: true }] }, { type: 'user', id: 7, name: '' }, 7)[0].mine).toBe(true)
  expect(() => messages({ ...history, peer: me }, group, 7)).toThrow(/origin/)
})

it('uses explicit access and writes once without asking the client for confirmation', async () => {
  const { run, config, access } = offline()
  const store = new Store(':memory:', randomBytes(32))
  const channel = new background.BackgroundChannel(config, '')
  const server = createServer('', async () => ({ store, channel, mediaRoot: '' }), true, ['read'], 'work', agentLogin())
  const client = new Client({ name: 'owner', version: '1' }, { capabilities: { elicitation: { form: {} } } })
  const prompt = vi.fn(async () => ({ action: 'decline' as const }))
  client.setRequestHandler(ElicitRequestSchema, prompt)
  const [a,b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  await client.connect(b)
  const call = (name: string, args: object) => client.callTool({ name, arguments: { ...args } })
  try {
    expect((await client.listTools()).tools.map(t => t.name)).not.toContain('get_posts')
    expect((await call('connect_telegram', { password: 'fake' })).isError).toBe(true)
    const args = { chat: group.key, level: 'read' }
    expect((await call('request_chat_access', args)).isError).toBeFalsy()
    expect(level(access(), group.key)).toBe('read')
    expect((await call('download_chat_media', { chat: group.key, id: 3 })).isError).toBe(true)
    const send = { chat: group.key, action: 'send', text: '--peer other', requestId: 'example_1' }
    expect((await call('change_chat_message', send)).isError).toBe(true)
    expect((await call('request_chat_access', { mode: 'on-demand' })).isError).toBeFalsy()
    expect((await call('change_chat_message', send)).isError).toBe(true)
    expect((await call('request_chat_access', { ...args, level: 'write' })).isError).toBeFalsy()
    const ambiguous = await call('change_chat_message', { ...send, chat: group.name })
    expect(ambiguous.isError).toBe(true)
    expect(JSON.stringify(ambiguous)).toContain('Ambiguous')
    expect(run.mock.calls.some(([a]) => a[0] === 'send')).toBe(false)
    const otherSender = await call('change_chat_message', { chat: group.key, action: 'delete', id: 2, requestId: 'wrong_sender' })
    expect(otherSender.isError).toBe(true)
    for (let i = 0; i < 2; i++) expect((await call('change_chat_message', send)).isError).toBeFalsy()
    expect(run.mock.calls.filter(([a]) => a[0] === 'send')).toEqual([[['send', '--peer', 'id:55', '--', '--peer other']]])
    expect((await call('change_chat_message', { ...send, text: 'changed' })).isError).toBe(true)
    for (const action of ['edit', 'delete']) {
      const payload = { chat: group.key, action, id: 3, requestId: 'repeat_' + action, ...(action === 'edit' ? { text: 'revised' } : {}) }
      const first = await call('change_chat_message', payload)
      expect(first.isError).toBeFalsy()
      expect(await call('change_chat_message', payload)).toEqual(first)
      expect(run.mock.calls.filter(([args]) => args[0] === action)).toHaveLength(1)
      expect((await call('change_chat_message', { ...payload, id: 1 })).isError).toBe(true)
    }
    const report = await call('review_chat_access', { count: 30 })
    expect(report.isError).toBeFalsy()
    expect(JSON.stringify(report)).toContain('request_chat_access.write')
    expect(JSON.stringify(report)).not.toContain('--peer other')
    expect(prompt).not.toHaveBeenCalled()
    await expect(changeChat(group.key, 'send', undefined, 'hi', async (_, __, execute) => {
      access().rules[group.key] = 'blocked'
      return execute()
    })).rejects.toThrow(/permission/)
  } finally { await client.close(); store.close() }
})

it('returns only a local QR path, replaces old images and cancels pending login', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-test-'))
  const files = [join(dir, '1.png'), join(dir, '2.png')]
  const login = agentLogin()
  let prompt: gotd.LoginPrompt
  vi.spyOn(background, 'hasBackground').mockReturnValue(false)
  vi.spyOn(background, 'setupBackground').mockImplementation(async (_, __, p) => {
    prompt = p!
    return new Promise((_, reject) => prompt.signal.addEventListener('abort', () => reject(Error('private'))))
  })
  const save = vi.spyOn(vault, 'saveEncrypted').mockImplementation(() => {})
  try {
    expect(loginInput.safeParse({ action: 'start', proxyLink: 'fake' }).success).toBe(false)
    expect((await login.call({ action: 'start' })).status).toBe('proxy')
    for (const path of files) {
      writeFileSync(path, 'private')
      prompt!.qr(path)
      const result = await login.call({ action: 'status' })
      expect(result.qrImage).toContain(path.replaceAll('\\', '/'))
      expect(JSON.stringify(result)).not.toContain('private')
    }
    expect(existsSync(files[0]!)).toBe(false)
    expect((await login.call({ action: 'cancel' })).status).toBe('cancelled')
    expect(existsSync(files[1]!)).toBe(false)
    expect(save).not.toHaveBeenCalled()
  } finally { await login.cancel(); rmSync(dir, { recursive: true, force: true }) }
})

it('reports the saved route without exposing it or accepting changes from the agent', async () => {
  const { config } = offline()
  const login = agentLogin({ username: '', mode: 'background', permissions: ['read'], watch: false })
  const link = 'tg://proxy?server=localhost&port=443&secret=' + 'ab'.repeat(16)
  for (const proxyLink of [null, link]) {
    vi.mocked(background.loadBackground).mockReturnValue({ ...config, proxyLink })
    const saved = await login.call({ action: 'status' })
    expect(saved).toMatchObject({ via: proxyLink === null ? 'Direct' : 'MTProxy', access: 'selected' })
    expect(JSON.stringify(saved)).not.toContain(link)
  }
  expect(loginInput.safeParse({ action: 'start', noProxy: true }).success).toBe(false)
})

it('discards an in-flight read if access is revoked before Telegram responds', async () => {
  const { access, run } = offline()
  access().rules[group.key] = 'read'
  const reply = run.getMockImplementation()!
  run.mockImplementation(async args => {
    if (args[0] === 'history') access().rules[group.key] = 'blocked'
    return reply(args)
  })
  await expect(readChat(group.key)).rejects.toThrow(/permission/)
})

it('expires both kinds of grants and preserves blocks and legacy write rules', async () => {
  const { access, run } = offline()
  vi.useFakeTimers()
  const timed = { chat: group.key, level: 'read' as const, minutes: 2 }
  vi.mocked(vault.loadEncrypted).mockReturnValueOnce({ account: 7, access: { mode: 'selected', rules: { [group.key]: 'review', 'user:44': { level: 'review', until: Date.now() + 1000 } } } })
  expect(describeAccess(7).chats.map(r => r.level)).toEqual(['write', 'write'])
  await expect(requestAccess({ ...timed, minutes: 0 })).rejects.toThrow()
  await expect(requestAccess({ ...timed, level: 'blocked' })).rejects.toThrow()
  expect(access().rules).toEqual({})
  await requestAccess(timed)
  await requestAccess({ mode: 'on-demand', minutes: 3 })
  expect(level(policy(7), group.key)).toBe('read')
  expect(level(policy(7), 'user:44')).toBe('write')
  vi.advanceTimersByTime(120_000)
  expect(level(policy(7), group.key)).toBe('blocked')
  expect(describeAccess(7).chats[0]).toMatchObject({ chat: group.key, level: 'blocked' })
  vi.advanceTimersByTime(60_000)
  expect(policy(7).mode).toBe('selected')
  expect(level(policy(7), 'user:44')).toBe('blocked')
  run.mockClear()
  await requestAccess({ chat: group.key, level: 'blocked' })
  await expect(readChat(group.key)).rejects.toThrow(/access/)
  expect(run).not.toHaveBeenCalled()
})

it('protects the activity log, records outcomes without message bodies and expires events', async () => {
  vi.useFakeTimers()
  const dir = mkdtempSync(join(tmpdir(), 'atlas-log-'))
  const path = join(dir, 'log.sqlite')
  const store = new Store(path, randomBytes(32))
  try {
    await store.track('read_chat', async () => ({ dialog: group, messages: ['private-message'] }))
    await store.track('change_chat_message.send', async () => ({ chat: group.key, text: 'private-text' }))
    await expect(store.track('read_chat', async () => { throw new AtlasError('Permission denied') })).rejects.toThrow()
    expect(store.activity().map((e: any) => e.outcome)).toEqual(['denied', 'completed', 'completed'])
    expect(JSON.stringify(store.activity())).not.toMatch(/private-|Book Club/)
    expect(readFileSync(path).toString('latin1')).not.toMatch(/channel:55|read_chat|private-/)
    vi.advanceTimersByTime(30 * 86400_000)
    expect(store.activity()).toEqual([])
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})

it('uses a short encrypted index, preserves int64 hashes, discards previews and revalidates every account', async () => {
  const { access, run, thread } = offline()
  vi.useFakeTimers()
  access().rules[group.key] = 'read'
  const dir = mkdtempSync(join(tmpdir(), 'atlas-peers-'))
  const path = join(dir, 'index.sqlite')
  const store = new Store(path, randomBytes(32))
  const original = '{"peers":{"channel_:55":-9223372036854775808,"channel_:60":1234,"users_:123":901},"phones":{"private-phone":"users_:123"}}'
  vi.mocked(gotd.checkCache).mockRestore()
  vi.mocked(gotd.workspace).mockImplementation(async (_, __, fn) => {
    gotd.restorePeers(dir, original)
    return fn(run, dir)
  })
  try {
    const first = await findChats('book', { store })
    expect(first).toMatchObject({ cached: false, chats: [group], limited: false })
    const entry = store.get<{ peers: string }>('chat-index')
    expect(entry!.peers).toBe('{"peers":{"channel_:55":-9223372036854775808}}')
    expect(JSON.stringify(entry)).not.toMatch(/private|channel:60|Managed/)
    expect(readFileSync(path).toString('latin1')).not.toMatch(/Book Club|9223372036854775808/)
    expect((await findChats('book', { store })).cached).toBe(true)
    const read = () => readChat(group.name, true, 1, '', undefined, { store })
    expect((await read()).messages[0]!.text).toBe('three')
    expect(run.mock.calls.filter(([args]) => args[0] === 'chats')).toHaveLength(2)
    expect(run.mock.calls.filter(([args]) => args[0] === 'whoami')).toHaveLength(3)
    thread.peer.name = 'Renamed'
    await expect(read()).rejects.toThrow(/identity changed/)
    expect(store.get('chat-index')).toBeUndefined()
    await findChats('book', { store })
    expect((await findChats('book', { store, refresh: true })).cached).toBe(false)
    vi.advanceTimersByTime(5 * 60_000)
    expect((await findChats('book', { store })).cached).toBe(false)
    access().rules[group.key] = { level: 'read', until: Date.now() + 60_000 }
    expect((await findChats('book', { store })).cached).toBe(false)
    vi.advanceTimersByTime(60_000)
    expect(store.get('chat-index')).toBeUndefined()
    await expect(read()).rejects.toThrow(/access/)
    access().rules[group.key] = 'blocked'
    await expect(read()).rejects.toThrow(/access/)
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})

it('distinguishes a revoked session from outages and only reconnects on request using the saved route', async () => {
  const { config } = offline()
  const prior = settings.parse({ mode: 'background', username: '', permissions: ['read'] })
  vi.mocked(background.loadBackground).mockReturnValue({ ...config, channelId: 0 })
  const reset = vi.fn(async () => {})
  const login = agentLogin(prior, reset)
  vi.spyOn(background, 'hasBackground').mockReturnValue(true)
  const check = vi.spyOn(background, 'checkAccount')
  const start = vi.spyOn(background, 'setupBackground').mockImplementation(async (_, __, prompt) => {
    expect(await prompt!.proxy()).toBe(config.proxyLink)
  })
  check.mockRejectedValueOnce(new AtlasError('Telegram session expired or revoked.'))
  expect(await login.call({ action: 'health' })).toMatchObject({ status: 'reconnect_required', verified: false })
  check.mockRejectedValueOnce(new AtlasError('timeout'))
  expect(await login.call({ action: 'status' })).toMatchObject({ status: 'unreachable', verified: false })
  check.mockRejectedValueOnce(new AtlasError('FLOOD_WAIT_55'))
  expect(await login.call({ action: 'health' })).toMatchObject({ status: 'rate_limited' })
  expect(start).not.toHaveBeenCalled()
  await expect(login.call({ action: 'reconnect', channel: 'Another' })).rejects.toThrow(/original/)
  await login.call({ action: 'reconnect' })
  await login.call({ action: 'status' })
  expect(start).toHaveBeenCalledOnce()
  expect(reset).toHaveBeenCalledOnce()
  const verified = await login.call({ action: 'health' })
  expect(verified).toMatchObject({ status: 'configured', verified: true })
  expect(vault.saveEncrypted).not.toHaveBeenCalled()
})

it('repairs interrupted first sign-in from a verified binding without reissuing credentials', async () => {
  const { config } = offline()
  vi.spyOn(background, 'hasBackground').mockReturnValue(true)
  vi.mocked(background.loadBackground).mockReturnValue({ ...config, channelId: 0 })
  const start = vi.spyOn(background, 'setupBackground')
  const login = agentLogin()
  const result = await login.call({ action: 'start' })
  expect(result).toMatchObject({ verified: true, status: 'configured' })
  expect(vault.saveEncrypted).toHaveBeenCalledWith('settings.dpapi', expect.objectContaining({ username: '', permissions: ['read'] }))
  expect(start).not.toHaveBeenCalled()
})

it('pages visible name matches and signals the upstream folder limit', async () => {
  const { access, run } = offline()
  access().mode = 'on-demand'
  const reply = run.getMockImplementation()!
  run.mockImplementation(async args => {
    if (args[0] !== 'chats') return reply(args)
    const chats = Array.from({ length: 1000 }, (_, i) => ({ peer: { ...group, id: 500 + i } }))
    return { chats }
  })
  const first = await findChats('book')
  expect(first).toMatchObject({ limited: true, nextOffset: 20 })
  expect(first.chats).toHaveLength(20)
  const next = await findChats('book', undefined, first.nextOffset!)
  expect(next.chats[0]!.id).toBe(520)
})

it('keeps the previous login and permissions after an unsuccessful reconnect', async () => {
  const { config } = offline()
  vi.spyOn(background, 'hasBackground').mockReturnValue(true)
  vi.mocked(background.loadBackground).mockReturnValue({ ...config, channelId: 0 })
  vi.spyOn(background, 'setupBackground').mockRejectedValue(new AtlasError('Use the original Telegram account.'))
  const reset = vi.fn()
  const login = agentLogin(settings.parse({ username: '', mode: 'background', permissions: ['read'] }), reset)
  await login.call({ action: 'reconnect' })
  expect(await login.call({ action: 'status' })).toMatchObject({ status: 'failed', message: 'Use the original Telegram account.' })
  expect(reset).not.toHaveBeenCalled()
  expect(vault.saveEncrypted).not.toHaveBeenCalled()
  expect(await login.call({ action: 'health' })).toMatchObject({ verified: true })
})

function liveFixture() {
  const { config, access, run } = offline()
  config.session = Buffer.from(JSON.stringify({ Version: 1, Data: {
    DC: 2, AuthKey: Buffer.alloc(256).toString('base64'),
  } })).toString('base64')
  access().rules[group.key] = 'read'
  const store = new Store(':memory:', randomBytes(32))
  const raw = { _: 'channel', id: 55, title: group.name, username: 'BookClub', broadcast: true, accessHash: 1n }
  const peer = { _: 'peerChannel', channelId: 55 }
  const albums = [6100, 6084, 6081]
  const rows = Array.from({ length: 50 }, (_, i) => {
    const id = 6109 - i
    const album = albums.find(a => a === id || a + 1 === id)
    return { id, chat: new Chat(raw as never), raw: {}, date: new Date(0), text: 'post', views: 100,
      groupedId: album && BigInt('900719925474099' + album),
      reactions: album && album !== id ? null : { reactions: [
        { emoji: '👍', count: 2 }, { emoji: 9007199254740993n, count: 1 }, { isPaid: true, count: 1 },
      ] } }
  })
  const api = {
    importSession: vi.fn(), connect: vi.fn(), destroy: vi.fn(), onConnectionState: { add: vi.fn() },
    getMe: vi.fn(async () => me), getHistory: vi.fn(async () => rows),
    call: vi.fn(async (request: { _: string }) => {
      if (request._ === 'contacts.resolveUsername') return { peer, chats: [raw] }
      if (request._ === 'messages.getMessagesViews') return { views: [{ views: 0 }, {}] }
      if (request._ === 'messages.getMessagesReactions') return { updates: [
        { _: 'updateMessageReactions', peer, msgId: 6109, reactions: { results: [] } },
      ] }
      throw Error('Unexpected operation')
    }),
  }
  vi.spyOn(telegram, 'makeClient').mockReturnValue(api as never)
  const live = new LiveReader(config, store)
  const read = (refresh = false) => readChat('@BookClub', false, 50, '', 6110, { live, store, refresh })
  const close = async () => { await live.close(); store.close() }
  return { api, rows, read, access, raw, close, run, config, live, store }
}

it('reuses the verified session for private messages, rejects retargeting and never repeats an uncertain send', async () => {
  const { api, access, live, store, run, close } = liveFixture()
  const user = { _: 'user', id: 33, firstName: 'Alex', username: 'testalex', accessHash: 1n }
  const peer = new User(user as never)
  const message = { id: 51, chat: peer, isOutgoing: true, raw: {}, date: new Date(), text: 'تست' }
  const sendText = vi.fn(async () => message)
  const getPeerDialogs = vi.fn(async () => [{ peer }])
  const getMessages = vi.fn(async () => [message])
  const editMessage = vi.fn(async () => message)
  Object.assign(api, { sendText, getPeerDialogs, getMessages, editMessage })
  api.call.mockImplementation(async () => ({ peer: { _: 'peerUser', userId: user.id }, users: [user], chats: [] }) as never)
  api.getHistory.mockResolvedValue([message] as never)
  const change = (key: string, id?: number, name = '@TestAlex') => changeChat(name, id ? 'edit' : 'send', id, 'تست',
    (target, data, execute, original) => deliver(store, 'test', target, 'write', key, data, execute, [], original), { live, store })
  try {
    access().rules['user:33'] = 'read'
    await expect(change('send-001')).rejects.toThrow(/permission/)
    access().rules['user:33'] = 'write'
    getPeerDialogs.mockResolvedValueOnce([])
    await expect(change('send-001')).rejects.toThrow(/dialog/)
    for (let i = 0; i < 2; i++) expect(await change('send-001')).toEqual({ peer: 'id:33', message_id: 51 })
    expect(sendText).toHaveBeenCalledTimes(1)
    expect(sendText).toHaveBeenCalledWith(peer.inputPeer, 'تست')
    const page = await readChat('@testalex', true, 1, '', undefined, { live, store })
    expect(page.messages).toMatchObject([{ id: 51, mine: true, text: 'تست' }])
    getMessages.mockResolvedValueOnce([{ ...message, isOutgoing: false }])
    await expect(change('edit-001', 51)).rejects.toThrow(/outgoing/)
    getMessages.mockImplementationOnce(async () => {
      access().rules['user:33'] = 'blocked'
      return [message]
    })
    await expect(change('edit-001', 51)).rejects.toThrow(/permission/)
    expect(editMessage).not.toHaveBeenCalled()
    access().rules['user:33'] = 'write'
    await change('edit-001', 51)
    expect(editMessage).toHaveBeenCalledTimes(1)
    sendText.mockRejectedValueOnce(Error('timeout'))
    await expect(change('send-002')).rejects.toThrow(/timeout/)
    await expect(change('send-002')).rejects.toThrow(/uncertain/)
    expect(sendText).toHaveBeenCalledTimes(2)
    Object.assign(api, { iterDialogs: async function* () {
      yield { peer }
      yield { peer: new User({ ...user, id: 34 } as never) }
    } })
    access().mode = 'on-demand'
    await expect(change('send-003', undefined, 'Alex')).rejects.toThrow(/Ambiguous/)
    user.id = 34
    await expect(change('send-003')).rejects.toThrow(/ownership/)
    expect(sendText).toHaveBeenCalledTimes(2)
    expect(run.mock.calls).toEqual([[['devices']]])
  } finally { await close() }
})

it('publishes a captioned photo through the live connection and rechecks rights after upload', async () => {
  const { api, raw, config, live, run, close } = liveFixture()
  config.channelId = raw.id
  Object.assign(raw, { creator: true })
  const channel = new background.BackgroundChannel(config, raw.username, live)
  const dir = mkdtempSync(join(tmpdir(), 'atlas-photo-'))
  const uploadFile = vi.fn(async () => ({ _: 'inputFile' }))
  const sent = { id: 41, chat: new Chat(raw as never), date: new Date(), isScheduled: false }
  const sendMedia = vi.fn(async () => sent)
  const sendText = vi.fn(async () => sent)
  Object.assign(api, { uploadFile, sendMedia, sendText })
  try {
    const post = await prepare(content.parse({ text: 'تست' }), dir)
    expect(await channel.publish(post)).toMatchObject([{ id: 41, url: 'https://t.me/BookClub/41' }])
    expect(sendText).toHaveBeenCalledTimes(1)
    writeFileSync(join(dir, 'test.jpg'), Buffer.from('ffd8ff', 'hex'))
    const photo = await prepare(content.parse({ files: ['test.jpg'], text: 'تست' }), dir)
    background.validateBackground(photo, true)
    expect(photo.preview.attachments[0].kind).toBe('photo')
    await channel.publish(photo)
    expect(sendMedia).toHaveBeenCalledWith(sent.chat.inputPeer, expect.objectContaining({ type: 'photo', caption: photo.text }), expect.anything())
    uploadFile.mockImplementationOnce(async () => {
      Object.assign(raw, { creator: false })
      return { _: 'inputFile' }
    })
    await expect(channel.publish(photo)).rejects.toThrow(/access/)
    expect(sendMedia).toHaveBeenCalledTimes(1)
    expect(run.mock.calls).toEqual([[['devices']]])
  } finally { await close(); rmSync(dir, { recursive: true, force: true }) }
})

it('reads 50 live channel messages in one request, groups albums and reuses only the connection and peer', async () => {
  const { api, rows, read, close, run } = liveFixture()
  try {
    const page = await read()
    expect(page).toMatchObject({ nextBefore: 6060, source: 'telegram-api', analysis: {
      messages: 50, posts: 47, paired: 47, partial: false, views: 4700, reactions: 141, stars: 47,
      byEmoji: { '👍': 94, 'custom:9007199254740993': 47 }, reactionsPer100Views: 3,
    } })
    expect(page.messages).toHaveLength(50)
    expect(api.getHistory).toHaveBeenCalledWith(expect.anything(), { limit: 50, offset: { id: 6110, date: 0 } })
    expect(api.call).toHaveBeenCalledTimes(1)
    rows[0]!.views++
    expect(await read()).toMatchObject({ analysis: { views: 4701 } })
    expect(api.getHistory).toHaveBeenCalledTimes(2)
    expect(api.call).toHaveBeenCalledTimes(1)
    expect(run.mock.calls).toEqual([[['devices']]])
    api.onConnectionState.add.mock.calls[0]![0]('offline')
    await read()
    expect(api.getMe).toHaveBeenCalledTimes(2)
    expect(api.call).toHaveBeenCalledTimes(2)
  } finally { await close() }
})

it('batches only missing post counters, never increments views, and distinguishes zero from unknown', async () => {
  const { api, rows, read, close } = liveFixture()
  try {
    for (const row of rows.slice(0, 2)) Object.assign(row, { views: null, reactions: null })
    const page = await read()
    expect(api.call.mock.calls.slice(1).map(([q]) => q)).toEqual([
      expect.objectContaining({ _: 'messages.getMessagesViews', increment: false, id: [6109, 6108] }),
      expect.objectContaining({ _: 'messages.getMessagesReactions', id: [6109, 6108] }),
    ])
    expect(page.messages[0]).toMatchObject({ views: 0, reactions: 0, stars: 0 })
    expect(page.messages[1]).toMatchObject({ views: null, reactions: null, stars: null })
    expect(page).toMatchObject({ analysis: { paired: 46, partial: true, reactionsPer100Views: 3 } })
  } finally { await close() }
})

it('rejects reassigned handles, revoked or expired access, changed profiles and rate limits without stale replies', async () => {
  const { api, read, close, raw, access, config, rows } = liveFixture()
  try {
    await read()
    api.getHistory.mockRejectedValueOnce(Error('FLOOD_WAIT_10'))
    await expect(read()).rejects.toThrow('FLOOD_WAIT')
    raw.id = 56
    await expect(read(true)).rejects.toThrow()
    raw.id = 55
    api.getHistory.mockImplementationOnce(async () => {
      access().rules[group.key] = { level: 'read', until: Date.now() - 1 }
      return rows
    })
    await expect(read()).rejects.toThrow(/permission/)
    access().rules[group.key] = 'blocked'
    await expect(read()).rejects.toThrow(/access/)
    access().rules[group.key] = 'read'
    vi.mocked(background.loadBackground).mockReturnValue({ ...config, session: 'changed' })
    await expect(read()).rejects.toThrow(/Connection changed/)
  } finally { await close() }
})
