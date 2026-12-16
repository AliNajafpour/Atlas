import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, expect, it, vi } from 'vitest'
import * as background from '../src/background.js'
import * as gotd from '../src/gotd.js'
import * as vault from '../src/vault.js'
import { agentLogin, loginInput } from '../src/login.js'
import { changeChat, level, matches, messages, readChat, type Access } from '../src/chats.js'
import { createServer } from '../src/server.js'
import { Store } from '../src/store.js'

afterEach(() => vi.restoreAllMocks())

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

it('requires owner approval for a persistent grant, then a separate review for each write', async () => {
  const { run, config, access, thread } = offline()
  const store = new Store(':memory:', randomBytes(32))
  const channel = new background.BackgroundChannel(config, '')
  const server = createServer('', async () => ({ store, channel, mediaRoot: '' }), true, ['read'], 'work', agentLogin())
  const client = new Client({ name: 'owner', version: '1' }, { capabilities: { elicitation: { form: {} } } })
  const confirm = vi.fn(async () => ({ action: 'accept' as const, content: { approve: true } }))
  client.setRequestHandler(ElicitRequestSchema, confirm)
  const [a,b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  await client.connect(b)
  const call = (name: string, args: object) => client.callTool({ name, arguments: { ...args } })
  try {
    expect((await client.listTools()).tools.map(t => t.name)).not.toContain('get_posts')
    expect((await call('connect_telegram', { password: 'fake' })).isError).toBe(true)
    confirm.mockResolvedValueOnce({ action: 'accept', content: { approve: false } })
    const args = { chat: group.key, level: 'read' }
    expect((await call('request_chat_access', args)).isError).toBe(true)
    expect(level(access(), group.key)).toBe('blocked')
    expect((await call('request_chat_access', args)).isError).toBeFalsy()
    expect(level(access(), group.key)).toBe('read')
    expect((await call('download_chat_media', { chat: group.key, id: 3 })).isError).toBe(true)
    const send = { chat: group.key, action: 'send', text: '--peer other', requestId: 'example_1' }
    expect((await call('change_chat_message', send)).isError).toBe(true)
    expect((await call('request_chat_access', { ...args, level: 'review' })).isError).toBeFalsy()
    const otherSender = await call('change_chat_message', { chat: group.key, action: 'delete', id: 2, requestId: 'wrong_sender' })
    expect(otherSender.isError).toBe(true)
    for (let i = 0; i < 2; i++) expect((await call('change_chat_message', send)).isError).toBeFalsy()
    expect(run.mock.calls.filter(([a]) => a[0] === 'send')).toEqual([[['send', '--peer', 'id:55', '--', '--peer other']]])
    expect(confirm).toHaveBeenCalledTimes(4)
    for (const action of ['edit', 'delete']) {
      const payload = { chat: group.key, action, id: 3, requestId: 'repeat_' + action, ...(action === 'edit' ? { text: 'revised' } : {}) }
      const first = await call('change_chat_message', payload)
      expect(first.isError).toBeFalsy()
      expect(await call('change_chat_message', payload)).toEqual(first)
      expect(run.mock.calls.filter(([args]) => args[0] === action)).toHaveLength(1)
      expect((await call('change_chat_message', { ...payload, id: 1 })).isError).toBe(true)
    }
    expect(confirm).toHaveBeenCalledTimes(6)
    confirm.mockImplementationOnce(async () => {
      thread.messages[0]!.text = 'changed outside Atlas'
      return { action: 'accept' as const, content: { approve: true } }
    })
    const changed = await call('change_chat_message', { chat: group.key, action: 'delete', id: 1, requestId: 'changed_1' })
    expect(changed.isError).toBe(true)
    expect(thread.messages.some(m => m.id === 1)).toBe(true)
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
