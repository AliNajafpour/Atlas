import { z } from 'zod'
import { AtlasError } from './policy.js'
import { checkCache, workspace, type Run } from './gotd.js'
import { downloadFile, loadBackground, verifyAccount } from './background.js'
import { loadEncrypted, saveEncrypted } from './vault.js'

const peer = z.object({ type: z.enum(['user', 'chat', 'channel']), id: z.int().positive(), name: z.string().default(''), username: z.string().optional() })
type Peer = z.infer<typeof peer>
export type Dialog = Peer & { key: string }
const accessFile = 'dialogs.dpapi'
export const chatLevel = z.enum(['blocked', 'read', 'media', 'review'])
export const accessSchema = z.strictObject({
  mode: z.enum(['selected', 'on-demand']),
  rules: z.record(z.string().regex(/^(user|chat|channel):[1-9]\d{0,15}$/), chatLevel),
})
export type Access = z.infer<typeof accessSchema>
export function policy(account: number): Access {
  const saved = loadEncrypted(accessFile)
  if (saved === undefined) return { mode: 'selected', rules: {} }
  const record = z.object({ account: z.literal(account), access: accessSchema }).parse(saved)
  return record.access
}
export function saveAccess(account: number, access: Access) {
  saveEncrypted(accessFile, { account, access: accessSchema.parse(access) })
}

export function level(access: Access, key: string) {
  return access.rules[key] ?? (access.mode === 'on-demand' ? 'review' : 'blocked')
}

export async function listDialogs(run: Run) {
  const dialogs = new Map<string, Dialog>()
  // ponytail: gotd lacks dialog cursors. Use a paginated adapter for folders over 1,000 dialogs.
  for (const archived of [false, true]) {
    const result = z.object({ chats: z.array(z.object({ peer: z.unknown() })).nullable() })
      .parse(await run(['chats', 'list', '--limit', '1000', ...(archived ? ['--archived'] : [])]))
    for (const item of result.chats ?? []) {
      const p = peer.safeParse(item.peer)
      if (!p.success) continue
      const key = p.data.type + ':' + p.data.id
      dialogs.set(key, { ...p.data, key })
    }
  }
  return [...dialogs.values()]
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
  peer: z.object({ type: z.string(), id: z.int() }),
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

async function dialogs<T>(owner: boolean, fn: (items: Dialog[], run: Run, dir: string, id: number) => Promise<T>) {
  const { accountId, session, proxyLink, channelId } = loadBackground()
  const access = policy(accountId)
  if (!owner && access.mode === 'selected' && !Object.values(access.rules).some(v => v !== 'blocked')) {
    throw new AtlasError('Ask the owner for chat access with request_chat_access first.')
  }
  return workspace(proxyLink, session, async (run, dir) => {
    await verifyAccount(run, accountId)
    const items = (await listDialogs(run)).filter(p => p.key !== 'channel:' + channelId)
    const current = policy(accountId)
    return fn(owner ? items : items.filter(p => level(current, p.key) !== 'blocked'), run, dir, accountId)
  })
}

function resolveChat(items: Dialog[], name: string) {
  const found = matches(items, name, true)
  if (found.length !== 1) throw new AtlasError(found.length ? 'Ambiguous name. Specify a unique @username or exact chat key.' : 'No exact match in the available chats.')
  return found[0]!
}

export function findChats(name: string) {
  return dialogs(false, async items => matches(items, name, false).slice(0, 20))
}

export async function requestAccess(input: { mode?: Access['mode'], chat?: string, level?: z.infer<typeof chatLevel> },
  confirm: (summary: string) => Promise<void>) {
  if (input.mode && !input.chat && !input.level) {
    const { accountId } = loadBackground()
    await confirm(input.mode === 'on-demand'
      ? 'Allow the connected agent to read and download from ALL chats on request? Per-chat restrictions remain. Each write still requires review.'
      : 'Restrict access to individually allowed chats? Other chats will be blocked.')
    saveAccess(accountId, { ...policy(accountId), mode: input.mode })
    return { mode: input.mode }
  }
  const { chat, level: grant } = input
  if (!chat || !grant || input.mode) throw new AtlasError('Specify mode alone, or chat and level together.')
  return dialogs(true, async (items, _, __, account) => {
    const p = resolveChat(items, chat)
    const explanations = { blocked: 'Block access', read: 'Read messages', media: 'Read and download', review: 'Read, download and request individually approved writes' }
    const label = JSON.stringify(p).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '')
    await confirm(explanations[grant] + ' for this chat?\n' + label)
    const access = policy(account)
    access.rules[p.key] = grant
    saveAccess(account, access)
    return { chat: p.key, level: grant }
  })
}

async function withDialog<T>(name: string, operation: 'read' | 'media' | 'review',
  fn: (dialog: Dialog, run: Run, dir: string, accountId: number) => Promise<T>) {
  return dialogs(false, async (items, run, dir, accountId) => {
    const target = resolveChat(items, name)
    const check = () => {
      const current = level(policy(accountId), target.key)
      if (current === 'blocked' || (operation === 'media' && current === 'read') ||
          (operation === 'review' && current !== 'review')) throw new AtlasError('Chat permission denied.')
      checkCache(dir, target.id, target.type)
    }
    if (operation === 'review') check()
    return fn(target, async args => { check(); return run(args) }, dir, accountId)
  })
}

export async function readChat(name: string, mine = false, count = 5, query = '', before?: number) {
  return withDialog(name, 'read', async (dialog, run, _, account) => {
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
  })
}

export async function chatAttachment(name: string, id: number) {
  return withDialog(name, 'media', async (dialog, run, dir, account) => {
    const address = 'id:' + dialog.id
    const batch = messages(await run(['context', address, String(id), '--radius', '2']), dialog, account)
    if (!batch.some(m => m.id === id && m.media)) throw new AtlasError('No attachment in this chat at that ID.')
    return downloadFile(run, address, id, dir)
  })
}

export async function changeChat(name: string, action: 'send' | 'edit' | 'delete', id: number | undefined, text: string | undefined,
  review: (chat: Dialog, data: unknown, execute: () => Promise<unknown>) => Promise<unknown>) {
  if ((action === 'send') !== (id === undefined) || (action === 'delete') !== (text === undefined) ||
      (text !== undefined && (!text.trim() || text.includes('\0')))) throw new AtlasError('Supply text for send/edit and a message ID for edit/delete.')
  return withDialog(name, 'review', async (chat, run, _, account) => {
    const address = 'id:' + chat.id
    const original = async () => {
      const batch = messages(await run(['context', address, String(id), '--radius', '2']), chat, account)
      const message = batch.find(m => m.id === id && m.mine)
      if (!message) throw new AtlasError('Only an outgoing message in this chat can be changed.')
      return message
    }
    const before = id ? await original() : undefined
    return review(chat, { before, text, deleteForEveryone: action === 'delete' }, async () => {
      if (before && JSON.stringify(await original()) !== JSON.stringify(before)) throw new AtlasError('The message changed. Request another preview.')
      if (action === 'delete') {
        return z.object({ count: z.literal(1) }).parse(await run(['delete', '--yes', '--', address, String(id)]))
      }
      const args = action === 'edit' ? ['edit', '--', address, String(id), text!] : ['send', '--peer', address, '--', text!]
      return z.object({ peer: z.literal(address), message_id: z.int().positive() }).parse(await run(args))
    })
  })
}
