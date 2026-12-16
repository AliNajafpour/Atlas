# Atlas

Atlas connects an MCP client to a Telegram channel you administer. It runs locally over stdio and uses the Telegram API through MTProxy. A profile binds one Telegram account to one channel. Use separate profiles for different accounts or channels.

**Preview release · Start with read access.** Telegram grants a full account session. Atlas restricts what its MCP tools can access. Never give an untrusted agent access to the computer, shell, session directory or approval terminal.

## Connect on Windows x64

Install Node.js 22.16+ with npm. Extract the release into a folder you control and open **Connect Atlas.cmd**. It installs locked dependencies, builds Atlas and downloads the checksum-pinned [gotd CLI v0.12.1](https://github.com/gotd/cli/releases/tag/v0.12.1). The prebuilt CLI supplies its own app credentials. Telegram Desktop can stay closed.

1. Enter the public username of a channel you administer and a trusted MTProxy link. Both prompts hide input.
2. Scan the terminal QR from Telegram → Settings → Devices → Link Desktop Device. Enter your two-step password locally if asked. Review the new session in Devices. It may be shown as a desktop client.
3. Select a client for registration or press Enter to skip. Restart the client. Request the latest three posts.
4. To enable writing or change privileges, run the configuration command below. Setup starts with read access only.

Keep the extracted folder in place. The registered command points to its compiled entry point. Never paste a QR, password, proxy secret or session into a chat.

## Profiles and permissions

Run commands from the installation directory. Replace `ExampleFeed` with your channel. A profile name uses up to 40 lowercase letters, digits, underscores or hyphens and starts with a letter or digit. The default profile is `personal`.

```sh
npm ci
npm run build
npm run install:tg
npm run background -- work ExampleFeed
npm run configure -- work ExampleFeed "read,draft,download,analytics,publish,edit,schedule" watch
npm run doctor -- work
npm run register -- work codex
```

Each client entry runs a separate instance with a fixed profile. Repeat with a new name for another channel or account. Use a separate login for each. The MCP cannot change profiles, credentials or permissions. A changed numeric channel ID or missing administrator access blocks live operations. Restart Atlas after local configuration changes.

| Permission | What it allows |
| --- | --- |
| `read` | Required. Channel info, posts, live search, archive sync and search, briefing, writing context and local previews |
| `draft` | Save, retrieve and remove encrypted drafts |
| `download` | Save channel attachments under generated names |
| `analytics` | Engagement fields and rolling performance comparisons |
| `publish` | Publish immediately after approval |
| `edit` | Edit eligible published text and captions after approval |
| `schedule` | Inspect the queue, schedule posts and manage individual scheduled items |
| `comments` | Read a post's linked discussion in native mode |
| `reply` | Reply as the channel to a verified comment, requires comments and approval |

Reconfigure with the full permission list. Omit `watch` to turn off live watching. Use `npm run proxy -- work` to replace the proxy after verification. Atlas has no direct connection fallback.

### Native mode

On Windows, macOS or Linux run `npm ci`, `npm run build`, then `npm run setup -- work ExampleFeed`. Enter your own [Telegram app credentials](https://core.telegram.org/api/obtaining_api_id) locally and sign in by QR. Use the same configure, register and doctor commands as above. Native mode requires a separate login and keeps one mtcute client open per server. It uses its own database. Do not alternate modes for the same delivery.

On macOS and Linux, supply a strong random `ATLAS_PASSPHRASE` of at least 16 characters via a secret manager to setup, the MCP host and subsequent CLI commands. Keep the same value. Atlas uses scrypt and AES-GCM. Windows uses DPAPI under the signed-in OS user. Do not commit secrets to client configuration.

### MCP clients

`npm run register -- work codex` writes the current project's `.codex/config.toml`. Other targets are `cursor` for `.cursor/mcp.json`, `claude-code` for `.mcp.json` and `claude` for Claude Desktop user settings. Append an absolute project directory for a different project. Existing files are backed up alongside the original. Duplicate names are refused. Keep backups private. Registration is optional.

For manual setup use the absolute Node executable with arguments `["/absolute/path/to/dist/cli.js", "serve", "work"]`. Allow 180 seconds for bulk history calls.

## Everyday use

- Ask for a channel brief with a topic to get recent posts, examples, related messages, metrics and queue when authorized.
- Run `sync_archive` until `complete` is true. Each call processes a bounded batch and stores its cursor. Later calls refresh recent history. Set `full` only on the first call to reconcile older edits and deletions. Paginate with `before` using the last message ID. Use `search_archive` for older matches. The owner can search offline with `npm run archive -- work "topic"`. The optional final argument is a before ID.
- Put a curated `writing-style.md` and upload files under `media/work/`. Writing context loads the guide, recalculates style statistics and selects examples from the archive. Use `originalsOnly` to exclude forwards and unknown origins. The guide stays editable. Atlas never trains a model.
- Ask for a performance comparison and specify 1–90 days. The report compares two adjacent periods. Counts reflect the messages covered and the last time each was measured. Null means unavailable. Native mode groups albums. The optional `reactionIds` selects up to five archived messages to sample in gotd mode.
- Use `get_comments` to review a post's discussion, identify questions and ask your agent for suggested replies. The agent handles interpretation. The separate reply action checks the thread again.
- Use relative filenames for JPEG, PNG, MP4 and PDF. The combined limit is 50 MiB and a photo may be up to 10 MiB. Send PDFs separately. Downloads go to the profile media folder. Unknown types use .bin. Treat all downloaded content as untrusted.

| Capability | gotd on Windows x64 | Native mtcute |
| --- | --- | --- |
| Connection | QR through gotd, optional persistent event watcher, short-lived command processes | Persistent API client with personal app credentials |
| History and metrics | Paged history, sampled reactions, no views or forward labels | Views, reactions, forwards, comments and album IDs when available |
| Single picture | Document, shown as such in preview | Photo |
| Scheduling | Plain text at an absolute time. HTML or one file uses a delay applied after connection and upload | Text, photos, videos and albums at an absolute time |
| Albums | Immediate plain caption, one receipt | Multiple receipts, formatted captions |
| Queue | List and cancel | List, cancel and reschedule |
| Linked discussions | Unavailable | Opt-in reading and replies |

The watcher starts on first use and invalidates recent data on a matching channel event. New posts trigger a debounced archive refresh. If disconnected, normal reads still work and another request can start it again. The CLI still opens separate connections for commands. Large archives use a single encrypted snapshot and are limited by available memory.

## Approval and delivery

Use `prepare_post` for a local preview. Publishing, editing, queue changes and replies require an explicit owner decision. An MCP host with form elicitation can display the exact payload. Other hosts receive `approval_required` and a local review command. The owner runs that command in a trusted interactive terminal, checks the channel, text, file hashes and schedule, then types APPROVE. Repeat the identical tool call within five minutes. Never delegate approval to the agent.

Use a unique request ID for each action and reuse it on retry. For scheduling use an ISO timestamp with offset, for example `2030-06-01T17:30:00+03:30`, at least one minute ahead. Telegram queue IDs differ from published IDs. A scheduled album can have multiple queue items.

A local transaction reserves the request before delivery. Receipts last 30 days. The same profile and mode reject repeated normalized publication text with matching media or a repeated source URL for 48 hours. This covers submissions through Atlas, including uncertain attempts. It does not detect every manual Telegram post. If delivery is uncertain, check the channel and queue before any new attempt. Short Telegram flood waits on safe CLI reads get one retry. A failed write is never blindly replayed.

## Data and removal

The profile directory is under `%APPDATA%/AtlasTelegram` on Windows or `~/.local/share/AtlasTelegram` elsewhere. Encrypted local archives and drafts persist until removed. The recent cache refreshes after five minutes. The gotd adapter stages a temporary session in `%LOCALAPPDATA%/AtlasTelegram/run-*`. It removes the watcher's staged session after authentication and removes working directories on normal exit. Forced termination can leave files behind. Local process arguments may include message text. Protect OS access.

To disconnect, stop Atlas, revoke the associated session in Telegram Devices and remove just its MCP entry. Back up any drafts you need before removing the profile and media folders. Restrict access to your own authorized channels and follow the [Telegram API terms](https://core.telegram.org/api/terms) and [content licensing terms](https://telegram.org/tos/content-licensing). Atlas is independent of Telegram.

## Verification

`npm test` runs offline checks with mocked Telegram writes. `node scripts/smoke.mjs work` checks the configured profile through a real MCP client, updates the local archive and performs read-only Telegram calls. Run `npm run release` to stage a source distribution from an explicit file list. Never package live profiles or personal materials.

MIT license.
