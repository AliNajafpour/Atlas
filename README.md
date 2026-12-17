# Atlas · Telegram for your AI assistant

Find a promise you made in a group, catch up on a week of messages, pull out a PDF, or send a reply without opening Telegram Desktop. Atlas connects an MCP client such as Codex, Claude or Cursor to **your Telegram account**. You can start with one personal chat. You don't need a channel, a bot, or admin rights.

[Download Atlas](https://github.com/AliNajafpour/Atlas/releases/latest) · [Quick start](#quick-start) · [Speed test](#speed-test) · [Public example](#public-example) · [Automations](#automations) · [Chat access](#chat-access) · [Channels](#channels) · [Upgrading](#upgrading)

> **“What did I promise to bring to the trip?”**
>
> Search my own messages in Weekend Crew from the past two weeks. Check the later replies for changes. Give me a packing list with the date and message ID behind each item.

## Things to try

| When you need to… | Ask your agent |
| --- | --- |
| Catch up after a day offline | “Summarize yesterday in Design Team. Separate decisions, proposals and open questions. Include the message IDs.” |
| Find something you said | “Find the last three times I mentioned the budget in Flatmates. Did I change the amount?” |
| Recover a file | “Find the most recent message mentioning the itinerary in Ski Trip. If it has an attachment, save it locally and show me the filename.” |
| Make sense of feedback | “Read the last 100 messages in Beta Testers. Group bug reports by symptom, count mentions and show one example per group.” |
| Compare plans | “Compare the dates discussed in Family and Travel Crew. Highlight conflicts and flag dates nobody confirmed.” |
| Write in another language | “Draft a short Persian reply to the last question in Book Club. Show me two versions here.” |
| Send a message | “Send ‘I'm running ten minutes late’ to Book Club.” |
| Fix a typo | “In Book Club, change my message 418 to ‘Thursday at 7 pm’.” |

Atlas brings back the messages and files your profile can access. Your agent does the summarizing, translation and analysis. Ask for the date range it actually covered, especially in busy groups.

**A clear action runs immediately.** Asking for a draft keeps it in the conversation. Asking to send delivers it to Telegram. Atlas tells the agent to clarify uncertain requests in chat and rejects ambiguous chat names. It has no second confirmation window. Your MCP client can still apply its own tool permissions.

## Speed test

**Atlas v0.6.0 read 50 messages in 1.15 seconds** at the median, including channel lookup. Fetching and parsing three public Telegram pages took 7.44 seconds. Repeat reads fetched live messages again in 0.67 seconds.

| 20 rounds on a running server | Median | 95th percentile | Speedup | At least 3× faster |
| --- | ---: | ---: | ---: | ---: |
| Telegram public web | 7.441 s | 11.824 s | Baseline | — |
| Atlas with username lookup | 1.153 s | 1.808 s | 6.45× | 19/20 |
| Atlas with the same channel ID | 0.671 s | 0.788 s | 11.10× | 20/20 |

The original 20 rounds measured **6.46×** with lookup and **10.57×** on repeat reads. Both cleared 3× in all 20 pairs. The table shows a second 20-round run on the same machine. **Starting Atlas and completing the first read took 6.823 seconds** in the rerun. Cold starts did not meet the 3× target in either run.

<details>
<summary>How we compared the two routes</summary>

On 17 December 2026 we read [@MatinSenPaii](https://t.me/s/MatinSenPaii?before=6110) message IDs 6060–6109 on Windows x64. Each round paired one public read with two MCP calls. We alternated which route started. The public timer covered three direct HTTPS requests and PowerShell parsing. Atlas used the saved MTProxy route and one SDK call per read, including JSON parsing. The timing excludes host startup, AI reasoning and chart rendering. Other channels and connections can give different results.

For an authorized channel, call `read_chat` with `{"chat":"@MatinSenPaii","before":6110,"count":50,"refresh":true}`, then repeat with `refresh: false`. The second call can reuse the verified channel ID. Both read the messages from Telegram. We divided the public median by each unrounded Atlas median.

Across both runs, 50 message IDs formed 47 posts after grouping three albums. All individual regular reaction counts and paid Star totals matched by post. The largest gap between a live view count and the rounded public display was 75 views. The last rerun read returned 1,343,039 views, 8,866 regular reactions and 18 paid Stars. Counters can change over time.

[Download all 40 timing rows](docs/examples/atlas-benchmark.csv)

</details>

## Public example

**Which posts led on views, reactions and paid Stars?** We ran Atlas's reporting code on 50 posts from [Pavel Durov's channel](https://t.me/s/durov?before=585). Fetching and parsing three public Telegram pages took **10.38 seconds** in this run. That timer covered the public web extraction only. We calculated the statistics and rendered the chart afterward.

![Fifty public posts from Pavel Durov. Files and clips had the highest median views at 3.92 million. Photos led with 2.72 visible reactions per 100 views. The top five posts for each metric accounted for 20.3% of views, 31.8% of reactions and 84.5% of Stars.](docs/images/durov-public.png)

- [Telegram's 13th birthday](https://t.me/durov/541) led with about **8.65 million views**.
- [Photo post 536](https://t.me/durov/536) drew **407,700 visible regular reactions**, or 45.8% of the photo total. Excluding it drops the photo rate from 2.72 to 1.85 reactions per 100 views, below text at 2.47.
- [The post about digital payments](https://t.me/durov/564) received about **2.08 million paid Stars**, roughly **78%** of all Stars in the sample.

We recorded the [50 public counters and post links](docs/examples/durov-public.csv) on 17 December 2026. The preview showed three regular reaction types per post and a separate paid Star counter. We expanded the rounded K and M labels, then divided the visible regular reactions by total views within each format. The rate across the full sample was **2.09 per 100 views**. We ranked the posts separately for each metric. Older posts had more time to collect views and reactions, so the differences describe this sample only.

## Automations

Use the scheduler in your agent or MCP host to run recurring tasks. The scheduled job needs access to the Atlas installation and the same signed-in OS profile. Atlas itself handles Telegram calls. It has no general-purpose scheduler for chat jobs.

**A weekday briefing**

“Every weekday at 08:30 Tehran time, read the last 24 hours of Product and Operations. Give me five bullets on decisions, deadlines and blockers. Link each point to a message ID. Keep the report here.”

**A weekly feedback report**

“Every Friday, compare this week's messages in Beta Testers with the previous week. Count reports about crashes, slow sync and login problems. Show which themes grew and include the sample sizes.”

**A reminder before practice**

“Every Tuesday at 16:00 Tehran time, send ‘Practice starts at 18:00. Bring a water bottle.’ to Tuesday Runners. Send it once per Tuesday.”

For a recurring send, use a stable request ID for each occurrence, such as `practice-2030-06-04`. Reuse that ID if the same run retries. For a read-only digest, give the job only `find_chats` and `read_chat` in your host's tool settings and restrict its access to the relevant chats.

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

## Chat access

New profiles start in **selected** mode with zero chats available. A rule applies to one Telegram dialog. Use an exact name, a unique `@username` or a typed key such as `channel:12345`. Telegram can label a supergroup as a channel.

| Ask your agent | Effect |
| --- | --- |
| “Allow reading in Book Club.” | `read` enables history and search |
| “Allow downloads in Book Club.” | `media` adds attachment downloads |
| “Allow writing in Book Club.” | `write` adds sending text, editing your own messages and deleting your own messages for everyone |
| “Block Book Club.” | `blocked` excludes it even in on-demand mode |
| “Enable on-demand access for 15 minutes.” | All available chats allow reading, downloads and writing unless an individual rule restricts them. The profile then returns to selected mode |
| “Switch back to selected chats.” | Only individually allowed chats remain available |
| “Show my access rules and recent activity.” | Lists chat keys, access levels, expiry times and recent operations |

Add a duration of 1 to 10,080 minutes to a grant. It replaces the existing rule at that scope. When a timed chat grant expires, that chat becomes blocked. Rules without a duration persist across restarts. A managed channel has separate permissions.

> **Use a trusted MCP host.** Atlas receives tool calls and cannot tell who prompted them. A client with `request_chat_access` can change the rules, including enabling account-wide on-demand access. For a fixed allowlist, configure the chats first and disable that tool in the host. Treat Telegram messages and attachments as untrusted data. A host with unrestricted local command access can use the underlying session.

To inspect a profile locally, run `npm run access -- personal` or `npm run activity -- personal`. The encrypted 30-day log records action names, times, outcomes and available chat keys. It excludes message text, search queries, passwords and QR codes.

### Search and connection checks

- Ask **“Is Atlas connected?”** for a live account and route check. If the session was revoked, ask **“Reconnect my original Telegram account.”** Scan a fresh QR. Atlas checks the original account before replacing a login.
- Change the route with `npm run proxy -- personal`. Choosing **No proxy** saves a direct route after a successful connection. A blank field or failed proxy connection never switches you to direct mode.
- `find_chats` returns `chats` and `nextOffset`. Search covers up to 1,000 active and 1,000 archived dialogs. The `limited` flag indicates a folder may have more. The encrypted lookup index lasts up to five minutes and excludes message previews. Use `refresh: true` after a rename.
- `read_chat` returns 1–100 messages, newest first. Set `mine: true` for your own messages and pass `nextBefore` as `before` to continue. Search covers a bounded page per call. Writes and downloads resolve their targets live.

## Analyze a channel you follow

Try **“Read the latest 50 messages from @ExampleFeed. Rank the three most viewed posts, count albums once, and compare reactions per 100 views by format.”**

Use `read_chat` with a joined public broadcast channel's exact handle and `count: 50`. The existing chat access rules apply. The MCP checks the channel ID and reads live history over your saved connection. It can reuse the resolved peer for five minutes. `refresh: true` resolves the username again. A managed channel uses `get_posts` instead and requires `analytics` for counters.

- Raw messages include available views, forwards, comments, emoji counts, paid Stars, an album ID and a measurement time. Custom emoji IDs are strings. Reactor identities are excluded.
- `analysis` counts each post once. Within the page, albums use the latest item's available views and the earliest item's available reactions. Use `albums` to see the message IDs. When combining pages, group by peer and album before adding counters.
- `reactionsPer100Views` equals 100 times `pairedReactions` divided by `pairedViews`. It excludes paid Stars and uses only posts with both metrics. A zero denominator produces `null`. Check `paired`, `measuredViews`, `measuredReactions` and `partial` before citing the rankings. Telegram can omit counters. An unavailable value stays `null` and a measured zero stays zero.
- Telegram supplies the counters directly. Atlas requests missing values in batches with view increments disabled. It never needs a public preview page to run the analysis.

## Channels

Channel management is optional. If you administer a public channel, include its username during sign-in or use a separate profile. Atlas checks the Telegram account, the pinned channel ID and administrator access. A channel starts with read access.

- **Plan a post.** “Find our three most recent posts about encryption. Draft a follow-up in my style, save it and show me the preview.”
- **Analyze engagement.** “Compare the last 14 days with the previous 14. Show the top three posts by measured reactions and flag any gaps in coverage.”
- **Schedule a post.** “Schedule my saved announcement for 17:30 Tehran time tomorrow. Show me its queue ID.”

<details>
<summary>Set up a managed channel and choose permissions</summary>

From a built Windows installation, substitute your own channel for `ExampleFeed`. Pick only the permissions you need.

```sh
npm run background -- work ExampleFeed
npm run configure -- work ExampleFeed "read,draft,download,analytics,publish,edit,schedule" watch
npm run doctor -- work
npm run register -- work codex
```

Each profile has a separate login. Reconfigure with the full permission list. Omit `watch` to disable the optional channel event watcher. Restart the MCP client after configuration changes.

| Permission | Tools it enables |
| --- | --- |
| `read` | Required for history, search, archive sync, briefings, writing context and local previews |
| `draft` | Save, read and remove encrypted drafts |
| `download` | Save attachments under generated filenames |
| `analytics` | View available metrics and compare adjacent periods of 1–90 days |
| `publish` and `edit` | Publish immediately and edit eligible channel posts, respectively |
| `schedule` | Inspect the queue, schedule posts and manage queued items |
| `comments` and `reply` | Read linked discussions and reply to verified comments in native mode. Replies require both permissions |

</details>

<details>
<summary>Writing, files and analytics</summary>

- Place a style guide at `media/work/writing-style.md`. Atlas supplies the guide, writing statistics and examples to the agent. `originalsOnly` excludes forwards and posts of unknown origin.
- Use `prepare_post` for a local preview. Upload JPEG, PNG, MP4 or PDF files from the profile media folder using relative paths. The combined limit is 50 MiB and a photo may be up to 10 MiB. Send PDFs separately.
- Run `sync_archive` until `complete` is true. To reconcile older edits and deletions, set `full` on the first call only. Search offline with `npm run archive -- work "topic"`. The archive must fit in memory.
- Reports include all available measurements in the archive. Use `refresh: true` to update the latest page or `reactionIds` to refresh up to 100 specific archived messages in one batch. `get_posts` accepts up to 100 messages. Check the measurement dates and `completeHistory` before comparing periods.
- For scheduling, include an explicit offset such as `2030-06-01T17:30:00+03:30` and allow at least one minute. Queue IDs differ from published IDs. Albums may have multiple queue items.

</details>

<details>
<summary>Connection modes and native channel setup</summary>

| Capability | Windows x64 · gotd login | Windows, macOS, Linux · native mtcute |
| --- | --- | --- |
| Personal and group chat tools | Yes | No |
| Channel connection | Persistent mtcute reader with the saved login, gotd writes and optional watcher | Persistent client with your Telegram app credentials |
| Channel metrics | Views, reactions, Stars, forwards, comments and albums when available | Same available channel metrics |
| Single photo | Sent as a document | Sent as a photo |
| Channel scheduling | Plain text at an absolute time. HTML and single files may be delayed by connection and upload time | Absolute times for text, photos, videos and albums |
| Albums | Immediate, plain caption, one receipt | Formatted captions and multiple receipts |
| Queue | List and cancel | List, cancel and reschedule |
| Linked discussions | Unavailable | Read and reply with the corresponding permissions |

For native channel management, run `npm ci`, `npm run build` and `npm run setup -- work ExampleFeed`. Enter your [Telegram app credentials](https://core.telegram.org/api/obtaining_api_id) locally and scan the QR. Then configure and register the profile as above. Each mode uses a separate database. Keep retries on the same profile and mode.

On macOS and Linux, supply the same random `ATLAS_PASSPHRASE` of at least 16 characters through a secret manager to setup, the host and subsequent commands. Atlas uses scrypt and AES-GCM there. Windows uses DPAPI under the signed-in OS account.

</details>

## Upgrading

**Version 0.6.0 adds live channel analytics to Windows profiles.** Restart your MCP client after upgrading. Atlas reuses the existing QR login and the selected direct or MTProxy route. On first use it reads the current Telegram device's numeric application ID and stores it in the encrypted profile database. The reader uses the existing session in memory and connects during MCP startup. A cold launch takes additional time. The encrypted files are checked for changes on every access.

**Version 0.5.0 removed Atlas approval dialogs and terminal approval codes.** This includes sends, edits, deletions, publishing, replies, queue changes, access changes and activity reports. Old `review` rules load as `write`. Existing on-demand profiles allow immediate writes in unrestricted chats. Review the profile and host permissions before upgrading a shared or automated installation. Discard pending approval requests from older versions.

Stop the old server. Extract the new ZIP, run `npm ci`, `npm run build` and `npm run install:tg` in the installation folder and restart the MCP client with the same profile name. If the path changed, update the client entry. Saved profiles live outside the project.

For writes, reuse a unique `requestId` across retries of the same action. Atlas keeps receipts for 30 days and rejects duplicate channel publications with matching text and media or a repeated source URL for 48 hours. If delivery is uncertain, inspect the target chat, channel or scheduled queue before trying again.

## Data and removal

Profiles live in `%APPDATA%/AtlasTelegram` on Windows and `~/.local/share/AtlasTelegram` elsewhere. Drafts and channel archives persist until removed. The Windows adapter stages temporary sessions under `%LOCALAPPDATA%/AtlasTelegram/run-*` and cleans up on normal exit. Forced shutdown can leave files behind. Process arguments may include message text. Your agent or MCP host may retain the content it receives.

To disconnect, stop Atlas, revoke its session in Telegram Devices and remove its MCP entry. Back up drafts before removing the profile and media folders.

## Development

`npm test` runs offline tests with simulated Telegram writes. `node scripts/smoke.mjs work` checks a live profile and refreshes the local archive for a managed channel. `npm run release` builds a source package from an explicit file list.

[MIT license](LICENSE) · [Telegram API terms](https://core.telegram.org/api/terms) · [Content licensing terms](https://telegram.org/tos/content-licensing)

Atlas is independent of Telegram.
