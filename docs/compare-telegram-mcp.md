---
layout: default
title: "Which Telegram MCP server fits your personal account?"
description: "Compare Atlas, chigwell/telegram-mcp and mcp-telegram for local setup, Telegram sign-in, read-only access and control over individual chats."
---

If you want to find a promise you made in an existing group, all three servers below can use your Telegram account. For a separate identity that answers commands in a group, consider a bot. [Telegram’s bot FAQ](https://core.telegram.org/bots/faq#what-messages-will-my-bot-get) explains which messages a bot receives.

## Give an assistant 30 minutes in one chat

[Atlas’s Windows setup](https://github.com/AliNajafpour/Atlas/blob/v0.7.0/README.md#quick-start) uses Windows x64, Node.js 22.16+ and a QR code. You can skip creating your own Telegram API ID and hash.

A fresh personal profile starts with no chats allowed. Ask “Allow read access to Book Club for 30 minutes.” That grant excludes sending messages and downloading attachments. [Atlas checks when access expires](https://github.com/AliNajafpour/Atlas/blob/v0.7.0/src/chats.ts#L16-L47). Your assistant may still have earlier results. See [how to review or change permissions](telegram-permissions.html).

## Keep a set of chats or forum topics available

[chigwell/telegram-mcp](https://github.com/chigwell/telegram-mcp/blob/d6b2d10a10d34df61a70544ff2c23624936241f1/README.md#quick-start) uses Python 3.11+, uv and Telethon. Supply a Telegram API ID and hash, then sign in by QR or phone.

The default exposes all tools. For a recurring digest, combine `TELEGRAM_EXPOSED_TOOLS=read-only` with a list of allowed chat IDs or topics. Its [configuration guide](https://github.com/chigwell/telegram-mcp/blob/d6b2d10a10d34df61a70544ff2c23624936241f1/README.md#configuration) also covers Telegram folders and a mode that allows saving drafts.

## Search across chats or export history

[mcp-telegram/mcp-telegram](https://github.com/mcp-telegram/mcp-telegram/blob/a46cf51d32492244829f01cddfa9c2af2ea6a4b6/README.md#installation-options) offers binaries for macOS, Linux and Windows x64. Its local Node.js 22+ setup uses `npx`, your Telegram API ID and hash, and QR login.

The [tools](https://github.com/mcp-telegram/mcp-telegram/blob/a46cf51d32492244829f01cddfa9c2af2ea6a4b6/README.md#tools) include global search, chat export, sending and deleting messages. The local quick start doesn’t document a per-chat allowlist. Check that your client can enforce the scope you need before connecting.

*Reviewed by the Atlas project on 30 December 2026. This comparison is based on the linked documentation for local setups. It excludes hosted services and performance testing.*
