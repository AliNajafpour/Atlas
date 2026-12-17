# Atlas · Telegram for your AI assistant

Find a promise you made in a group, catch up on a week of messages, pull out a PDF, or send a reply without opening Telegram Desktop. Atlas connects an MCP client such as Codex, Claude or Cursor to **your Telegram account**. You can start with one personal chat. You don't need a channel, a bot, or admin rights.

[Download Atlas](https://github.com/AliNajafpour/Atlas/releases/latest) · [Quick start](#quick-start) · [Development](#development) · [Public example](#public-example)

> **“What did I promise to bring to the trip?”**
>
> Search my own messages in Weekend Crew from the past two weeks. Check the later replies for changes. Give me a packing list with the date and message ID behind each item.

## Quick start

Use **Windows x64** and **Node.js 22.16+** with npm for personal chats and groups. The Windows setup uses [gotd CLI](https://github.com/gotd/cli), so you can sign in without your own Telegram API ID or hash.

1. Extract the [release ZIP](https://github.com/AliNajafpour/Atlas/releases/latest) into a folder you plan to keep. Open **Connect Atlas.cmd** and choose your client. If it's already registered, press Enter.
2. Restart the MCP client and say **“Connect Telegram with Atlas.”** Leave the channel field empty for personal use.
3. Choose **No proxy** for a direct connection or paste your MTProxy link into the local connection window. Scan the QR in **Telegram → Settings → Devices → Link Desktop Device**. Enter a two-step password only in the local password field.
4. Start with **“Allow read access to Book Club for 30 minutes.”** Then try **“What were my last five messages in Book Club?”**

| 1. Pick a connection | 2. Scan the QR from Telegram |
| --- | --- |
| ![Atlas connection window with an MTProxy field and No proxy checkbox](docs/images/01-proxy.png) | ![Telegram device linking instructions and a sample QR](docs/images/02-qr.png) |
| **3. Enter a password if required** | **4. Choose your first chat** |
| ![Local Telegram two-step verification field](docs/images/03-verification.png) | ![Connected profile with zero chats allowed](docs/images/04-connected.png) |

These screenshots use sample data. Use the fresh QR in your own agent. Keep login codes, QR images, passwords and proxy links private.

### Install from a terminal

From the extracted folder, run the following command in place of the launcher.

```sh
npm run onboard -- personal codex
```

Replace `codex` with `cursor`, `claude-code` or `claude` as needed. Both paths build Atlas, install the checksum-pinned gotd executable and register the client. For another project, append its absolute path. Restart your client after registration.

<details>
<summary>Client files and manual registration</summary>

Use `npm run register -- personal codex` to register an existing build. Project clients use `.codex/config.toml`, `.cursor/mcp.json` or `.mcp.json`. Claude Desktop uses its user settings. Atlas backs up existing files and rejects duplicate registrations. Keep the backups private.

To register manually, use the absolute Node executable with arguments `["/absolute/path/to/dist/cli.js", "serve", "personal"]`. Allow 180 seconds for bulk history calls. Each entry uses one fixed profile. The default is `personal`.

</details>

## Development

`npm test` runs offline tests with simulated Telegram writes. `node scripts/smoke.mjs work` checks a live profile and refreshes the local archive for a managed channel. `npm run release` builds a source package from an explicit file list.

## Public example

Fetching and parsing [50 public posts](docs/examples/durov-public.csv) from [Pavel Durov’s channel](https://t.me/s/durov?before=585) took **10.38 seconds**. Atlas found that [one post](https://t.me/durov/564) received **78% of the paid Stars**.

![Views, visible reactions and paid Stars across 50 posts from Pavel Durov](docs/images/durov-public.png)

[MIT license](LICENSE) · [Telegram API terms](https://core.telegram.org/api/terms) · [Content licensing terms](https://telegram.org/tos/content-licensing)

Atlas is independent of Telegram.
