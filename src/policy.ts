import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'
import { z } from 'zod'

export class AtlasError extends Error {}

export const usernameSchema = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{3,31}$/)
export const permissions = ['read', 'draft', 'download', 'analytics', 'publish', 'edit', 'schedule', 'comments', 'reply'] as const
export type Permission = typeof permissions[number]
export const settings = z.strictObject({
  username: usernameSchema.or(z.literal('')),
  mode: z.enum(['background', 'native']),
  permissions: z.array(z.enum(permissions)).refine(p => p.includes('read')),
  watch: z.boolean().default(false),
  media: z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9 _-]{0,63}$/).optional(),
}).refine(s => s.username || (s.mode === 'background' && !s.watch && s.permissions.length === 1))
export type Settings = z.infer<typeof settings>

export const profile = z.object({
  apiId: z.number().int().positive(),
  apiHash: z.string().regex(/^[a-f0-9]{32}$/i),
  proxyLink: z.string().min(1).nullable(),
  session: z.string().min(1),
  accountId: z.number().int().positive(),
  channelId: z.number().int().negative(),
  storageKey: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()
export type Profile = z.infer<typeof profile>

export function connectionName(link: string | null) {
  return link === null ? 'Direct' : 'MTProxy'
}

export function parseProxy(input: string) {
  const invalid = new AtlasError('Enter a valid MTProxy link with server, port and secret.')
  let url: URL
  try {
    url = new URL(input.trim())
  } catch {
    throw invalid
  }
  const telegramLink = url.protocol === 'tg:' && url.hostname === 'proxy' && ['', '/'].includes(url.pathname)
  const webLink = url.protocol === 'https:' && ['t.me', 'telegram.me'].includes(url.hostname) && url.pathname === '/proxy'
  if ((!telegramLink && !webLink) || url.username || url.password || url.port) throw invalid

  function field(key: string) {
    const values = url.searchParams.getAll(key)
    if (values.length !== 1 || !values[0]) throw invalid
    return values[0]
  }
  const host = field('server').replace(/^\[(.*)\]$/, '$1')
  const portText = field('port')
  if (!isIP(host) && (!/^[a-z0-9.-]+$/i.test(host) || !domainToASCII(host))) throw invalid
  if (!/^\d{1,5}$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) throw invalid

  const value = field('secret').replace(/ /g, '+')
  if (!/^[\da-zA-Z_+/-]+={0,2}$/.test(value)) throw invalid
  const isHex = /^[a-f0-9]+$/i.test(value) && value.length % 2 === 0
  const bytes = Buffer.from(value, isHex ? 'hex' : 'base64url')
  const padded = bytes.length === 17 && bytes[0] === 0xdd
  const tls = bytes.length > 17 && bytes[0] === 0xee &&
    /^[a-z0-9.-]{1,182}$/i.test(bytes.subarray(17).toString('utf8'))
  if (bytes.length !== 16 && !padded && !tls) throw invalid
  return { host, port: Number(portText), secret: bytes.toString('hex') }
}

export type ChannelIdentity = {
  id: number
  username: string | null
  channel: boolean
  canPost: boolean
}

export function checkChannel(actual: ChannelIdentity, expected: string, pinned?: number) {
  if (!actual.channel || actual.username?.toLowerCase() !== expected.toLowerCase() ||
      !Number.isSafeInteger(actual.id) || actual.id >= 0 || (pinned !== undefined && actual.id !== pinned)) {
    throw new AtlasError('Channel identity mismatch. Access stopped.')
  }
  if (!actual.canPost) throw new AtlasError('The connected account must manage this channel and have posting rights.')
}

export function scheduleTime(value?: string, now = Date.now()) {
  if (!value) return undefined
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new AtlasError('Use an ISO timestamp with an explicit time zone, e.g. 2027-02-20T18:30:00+03:30.')
  }
  const date = new Date(value)
  const [year, month, day] = value.slice(0, 10).split('-').map(Number) as [number, number, number]
  if (day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate() || value.slice(11, 13) === '24') {
    throw new AtlasError('Invalid calendar date or time.')
  }
  if (!Number.isFinite(date.valueOf()) || date.valueOf() - now < 60_000) {
    throw new AtlasError('Schedule at least one minute in the future.')
  }
  return date
}

export function safeError(err: unknown) {
  if (err instanceof AtlasError) return err.message
  const rpc = (err as { text?: unknown } | null)?.text
  if (typeof rpc === 'string' && /^[A-Z_]{3,60}\d{0,6}$/.test(rpc)) return 'Telegram rejected the request (' + rpc + ').'
  return 'Operation failed. Check your connection and Telegram session with npm run doctor.'
}
