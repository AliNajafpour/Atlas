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

## Download several attachments

With `media` access to Book Club, try this request using message IDs from that group.

> Download the original attachments from messages 41, 43 and 47 in Book Club in one batch. Give me the full local path for each file and flag any failures.

Use `download_chat_media_batch` with `{"chat":"Book Club","ids":[41,43,47],"quality":"original"}`. For a managed channel use `download_media_batch` and omit `chat`. A batch accepts 1–100 IDs and returns one result per distinct ID. Each saved file has an absolute `path` and a profile-relative `file`. The message `date` uses Tehran time. For a quick look, choose `thumbnail` or `preview` when Telegram provides an image. Use `original` to read fine print.

For large files, add `"background":true` and keep the MCP client open. Pass the returned `jobId` to `download_status`, `cancel_download` or `resume_download`. After a restart, resume with the same profile and media folder within seven days. Atlas checks access and media identity again and verifies saved partial data before continuing.

The MCP process accepts these environment variables. Restart it after changes.

| Variable | Default | Effect |
| --- | ---: | --- |
| `ATLAS_DOWNLOAD_CONCURRENCY` | 6 | Maximum simultaneous downloads per process, from 1 to 12. Try a smaller number on an unstable connection. |
| `ATLAS_DOWNLOAD_MAX_MIB` | 4096 | Maximum size of a new download in MiB, subject to free space. |
| `ATLAS_DOWNLOAD_CACHE_MIB` | 4096 | Total size of files eligible for reuse per account and folder. Set to 0 to disable reuse. |
| `ATLAS_DOWNLOAD_CACHE_HOURS` | 168 | How long a completed download remains eligible for reuse. |

Downloads are ordinary local files. Use a private folder on a disk that supports hard links, such as NTFS. Expiring a permission or removing a cache entry leaves saved files on disk. Delete them when you no longer need them.

## Where the messages go

Atlas runs locally and returns the requested messages to your MCP client. The client may send them to its AI provider. Expiry stops future reads and leaves any results already in your conversation intact.

Atlas also exposes a tool for changing permissions. Review requests to use `request_chat_access` in your client, especially when working with unfamiliar message content. A [managed Telegram channel](channel-analytics.html) has separate permissions.
