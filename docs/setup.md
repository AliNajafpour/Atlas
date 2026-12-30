---
layout: default
title: Connect Telegram to Claude, Codex or Cursor on Windows
description: Install Atlas on Windows x64, link your personal Telegram account by QR and check your first chat. Includes project setup for Claude Code, Cursor and Codex.
---

Use **Windows x64**, [Node.js 22.16 or newer](https://nodejs.org/en/download) and a phone already signed in to Telegram. Atlas runs a local MCP server. You can use a personal account without creating a bot or registering a Telegram API ID and hash.

## Install Atlas

1. Get the Windows ZIP from [Atlas releases](https://github.com/AliNajafpour/Atlas/releases/latest). Extract it to a short path you plan to keep, such as `C:\Atlas`. Moving it later will break the path your client saves.
2. Open **Connect Atlas.cmd**. Enter the client name below. For a project client, paste the full path of the folder you open in that client.
3. Restart your client, open the same project and review the Atlas MCP server before enabling it.

| Client | Enter | Where Atlas registers |
| --- | --- | --- |
| Claude Desktop | `claude` | User settings |
| Claude Code | `claude-code` | Project `.mcp.json` |
| Codex | `codex` | Project `.codex/config.toml` |
| Cursor | `cursor` | Project `.cursor/mcp.json` |

For a client that supports local Node.js MCP bundles, you can install the Windows `.mcpb` release instead of running the launcher. Use just one installation method.

## Link your personal account

Ask your assistant **“Connect Telegram with Atlas.”** Leave the channel field empty. To connect directly, choose **No proxy**. If you use MTProxy, enter its link in the local window.

![Sample Atlas window showing the No proxy option and local MTProxy input](images/01-proxy.png)

On your phone, open **Telegram → Settings → Devices → Link Desktop Device**. Scan the fresh QR shown by your client. Enter a two-step password only in the local password window. Keep the QR, passwords, proxy details and login codes out of chat.

## Check the connection

A new profile has no allowed chats. Pick a group you belong to and replace *Book Club* with its exact name in both prompts.

> Give Atlas read-only access to Book Club for 30 minutes.

> What were my last five messages in Book Club? Include their dates.

Your client may send retrieved messages to its AI provider. [Check or revoke chat permissions](telegram-permissions.html) whenever you need to.

## If Atlas doesn't appear

Check that the registered project is open and that your client trusts the server. If you moved Atlas, correct the existing entry's path to `dist/cli.js` before restarting. Atlas refuses duplicate registrations. You can also use the [manual configuration instructions](https://github.com/AliNajafpour/Atlas#install-from-a-terminal).
