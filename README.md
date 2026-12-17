# Atlas

Connect Telegram to a local MCP agent. Find your own messages in a group, download an attachment, or prepare a channel post for review. Telegram Desktop can stay closed. Connect directly or use MTProxy.

[Download Atlas](https://github.com/AliNajafpour/Atlas/releases/latest) · [Chat permissions](#chat-permissions) · [Channel setup](#managed-channel-setup) · [Client registration](#mcp-clients)

## Connect from your agent on Windows

On Windows x64, install Node.js 22.16+ with npm and extract the release ZIP to a folder you control. Open **Connect Atlas.cmd** and choose your MCP client. To install through an agent, have it run the following command from a fresh copy.

```sh
npm run onboard -- personal codex
```

You can substitute `cursor`, `claude-code` or `claude` for `codex`. Project registrations apply to the current folder. For another workspace, append its absolute path. Both setup paths build Atlas and install the checksum-pinned [gotd CLI v0.12.1](https://github.com/gotd/cli/releases/tag/v0.12.1), which supplies Telegram app credentials. Keep the folder in place. Already registered? Press Enter in the launcher to skip registration.

**Use a trusted agent and MCP host.** Telegram grants a user session for the whole account. Atlas enforces permissions in its MCP tools. Anyone who can run arbitrary commands under your OS account may be able to use the underlying session.

### Sign in

Restart the MCP client and say **“Connect Telegram with Atlas.”** Include the username of a public channel you administer to enable channel management. Otherwise the new profile starts with chat tools only.

| 1. Choose your connection | 2. Scan from Telegram |
| --- | --- |
| ![Atlas Windows prompt with a masked link and a No proxy checkbox](docs/images/01-proxy.png) | ![In Telegram, open Settings, Devices and Link Desktop Device to scan the QR from your agent](docs/images/02-qr.png) |
| **3. Complete two-step verification if prompted** | **4. Choose which chats to allow** |
| ![Enter your password only in the local Atlas prompt](docs/images/03-verification.png) | ![Example connection summary with zero chats allowed](docs/images/04-connected.png) |

The images use sample inputs and an inactive QR. Use the fresh QR from your own agent. Paste your MTProxy link or select **No proxy** in the Windows prompt. Enter a two-step password only in the local password field. Never share secrets or the QR in chat.

Review the session in Telegram Devices. New profiles start with no chat access. Restart the MCP once to load newly configured managed-channel tools.

### Connection settings

**No proxy** clears and disables the link field. Direct mode is saved only after Telegram verifies the account. An unchecked box requires a valid MTProxy link. A blank link, cancellation or connection failure never switches a proxied account to direct mode. Existing profiles keep their current proxy.

- To change a connection, run `npm run proxy -- personal` from the Atlas folder. The Windows background profile opens the same checkbox. Restart the MCP after verification to reload the route for channels and watchers.
- For terminal sign-in, run `npm run background -- personal ExampleFeed`. For chats only, use `npm run background -- personal` and leave the channel name empty. In terminal connection prompts, enter an MTProxy link or type `DIRECT` in uppercase.
- Ask **“Is Atlas connected to Telegram?”** or run `npm run doctor -- personal`. After setup, both `health` and `status` on `connect_telegram` verify the live account and any pinned channel. Look for `verified: true`, the check time and the route.
- If a session was revoked, ask **“Reconnect my original Telegram account.”** The `reconnect` action reuses the saved route and checks the account and channel before replacing the login. A failed account check leaves the old session and permissions in place. Atlas never starts a new login in response to a health check.
- For a network failure, check the route and retry. For a rate limit, wait the reported interval. For an identity error, check the original account and channel administration rights. If an interrupted first sign-in left a saved session, `start` can verify it and restore the initial read-only configuration.

The agent calls `connect_telegram` with `start`, then `status` until sign-in finishes. Use `cancel` to stop. An existing profile reuses its saved login. For inline QR display the client must render local Markdown images. If the QR expires, poll again. Atlas removes the local image on rotation, completion or cancellation. Clients may cache images. If login stops after scanning, check Telegram Devices for an unused session.

## Chat permissions

New profiles start in **selected** mode with no chat access. The managed channel has its own permissions and stays outside the chat tools.

| Ask your agent | What happens after approval |
| --- | --- |
| “Allow Book Club read access for 30 minutes.” | A timed grant starts when approved. The chat is blocked after 30 minutes, including in on-demand mode |
| “Enable on-demand access for 15 minutes.” | On-demand access automatically returns to selected mode after 15 minutes. Individual restrictions still apply |
| “Show my access rules and recent activity.” | The agent requests separate approval to share the current access report |
| “Allow read-only access to Book Club.” | `read` allows history and text search for that chat |
| “Allow downloads in Book Club.” | `media` adds individual attachment downloads |
| “Let me send reviewed messages in Book Club.” | `review` also allows requests to send, edit your own message or delete it for everyone. Each action needs a separate approval |
| “Block Book Club.” | `blocked` excludes that chat even in on-demand mode |
| “Enable on-demand chat access.” | The agent can read, search and download from all available dialogs unless restricted individually. Writes still require approval |
| “Switch back to selected chats.” | Only individually allowed chats remain accessible |

Set `minutes` on `request_chat_access` for a grant of 1 to 10,080 minutes (seven days). Omit it to save a rule until changed. A timed rule replaces the previous setting at the same scope. Expiry uses the local clock and survives restarts. You can block a known typed key while offline. The owner must approve every change.

Permissions persist per profile. The server receives tool calls and cannot independently verify which ones came from a human. Choose selected mode to enforce a short allowlist. On-demand mode relies on your agent to act only on explicit requests. Permission changes require an owner decision through `request_chat_access`.

### Access report and activity

Run `npm run access -- personal` to see the effective rules and expiry times, or `npm run activity -- personal` to see the 20 most recent records. The `review_chat_access` tool asks for owner approval before returning rules and up to 30 events to the MCP client.

Atlas encrypts the activity log in the local profile database. It keeps operation names, timestamps, outcomes, and available chat keys and grant expiry times for 30 days. It excludes message text, search terms, raw errors, credentials and QR codes. Records cover validated MCP operations on a connected profile except login polling, plus terminal chat searches, reads and permission changes. A completed record means the tool returned successfully. It may have returned an existing receipt. The log is local and best effort, so use Telegram to verify uncertain deliveries.

### Faster chat lookup

Try **“What were my last five messages in Book Club?”** The agent can use `find_chats` to find a name and `read_chat` with `mine` to filter by sender. Specify a unique @username or exact typed key if names collide. The Windows CLI labels both supergroups and channels as `channel`. Atlas checks up to 1,000 current and 1,000 archived dialogs per fresh lookup. It caches only allowed names, usernames, chat keys and the numeric routing data Telegram needs in the encrypted profile database for up to five minutes. It excludes phone mappings, previews and message history. Each request verifies the account and checks current permissions. Writes, downloads and approval requests use fresh lookups.

In v0.4.0, `find_chats` returns an object instead of an array. Read the `chats` field and pass `nextOffset` as `offset` to continue in pages of 20. If `limited` is true, a folder reached the upstream limit and results may be incomplete. Use `refresh: true` with `find_chats` or `read_chat` after renames, new chats or a stale lookup.

The local CLI receives dialog previews while resolving names. Atlas discards those previews. Chat history stays out of the managed channel archive and watcher. Search covers a bounded page per call, continuing with `nextBefore`. Downloads and content returned to the MCP host can persist locally or in chat history.

## Managed channel setup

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

Each client entry runs a separate instance with a fixed profile. Repeat with a new name for another channel or account. Use a separate login for each. The agent cannot switch profiles or change managed-channel permissions. A changed numeric channel ID or missing administrator access blocks live operations. Restart Atlas after local configuration changes.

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

Reconfigure with the full permission list. Omit `watch` to turn off live watching. The same connection settings apply to each profile independently.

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

An enabled watcher starts on first use of the managed channel and invalidates recent data on a matching channel event. New posts trigger a debounced archive refresh. If disconnected, normal reads still work and another request can start it again. The CLI still opens separate connections for commands. Large archives use a single encrypted snapshot and are limited by available memory.

## Approval and delivery

Use `prepare_post` for a local preview. Publishing, sending, editing, deleting, queue changes and replies require an explicit owner decision. An MCP host with form elicitation can display the exact payload. Other hosts receive `approval_required` and a local review command. The owner runs that command in a trusted interactive terminal, checks the destination, text, file hashes and schedule, then types APPROVE. Repeat the identical tool call within five minutes. Never delegate approval to the agent.

Use a unique request ID for each action and reuse it on retry. For scheduling use an ISO timestamp with offset, for example `2030-06-01T17:30:00+03:30`, at least one minute ahead. Telegram queue IDs differ from published IDs. A scheduled album can have multiple queue items.

A local transaction reserves the request before delivery. Receipts last 30 days. The same profile and mode reject repeated normalized publication text with matching media or a repeated source URL for 48 hours. This covers submissions through Atlas, including uncertain attempts. It does not detect every manual Telegram post. If delivery is uncertain, check the channel and queue before any new attempt. Short Telegram flood waits on safe CLI reads get one retry. A failed write is never blindly replayed.

## Data and removal

The profile directory is under `%APPDATA%/AtlasTelegram` on Windows or `~/.local/share/AtlasTelegram` elsewhere. Encrypted local archives and drafts persist until removed. The recent cache refreshes after five minutes. The gotd adapter stages a temporary session in `%LOCALAPPDATA%/AtlasTelegram/run-*`. It removes the watcher's staged session after authentication and removes working directories on normal exit. Forced termination can leave files behind. Local process arguments may include message text. Protect OS access.

To disconnect, stop Atlas, revoke the associated session in Telegram Devices and remove just its MCP entry. Back up any drafts you need before removing the profile and media folders. Restrict access to your own authorized channels and follow the [Telegram API terms](https://core.telegram.org/api/terms) and [content licensing terms](https://telegram.org/tos/content-licensing). Atlas is independent of Telegram.

## Verification

`npm test` runs offline checks with mocked Telegram writes. `node scripts/smoke.mjs work` checks the MCP tool list and live account for chat profiles. For a managed channel it also refreshes the archive using read-only Telegram calls. Run `npm run release` to stage a source distribution from an explicit file list. Never package live profiles or personal materials.

MIT license.
