---
layout: default
title: Give an AI assistant read-only access to one Telegram chat
description: Use Atlas with Claude, Codex or Cursor to read a single Telegram conversation for 30 minutes, check which chats are accessible and revoke access early.
---

Suppose you want to find the next book club meeting without giving your assistant permission to reply. With [Atlas connected to your personal Telegram account](https://github.com/AliNajafpour/Atlas#quick-start), you can give it **30 minutes of read access** to that group. A new personal profile starts in `selected` mode with no chats allowed.

## Try it with one group

Send these requests separately. Replace *Book Club* with the exact chat name or a unique `@username`.

> Show my current Atlas chat permissions and expiry times.

Check that the mode is `selected`. If you see `on-demand`, switch to `selected` first. On-demand mode allows writes in chats without a specific rule. Switching modes preserves individual rules, so block any other chats you want to exclude.

> Allow read-only access to Book Club for 30 minutes. Show me the chat ID and when access expires.

> When and where is our next meeting? Check the latest 50 messages in Book Club for changes. Give me the message IDs that confirm the plan.

The timer limits **how long** the assistant can read. It can still request older messages during that time. To end access early, ask “Block Atlas access to Book Club now,” then check the permissions again.

## What each permission allows

| Level | What the assistant can do in that chat |
| --- | --- |
| `blocked` | No chat reads, downloads or writes |
| `read` | Read and search messages, including captions |
| `media` | Also download attachments |
| `write` | Also send messages and edit or delete your own messages |

A timed grant replaces the chat's previous rule. Choose 1 to 10,080 whole minutes (seven days). At expiry, the chat becomes blocked. A grant without a duration stays in place until changed.

## Where the messages go

Atlas runs locally and returns the requested messages to your MCP client. The client may send them to its AI provider. Expiry stops future reads and leaves any results already in your conversation intact.

Atlas also exposes a tool for changing permissions. Review requests to use `request_chat_access` in your client, especially when working with unfamiliar message content. A [managed Telegram channel](channel-analytics.html) has separate permissions.
