import { randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import QRCode from 'qrcode'
import { AtlasError, parseProxy } from './policy.js'
import { makeClient, verify } from './telegram.js'
import { loadProfile, saveProfile } from './vault.js'

export async function secret(prompt: string) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new AtlasError('Run setup in an interactive Windows terminal.')
  const silent = new Writable({ write(_chunk, _encoding, done) { done() } })
  const input = createInterface({ input: process.stdin, output: silent, terminal: true, historySize: 0 })
  input.on('SIGINT', () => process.exit(130))
  process.stdout.write(prompt + ' (hidden, press Enter): ')
  try {
    return await input.question('')
  } finally {
    input.close()
    process.stdout.write('\n')
  }
}

export async function askProxy() {
  const link = (await secret('Paste an MTProxy link or type DIRECT for no proxy')).trim()
  if (link === 'DIRECT') return null
  parseProxy(link)
  return link
}

export async function setup(username: string, proxyOnly: boolean) {
  const previous = loadProfile()
  if (proxyOnly && !previous) throw new AtlasError('Run setup first.')
  console.log('Atlas  |  @' + username + '')
  console.log('Telegram signs in your account. Atlas tools are limited to this channel.')
  console.log('Credentials and session stay encrypted for your Windows account.')
  if (!previous) console.log('Open https://my.telegram.org/apps for your own API ID and hash.')
  const apiId = previous?.apiId ?? Number(await secret('Telegram API ID'))
  const apiHash = previous?.apiHash ?? (await secret('Telegram API hash')).trim()
  if (!Number.isSafeInteger(apiId) || apiId <= 0 || !/^[a-f0-9]{32}$/i.test(apiHash)) {
    throw new AtlasError('Check your Telegram API ID and 32-character API hash.')
  }
  const proxyLink = await askProxy()
  const client = makeClient({ apiId, apiHash, proxyLink }, !proxyOnly)
  let signedIn = false
  let saved = false
  try {
    if (proxyOnly) await client.importSession(previous!.session)
    console.log(proxyLink === null ? 'Connecting directly...' : 'Connecting through MTProxy...')
    await client.connect()
    if (!proxyOnly) {
      await client.signInQr({
        abortSignal: AbortSignal.timeout(300_000),
        onUrlUpdated(url) {
          void QRCode.toString(url, { type: 'terminal', small: true, margin: 2 }).then(code => {
            process.stdout.write('\x1b[2J\x1b[H')
            console.log('Telegram > Settings > Devices > Link Desktop Device\n')
            console.log(code)
            console.log('Scan locally. This QR code refreshes automatically.')
          })
        },
        onQrScanned() { process.stdout.write('\x1b[2J\x1b[HVerifying account...\n') },
        password: () => secret('Telegram two-step verification password'),
        invalidPasswordCallback() { console.log('Incorrect password. Try again.') },
      })
      signedIn = true
    }
    const accountId = (await client.getMe()).id
    if (previous && accountId !== previous.accountId) throw new AtlasError('Use the original Telegram account.')
    const { info } = await verify(client, username, previous?.channelId)
    saveProfile({
      accountId, channelId: info.id, apiId, apiHash, proxyLink,
      session: await client.exportSession(),
      storageKey: previous?.storageKey ?? randomBytes(32).toString('hex'),
    })
    saved = true
    console.log('Verified @' + username + ' (' + info.id + ') and posting permissions.')
    console.log('Run npm run doctor to check the connection. Restart the MCP server after changing credentials.')
  } finally {
    if (signedIn && !saved) await client.logOut().catch(() => console.log('Check Telegram > Devices for an unused Atlas session.'))
    await client.destroy()
  }
}
