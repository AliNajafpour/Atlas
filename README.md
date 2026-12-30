# Atlas · Telegram MCP server for Windows

Atlas connects **Claude Desktop, Claude Code, Codex and Cursor** to your personal Telegram account through a local MCP server. Sign in by QR, choose one chat and give your assistant 30 minutes to find a message. You can also allow file downloads or replies, analyze channels you follow and publish to a channel you manage.

[Download Atlas](https://github.com/AliNajafpour/Atlas/releases/latest) · [Quick start](#quick-start) · [Setup guides](https://alinajafpour.github.io/Atlas/) · [Chat permissions](https://alinajafpour.github.io/Atlas/telegram-permissions.html) · [Public example](#public-example)

> **“What did I promise to bring to the trip?”**
>
> Search my own messages in Weekend Crew from the past two weeks. Check the later replies for changes. Give me a packing list with the date and message ID behind each item.

## Quick start

Use **Windows x64** and **[Node.js 22.16+](https://nodejs.org/en/download)**. The prebuilt ZIP includes [gotd CLI](https://github.com/gotd/cli). You can connect without a bot, channel, admin rights or your own Telegram API ID and hash.

1. Extract [Atlas-Windows-x64.zip](https://github.com/AliNajafpour/Atlas/releases/latest) into a short path you plan to keep, such as `C:\Atlas`. Open **Connect Atlas.cmd**, choose your client and enter your project folder if prompted. For a client supporting Node.js MCP bundles, you can install the release’s `.mcpb` file instead.
2. Restart the MCP client and say **“Connect Telegram with Atlas.”** Leave the channel field empty for personal use.
3. Choose **No proxy** for a direct connection or paste your MTProxy link into the local connection window. Scan the QR in **Telegram → Settings → Devices → Link Desktop Device**. Enter a two-step password only in the local password field.
4. Start with **“Allow read access to Book Club for 30 minutes.”** Then try **“What were my last five messages in Book Club?”**

| 1. Pick a connection | 2. Scan the QR from Telegram |
| --- | --- |
| ![Atlas connection window with an MTProxy field and No proxy checkbox](docs/images/01-proxy.png) | ![Telegram device linking instructions and a sample QR](docs/images/02-qr.png) |
| **3. Enter a password if required** | **4. Choose your first chat** |
| ![Local Telegram two-step verification field](docs/images/03-verification.png) | ![Connected profile with zero chats allowed](docs/images/04-connected.png) |

These screenshots use sample data. Use the fresh QR in your own agent. Keep login codes, QR images, passwords and proxy links private. Your MCP client may send retrieved messages to its AI provider. Review requests to change chat access.

### Install from a terminal

From the extracted prebuilt ZIP, register a project using its full path.

```powershell
node dist/cli.js register personal codex "C:\Projects\My project"
```

Replace `codex` with `cursor` or `claude-code` as needed. For Claude Desktop use `node dist/cli.js register personal claude`. From a source checkout, use `npm run onboard -- personal codex` with an optional absolute project path to install dependencies, build and register. Restart your client after registration.

<details>
<summary>Client files and manual registration</summary>

Use `npm run register -- personal codex` to register an existing build. Project clients use `.codex/config.toml`, `.cursor/mcp.json` or `.mcp.json`. Claude Desktop uses its user settings. Atlas backs up existing files and rejects duplicate registrations. Keep the backups private.

To register manually, use the absolute Node executable with arguments `["/absolute/path/to/dist/cli.js", "serve", "personal"]`. Allow 180 seconds for bulk history calls. Each entry uses one fixed profile. The default is `personal`.

</details>

## Development

`npm test` runs offline tests with simulated Telegram writes. `node scripts/smoke.mjs work` checks a live profile and refreshes the local archive for a managed channel. `npm run release` builds a source package from an explicit file list. On Windows x64, `npm run release -- --bundle` also builds and checks the prebuilt ZIP and MCP bundle and writes their registry metadata to the staging folder.

## Public example

Fetching and parsing [50 public posts](docs/examples/durov-public.csv) from [Pavel Durov’s channel](https://t.me/s/durov?before=585) took **10.38 seconds**. Atlas found that [one post](https://t.me/durov/564) received **78% of the paid Stars**.

![Views, visible reactions and paid Stars across 50 posts from Pavel Durov](docs/images/durov-public.png)

[MIT license](LICENSE) · [Telegram API terms](https://core.telegram.org/api/terms) · [Content licensing terms](https://telegram.org/tos/content-licensing)

Atlas is independent of Telegram.
