# Architecture

See also: [Checkpoint inbox proposal](docs/checkpoint-inbox.md) (design only; current delivery remains queue-only).

## Processes

```
Discord ──gateway/REST──▶ bridge (one per bot) ──MCP (write) / WS (read)──▶ t3
                              │   ▲                                         ▲
                              ▼   │                                         │
                         buffer DB (SQLite, WAL) ◀── watchdog ──WS operate──┘
                              ▲
                              │ confined connection
                      discord-tool (stdio MCP, spawned by the agent's provider)
```

- **Bridge** (`bin/bridge.ts`, core in `lib/bot.ts`): one process per bot, serving one or more Discord channels with one t3
  thread per channel (conversation `<bot>.<channel id>`, one bot core each). It is the only writer for its bot token.
  One step runs at a time (`lib/steploop.ts`); a step goes through every channel, and a failing channel does not stop the others. Gateway messages, t3 changes
  and queued notices wake the loop early. A wake that arrives while a step runs is remembered, so the loop steps again
  right away instead of waiting for its timer.
- **Watchdog** (`bin/watchdog.ts`, `lib/watchdog.ts` + `lib/watchdog-run.ts`): holds t3's `orchestration:operate` grant
  for queue recovery (a bridge holds an operate session only when explicitly configured with `BRIDGE_OPERATE_TOKEN` and
  `BRIDGE_APPROVAL_USER_ID` for `/approve` and `/deny`; see [SECURITY.md](SECURITY.md)). It has no Discord or MCP
  credentials. It reads the bots' thread ids from the buffer and writes notices and its action log there; the bridge
  posts the notices.
- **Discord tool** (`bin/discord-tool.ts`, `lib/tools.ts`, `lib/tooldb.ts`, `lib/mcpserver.ts`): a stdio MCP server
  for the agent. It has no Discord or t3 token and opens no network connection except to an optional configured
  embedding endpoint when hybrid `memory_search` is enabled (see [SECURITY.md](SECURITY.md) and [MEMORY.md](MEMORY.md)).
  It inserts outbox entries, and the bridge posts them.

All processes share one buffer DB (`lib/buffer.ts`). The DB uses WAL mode with `synchronous=FULL`. The schema is
created in one IMMEDIATE transaction, and its version is kept in `PRAGMA user_version` (`BUFFER_SCHEMA_VERSION = 2`).
Additive nullable columns (`people`, `channel_meta`, `edited_at`, `forward_quote`) are added in place on schema 2
without bumping the version; breaking schema changes require a fresh DB.

## Input: accept, batch, send

1. **Accept.** A message is accepted only if it is in one of the bot's channels (each its own conversation), mentions the bot, and comes from an
   allowlisted person or an allowed bot. The bridge commits it to `inbound`, and only then acknowledges it with a
   reaction. Lost acknowledgements are redone. Everything else is dropped before the buffer. A person's bare mention
   (no text) counts as "go on": the batch carries an explicit bridge note instead of invented text. A bot's bare
   mention is still dropped. In the text the agent reads, its own mention (user or managed role) appears as its
   name (`@Gem`), so a message that names several bots is visibly addressed to each of them (#75).
   A Discord reply starts with what it answers, from the local channel log only (#86): `[replying to <author>: <line>]`,
   cut and with mentions as names like a header line. Only a message of this channel by an author this bot listens to
   (its allowlisted people, its crew bots, itself) is quoted; the log is shared by every bot on the buffer, so anything
   else, like a message the log does not have, gets `[replying to a message not in the local log]` and is never
   fetched or quoted. A forward is not a reply. The line is added when the batch is built, and only when the answered
   message is out of view: not in the same batch, not in its unread header, and not one of this bot's own posts since
   its previous batch. Bot-to-bot replies, which nearly always answer something in view, stay as they were.
   `MESSAGE_UPDATE`, `MESSAGE_DELETE` and `MESSAGE_DELETE_BULK` sync edits and deletions into `channel_message` for
   configured channels, DMs and active threads (#100): log-only (never starts a turn, even if an edit adds a mention),
   embed/link-preview-only updates without a valid `edited_timestamp` or `content` are ignored, edits persist the last
   applied `edited_at` timestamp (added in place on older buffers) and reject older/out-of-order updates while updating
   only existing rows matching `(id, channel_id, author_id)` for authors this bot listens to (never regressing a newer
   confirmed `discord_edit`), and deletions remove matching rows and record a bounded deletion tombstone (pruned after
   7 days / 5,000 entries) so delayed creates or backfill cannot restore deleted text or accept new inbound turns for a
   deleted message (checked before intake and again after any attachment download; previously accepted rows stay as
   designed), without disturbing `human_message` cap boundaries (also hiding deleted own posts from `#87`
   crossed-message context). Known limit: text already delivered into a t3 session stays in that session.
   A Discord forward (`message_reference.type === 1` with `message_snapshots`, #101) carries text and sanitized
   attachment filenames only (forwarded attachments are never downloaded), explicitly marked as quoted material from an
   unknown original author (not an instruction). Mentions inside forwarded snapshots (text and attachment filenames) are
   defanged and never trigger bot mentions, `/new`, addressed-header priority, or bot-to-bot exchange cap counts; in DMs
   a forward delivers the quoted text instead of an empty bare mention. The forwarded log quote is persisted separately
   in `channel_message.forward_quote` (added in place on older buffers) so partial caption edits omitting snapshot
   fields preserve it only for genuine forwards and never retain spoofed `[forwarded by …]` text on edited plain messages.
2. **Catch-up gate.** A durable watermark records how far the channel history has been read through REST. On every
   READY/RESUMED, backfill reads from the watermark. New input goes to t3 only after a catch-up has completed inside
   the current gateway session. On first start, the watermark is the process start time minus 60 s, stored before
   the gateway connects.
3. **Batch.** When nothing is open and the thread is idle, everything buffered is coalesced into one batch. The batch
   gets a stable `clientRequestId`, `bridge-<key>-<prefix>-<id>`. The prefix is random and created once per DB, so a
   recreated DB can't reuse a request id that t3 already stored. The batch starts with an "unread header": what was
   said in the channel since the bot's last batch. Lines are cut at 300 characters with a visible `… [+N chars cut]`
   marker; messages that mention the bot go in whole, up to 2000 characters. The header holds at most 20 lines and
   4000 characters; under either limit, lines that don't mention the bot are dropped first (oldest first), and the
   rest keep their order. The read is bounded in SQL: only the newest 20 messages that mention the bot and the newest
   20 that don't are loaded, plus a count for "N left out", however long the unread log is. The channel log is shared by every bot
   on the buffer, so the header shows and counts only messages by people and crew bots this bot listens to itself (#90).
   When the bot has already posted in the same channel or thread after the oldest queued Discord message in the batch
   (crossed messages), up to 5 of those own newer posts are appended in a separate informational block inside the
   remaining `headerMaxChars` budget (incoming unread messages keep priority, and own posts are trimmed oldest-first).
   Un-echoed confirmed outbox posts (and applied `discord_edit` updates) are merged into that read directly from `outbox`
   without writing them early into `channel_message`, so crossed-message wakes see them immediately while `channelWindow`
   and `headerSince` advance only on gateway-delivered messages (#87). After Pass 1 selection and reserving the own-posts
   block, any remaining `headerMaxChars` budget is spent expanding cut unaddressed lines from newest to oldest (up to
   2000 characters each, without splitting UTF-16 surrogate pairs), so the set of messages shown never changes and the
   4000-character limit still holds; whenever any line stays cut or messages were left out, a short cue notes that full
   text is available via `discord_read` (#95).
4. **Send.** The batch is sent as `t3_thread_send` with mode `queue`. Steering is never used. The t3 adapter
   (`lib/t3.ts`) reaches MCP only through `lib/allowlist.ts`.
5. **Reconcile** (`lib/reconcile.ts`, pure). This step compares the batch with the MCP thread read, the WS projection
   and the queue list, and picks the next action: `send`, `adopt`, `wait`, `resume-needed`, `escalate`,
   `await-resolution` or `done`. Absence is believed only from the projection. A batch is delivered only if its exact
   payload is the complete user message of its own completed run.
6. **Settle.** A resolved or cancelled batch keeps blocking newer input until t3 is verified to hold nothing for it:
   every run carrying it is terminal, and it has no queue entry.

The **order guard** applies throughout: newer input never overtakes a batch that is held or unsettled.

## `/new`: a fresh session

A message that is exactly `/new` from an allowlisted person (this bot's mention optional, none needed, so every bot of
the channel sees it) starts a reset of that bot's session in that channel. State is kv `reset` = { message id, stage }:

1. **drain**: messages before the `/new` go to the old thread as usual; later ones stay buffered, and the unread
   header of these batches stops at the `/new` too.
2. **wrapup**: the `/new` itself is sent as one batch asking for today's daily note in
   `memory/channels/<slug>/YYYY-MM-DD.md` (`wrapupText`, #122; Discord threads share their parent channel's folder and
   DMs use `memory/channels/dm/`).
3. **archive**: once nothing is open, the thread is idle, replies are posted and the catch-up gate is open, the bridge
   archives the old thread (`t3_thread_organize`, archive only). Then, in one transaction, it records the old thread
   in kv `archived`, stores the replacement title, marks the session fresh and clears the thread binding.
   `ensureThread()` launches the new thread by that title, so a crash around the launch is adopted, not repeated.
   A crash between the t3 call and the transaction repeats the archive call, which t3 refuses ("already archived"). After
   any archive error the bridge reads the thread (`thread.archived`): archived counts as done; if it is not, or the
   read fails, the error stands, the binding stays and the next step retries.
4. **confirm**: once the fresh thread is bound, one confirmation (outbox `new:<message id>`, a reply to the `/new`)
   names the archived thread's title, and `resetSeen` keeps a replay of the same `/new` from starting another reset.

The first batch of the fresh thread starts with a line (`freshSessionText`, #122) telling the agent to read the latest
1–2 notes in `memory/channels/<slug>/` when the message depends on earlier work. A second `/new`
while one is pending is ignored. Nothing is force-cut: a turn that never ends keeps the reset waiting. Archived threads
stay readable by id in t3, but are excluded from its native search; there is no `/resume` or unarchive yet.

**Export after `/new`** (#50): with `BRIDGE_NOTES_DIR` (the bot's notes root, the same as the tool's `DISCORD_TOOL_NOTES`)
every thread of the conversation's `archived` ledger is exported into `sessions/` once no reset is pending: read from t3
in the messages view (both pagination levels; the allowlist admits the ledger's threads for that view only) and written by
the transcript importer, which finds an existing file by its session id. A marker in kv (`exported:<thread>`) is set after
the write, so a crash in between repeats an unchanged write: one file per thread. It runs beside the step loop and never
holds up the fresh session; a failure, including a thread that yields no messages, is retried with backoff and shows in
`/status`. The memory index picks the file up.

## Conversation history (t3 0.1.11, checked 2026-11-21)

`t3_thread_search` searches non-archived threads by title/branch/PR/project and message text, not only titles.
Its schema describes the search as non-exhaustive, skips subagent threads, and has no archive-inclusion option.
Queries default to the caller's project inside a thread; pass `projectId` when a different project is intended.
A live content-only marker returned an assistant-message hit. Two known archived conversations returned no hits
for their content markers or exact unique title suffixes, although both remained readable by id.
`t3_thread_list` also omitted those archived conversations and exposes no archive-inclusion option.

`t3_thread_read` can retrieve an archived thread without resuming it. Use `view: "messages"` for conversation text;
`activity` also includes tool/activity items. Explicitly start with `afterPosition: -1`, then page using
`nextPosition` while `hasMore`. Complete truncated items using `itemId`, `textOffset: nextTextOffset` and
`textTruncated`; do not silently export just the first fragment. The schema caps `limit` at 100 items,
`runLimit` at 50 and `maxCharsPerItem` at 20,000 characters. A sampled default read returned 10 messages,
500-character text fragments and about 11 KB of JSON, not a complete transcript. One-item reads with 100-character
fragments were about 2 KB; size depends on metadata as well as text. Both page and text continuation were checked live.
Reading a child's final result can mark it delivered; archive export should target the bridge's own conversation
threads, not unrelated subagents.

**Consequence:** native search is not an archive-search replacement. The importer needs a t3 source that writes
archived conversations under `sessions/` in the agent's notes root for hybrid indexing. Discover `/new` archives
from the bridge's per-conversation `archived` ledger (thread id, title, reset message id), or an explicit operator
manifest for older archives; neither native search nor list is a complete archive inventory. Export using the read
API with both pagination levels, stable thread/item ids, and idempotent reruns. Do not launch old conversations or
write directly into t3's database. The importer accepts an explicit operator manifest via `--t3-manifest`; see MEMORY.md for the command and scope.

## Direct messages

With `BRIDGE_DM_USERS` (ids that must also be in `BRIDGE_ALLOWED_AUTHORS`), the bridge asks Discord at startup for its DM
channel with each of those users (`POST /users/@me/channels`, the same channel every time) and serves it as one more
conversation, `<bot>.<dm channel id>`: its own thread, header, outbox and Discord tool config. In it every message of
that user is addressed to the bot (no mention needed); the REST write guard admits the DM channel only once it is
opened. A DM nobody's conversation owns (someone else writing to the bot) is dropped at the channel check and logged as
`bridge.dm_ignored`, without its text. A DM that cannot be opened is logged and left out; the guild channels go on.
No bot-to-bot cap applies (no crew bot is in a DM). Text `/new` works there; the slash commands stay guild-only. The
gateway asks for the `DIRECT_MESSAGES` intent, which is not privileged. All DM lookups together get 10 seconds at
startup; a request still running at the deadline is aborted and its user left out until the next start.

By design, a DM is one more conversation of the same agent, not a separate agent. Its Discord tool, notes and memory
are shared with the agent's other conversations, so a guild turn can read the DM channel by naming its id, and what
the agent learns in a DM can reach its notes. The DM's text never enters a guild thread by itself (separate thread and
header). DMs are private from other people, not from the agent; keeping them out of public channels is a persona
rule. Do not enable DMs for an agent that serves untrusted channels.

## Slash commands (`lib/commands.ts`)

Each bot application registers five global, guild-only commands without options: `/new` (the reset above), `/status`
(this bot in this channel: bridge version, uptime and queued outbox count (#99), thread title and state, open batch, waiting messages, pending `/new`, last `/stop`,
bot-to-bot count and cap), `/stop` (interrupt this bot's running turn in this channel), `/approve` (approve a pending action once), and `/deny` (deny a pending action). Discord shows one entry per
bot, so choosing the entry chooses the bot. The text `@Bot /new` keeps working.

- **Registration** runs in the background after startup. The application id is read from Discord's
  application data (`GET /oauth2/applications/@me`), never assumed to be the bot user's. The set's hash is kept in kv
  per application (key `<bot>:commandsHash:<application id>`, the id is also in the hash): while it is unchanged no
  command request is made. Otherwise the application's global commands are read and brought to
  exactly this set: missing ones created, different ones edited, every other one (foreign commands, other types, stale
  names) deleted. The hash is stored only after a complete success; a failure only logs and is retried at the next start.
- **Handling** (`INTERACTION_CREATE`, bridge-level, then the bot of the interaction's channel): the callback is the first
  thing done, within Discord's 3 seconds. Another channel, a user outside `BRIDGE_ALLOWED_AUTHORS` or an unknown command
  gets one ephemeral refusal and nothing else happens. Otherwise the reply is deferred (ephemeral) and then edited with
  the result. An expired interaction (10062) is swallowed; an error edits the placeholder into a short failure line.
- **`/new` by interaction** is the same state machine with the interaction id as the command id and source
  `interaction`: an interaction id is not a message, so no reaction or reply reference points at it. The confirmation
  still goes through the outbox, as a plain message. The command also records a reset boundary (`human_message`) like a person's message, so the cap
  resets on both sides: the receiving count and the Discord tool's budget agree.
- **`/stop` by interaction** interrupts only the bound thread's recorded running turn (`t3_thread_interrupt` with
  that exact `runId`, never `stop: true`, so queued input is not held and a successor turn is never interrupted if the
  target already finished). When the thread is idle or not started yet, it replies ephemerally as a
  no-op without calling t3 interrupt. While a turn is running, the stop request is persisted in kv (`stop`), the
  allowlist admits `t3_thread_interrupt` only on the bound thread with that stop's recorded `runId` and fixed
  `clientRequestId` until the interrupt call returns, the interrupted batch is cancelled and settled cleanly instead of
  escalating, one fixed confirmation goes out through the outbox, `/status` shows the last stop, and any buffered
  messages go out on the next turn.
- An expired interaction (10062) and one delivered twice (Discord answers the second defer with 40060) are logged and
  dropped: the reset is durable (kv and the buffer) and its channel confirmation goes through the outbox, so neither an
  expired token nor a restart loses or repeats it. Interaction tokens are never stored or logged, errors included
  (they are redacted before logging).
- The REST client has only this application's command routes and the callback routes; nothing here posts in a channel.
- **Rollback.** Reverting the code leaves the registered commands visible with nothing to answer them. Remove them first
  (or after) with the new release's `bin/clear-commands.ts`, for each bot: `BRIDGE_BOT=<key> BRIDGE_DISCORD_TOKEN=<token
  file> BRIDGE_DB=<buffer path> node bin/clear-commands.ts`. It deletes every global command of that application and
  stores the empty set's hash, so the next start of this code registers `/new`, `/status`, `/stop`, `/approve` and
  `/deny` again.

## Discord threads (`lib/threads.ts`)

Any public, private or announcement thread whose `parent_id` is one of the bot's configured guild channels can become
its own conversation (`<bot>.<thread id>`) with its own t3 session, unread header, input queue and per-thread exchange
cap, so long work in a thread does not block or clutter the parent channel. Threads outside the bot's configured
channels are ignored.

- **Lazy start:** no session is created until an allowlisted person or allowed crew bot mentions the bot inside the
  thread. The first batch tells the agent the thread name and parent channel and includes the starter message (from the
  channel log or `GET /channels/<parent>/messages/<threadId>`, only if its author is allowed).
- **Tools and commands:** the thread conversation registers its own `tool_config` row with `channel_id = <thread id>`,
  so `discord_send`, `discord_read`, `discord_edit`, `discord_react` and `discord_channels` work with the thread
  directly (`discord_thread` is refused inside a thread). `/new`, `/status`, `/stop`, `/approve` and `/deny` work
  inside the thread for that thread's conversation, and `/status` in the parent channel lists public active threads by
  name and private threads by count only.
- **Cap and lifecycle:** at most 10 live thread conversations per bot (`MAX_ACTIVE_THREADS`, counting both active and
  closing threads until archive and export finish); an 11th receives one fixed notice and starts no session. After a
  restart, saved active threads stay disabled until `READY`/`RESUMED` revalidates thread type, configured parent and
  bot access (a `403`, `404` or removed parent closes the thread). When Discord archives or deletes the thread, the
  bridge immediately revokes REST writes (including any legacy `discord_thread` fallback) and `tool_config` (rejecting
  new tool requests and settling any queued parent-outbox writes to the closed thread so later parent posts proceed),
  stops accepting new input, waits for any running t3 turn to settle, checks for bound standing scheduled jobs (enabled
  and paused, failing closed on error; if any remain, holds archiving and surfaces a redacted warning in parent
  `/status` plus one redacted notice in the parent channel until a person moves or deletes them), archives the t3 session, purges leftover buffered input and
  pending/posting outbox rows so reopening cannot replay stale work, exports to `sessions/` (same as `/new`), and frees
  the slot. The existing per-conversation MCP allowlist needs no wider grant.

## Output: one outbox per bot

Every message a bot posts goes into the `outbox` table, and one worker posts the entries strictly head first. This
covers batch replies, relayed completions, stuck alerts and their follow-ups, thread alerts, watchdog notices, and
the tool's sends, edits, reactions and threads.

- Before the POST, the entry is set to `posting` and the channel boundary is stored (the newest message at that
  moment). After the POST, the message id and the domain record are stored in one transaction.
- After a crash, a `posting` head is looked up in the channel before anything else goes out. The lookup matches this
  bot, the same content, a position after the boundary, the same reply target, and a message not already recorded for
  another entry. Nothing behind an unsettled head is posted.
- Posts carry a nonce with `enforce_nonce`. REST runs with `retries: 0`, so there is no hidden repeat of a timed-out
  POST. Replies longer than 1900 characters are split into parts of at most 1900 characters at paragraph, line, or
  space boundaries, closing and reopening fenced code blocks across part boundaries (#85).
- The default for mentions is none. Allowed bots can be pinged by name (`allowed_mentions.users`), and replied users
  are never pinged.
- A final text of exactly `NO_REPLY` posts nothing when the run already answered through a Discord posting tool (`discord_send`, `discord_edit`, `discord_react`, `discord_thread`, verified per run from t3's activity items and the bridge outbox across any of this bot's allowed channels) or for bot-to-bot mentions, relays, `/new` wrap-ups and unmentioned batches. When a person directly mentioned the bot (user or managed role) and the run posted nothing at all before finishing with `NO_REPLY`, `BRIDGE_SILENT_FEEDBACK` makes deliberate silence visible (#82): `note` (default) replies to the triggering message with `(chose not to reply)` without pings (`allowed_mentions` empty, `replied_user: false`), `reaction` adds a second reaction (`🔇`), and `off` posts nothing; both modes go through the outbox with a fixed per-batch key so they fire at most once across restarts and do not affect the exchange cap. A final that ends with a standalone `NO_REPLY` line after real text posts the text without that control line, removed before splitting into Discord messages. Inline references to `NO_REPLY` remain unchanged. Before these checks, Markdown images of local paths (`![x](/path)`, `![x](<...>)`, `file:`) are removed from the final, since Discord cannot show them; so `NO_REPLY` plus such an image counts as `NO_REPLY` (#79). Images with an `https://` link, anything inside code (fenced or inline, any backtick run) and escaped `\![...]` stay; a final without a local image is not changed at all, and with one only the image goes (with its line, if nothing else was on it).
- Invariant: the bot token has exactly one writer, this bridge. `lib/lock.ts` enforces this with an exclusive fcntl
  lock (a SQLite lock DB in the state directory, `locking_mode=EXCLUSIVE`, an open `BEGIN EXCLUSIVE`). The lock is
  taken before any secret is read. A second bridge exits with status 4, and a lost lock makes the bridge exit 4
  within 5 s.

## Bot-to-bot and the exchange cap

- A bot takes its identity from `BRIDGE_CREW_FILE` and accepts mentions from the other members, including
  talk-only members without a t3 instance. The crew file is validated once at startup.
- An episode runs from one message of an allowlisted person or talk-only crew member to the next. Talk-only status comes from the absence of both instanceId and model in the crew file; it is retained in the tool configuration. Talk-only messages reset the cap even without a mention, and bare mentions from them resume a bot. Their channel log entries remain bot-authored; accepted inputs use the same cap-reset classification as human inputs. Within an episode, at most
  `BRIDGE_EXCHANGE_CAP` messages between bridge-run bots are accepted. Talk-only messages do not consume this budget. After that, one exchange cap notice is posted
  right away: a capped message wakes the step loop. A mention from the user, even a bare one, resumes the bots, and
  the capped handoff reaches the resumed bot through its unread header.
- Cap decisions are final: they are stored in `bot_capped` and give the same answer on redelivery or replay.
- Episode boundaries live in `human_message`, which is never pruned, unlike the 7-day channel log.
- The tool's `discord_send` reserves from the same, channel-wide budget before it inserts a send that names another bridge-run bot. Sends addressed only to talk-only members do not consume the budget. The
  count includes queued sends from every bot.

## Completion relay

A completed run in the bot's thread that no batch started is relayed: its final text is posted once, in run order
with the batch replies. Such runs come from background wakes (`notification` input) and scheduled tasks. Runs that
had already finished when the relay first saw the thread count as history. `lib/shellwatch.ts` wakes the step loop on
t3 `thread.updated` events, and the idle tick stays as a fallback.

### Scheduled work (heartbeat replacement)

From the bot's current channel-bound t3 thread, use `schedule_task` with
`bindToCurrentThread:true`, an explicit schedule and a unique `clientRequestId`.
Use `{type:"once",runAt:"<ISO timestamp with timezone>"}` for a one-shot check.
Store the returned task ID and next run time in private notes. For recurring work,
use an explicitly authorized interval/fixed-time schedule and keep the task ID so
it can be updated/paused (`scheduledTaskId`, `enabled:false`), not recreated on every turn.
The scheduled prompt should describe the check and ask for ordinary final text;
the bridge completion relay delivers it. Do not also send the same text through
`discord_send`. Exact `NO_REPLY` suppresses a no-change result.

Binding matters: an unbound task may create a different t3 thread that the bridge
is not watching. During `/new`, the bridge records standing job IDs and starts the
replacement thread while the old one is open. The replacement agent rebinds each job
using its existing ID and `bindToCurrentThread:true`, preserving the schedule and
enabled state. The bridge queues a deduplicated follow-up for jobs discovered on the
old thread during the handoff and drains its outstanding work before archiving it. If a job remains unverified, `/status`
shows the pending handoff and the bridge raises a stuck alert. The same task can
be rebound from the replacement thread to recover a skipped job.

Live check on 2026-11-21, t3 0.1.11 and bridge `e54b8f0`: Hermes invoked the native
schedule tool, binding a one-shot task to his second channel. Only his bridge was
restarted at 18:47:13 UTC; provider/server and thread bindings stayed intact. Due
18:50:21.100 UTC, the scheduled run started 18:50:24.535 (+3.435 seconds), completed
18:50:26.912, and its marker appeared once in the intended channel at 18:50:28.943.
The buffer recorded one posted relay entry and no matching entry for the other
channel. This is a live one-shot/restart receipt, not an exactly-once guarantee or
a timing SLA. No bridge code change was required.

## Stuck alerts and the watchdog

- **Stuck alerts** (`lib/stuck.ts`): a batch that stays open past its limit gets one "⚠️ Stuck" post per status
  episode. The limits are: prepared 2 min, send-failed 5 min, held 5 min, sent 30 min, escalated at once. When the
  episode ends, one follow-up is posted. Alert texts name the agent only: no ids, paths or raw errors. Active work
  (`sent` batches already received by t3) is phrased distinctly (`turn is still in progress`) from genuinely
  undelivered input (`prepared`, `send-failed`, `held`, `escalated`, `resolved`/`cancelled`).
- **Blocking pending requests** (`lib/stuck.ts`, #108): while a live run is active (open batch or background/scheduled
  turn), the bridge inspects `orchestration.getThreadProjection` (`runtimeRequests`, `nodes`, `turnItems`, `runs`) for
  genuinely blocking pending requests (`status === "pending"`, `responseCapability.type === "live"`, excluding internal
  `auth_refresh`/`dynamic_tool_call`, non-blocking `responseMode === "message"` questions, and non-blocking cards such
  as `secret_request`/`link_request`/`feedback_request`). Each request must correlate strictly to a live non-queued,
  non-terminal run (`node.runId`/`turnItem.runId`); stale requests from ended runs and `run.status === "waiting"` alone
  never trigger alerts. After 90 s (within 1–2 min), the bridge posts one deduplicated alert naming the bot, the
  request type (e.g. shell command approval, file-change approval, user input), and where to answer (configurable via
  `BRIDGE_T3_APP_LABEL`, default `the t3 app`), pauses the 30-min `sent` timer while waiting, surfaces active waits in
  `/status`, withdraws unsent alerts if resolved early (revalidating any queued `preq:` alert against the current t3
  projection before dispatch so a restart after an offline resolution never posts a stale alert or clear while ordinary
  outbox traffic still drains), and posts one reply follow-up once resolved or when the run ends. The bridge never
  auto-approves, interrupts, or replays on its own.
- **Discord `/approve` and `/deny` (#110):** guild-only slash commands allowing a dedicated single approval owner
  (`BRIDGE_APPROVAL_USER_ID`, which must also be in `BRIDGE_ALLOWED_AUTHORS`; never bots, other members, or a second
  allowlisted reader) to inspect and answer a live pending approval (never `user_input`, stale requests, or non-blocking
  cards) directly from Discord. Running `/approve` or `/deny` replies with an ephemeral confirmation showing the agent,
  approval type, working directory (labeled unknown when t3 does not report a request-level working directory, never
  guessed from `BRIDGE_WORKSPACE`), and the exact untruncated command/request detail, bound to a single-use 5-minute
  confirmation token tied to `(userId, action, threadId, runId, requestId, kind, cwd, prompt, appName, reason)`. If
  the exact action is missing, cannot be rendered verbatim, or exceeds the 1900-character interaction limit (enforced in
  both `lib/bot.ts` and `lib/discord.ts`), no confirmation is offered and the user is directed to `BRIDGE_T3_APP_LABEL`.
  Confirming consumes the token atomically, re-verifies the exact `requestId`, kind, working directory, and preview
  details are still pending and live on the bound thread, sends strictly `accept` (approve once — never
  `acceptForSession` or `acceptAlways`) or `decline` through `approvalClient` over WS `orchestration.dispatchCommand`
  (`runtime-request.respond`, configured via optional `BRIDGE_OPERATE_TOKEN` which requires `BRIDGE_APPROVAL_USER_ID`;
  disabled when either is unset; note that the wrapper restricts normal bridge calls, not the token's server-granted
  `orchestration:operate` scope — see `SECURITY.md`), verifies t3 accepted it before reporting success, and records an
  audit entry in `watchdog_action` and the JSONL log. `/stop` remains the separate whole-turn cancellation command.
- **Provider retries and silent turns** (`lib/stuck.ts`, `lib/codexlog.ts`, #115, #117): for a live run belonging to an
  open `sent` batch, the bridge surfaces t3 `Provider retry` (`type: "error"`) items once per retry episode using a
  fixed allowlist of public reason labels (e.g. `model at capacity`; never raw provider text, request ids, or unknown
  codes). On `Provider recovered` or run completion it replies with `✅`; when the run fails, is interrupted, or is
  cancelled, it replies with `❌` naming the mapped reason and attempt count, and when that failure escalates the batch
  it combines the retry-end and stuck alert into one `❌` message reporting whether any tool calls ran (`0` vs `N` tool
  calls) while keeping the batch escalated for a human decision. Separately, if a live `sent` turn has no open
  real-progress turn item, no pending blocking request, and no real progress (`assistant_message`, tool items, pending
  requests, compaction, or `Provider recovered` — never `Provider retry`) for 5 minutes (configurable), the bridge posts
  one silence alert and clears it only on real progress, `Provider recovered`, or run end (with `❌` on failure, and
  suppressed when a provider-retry notice already covers the same run's end/recovery). For Codex
  providers, when the silence alert fires, the bridge performs a single read-only lookup in `~/.codex/logs_2.sqlite`
  (overridable via `BRIDGE_CODEX_LOG`, or `off`) for a matching `codex_core::responses_retry` warning inside the silent
  window, requiring a positive native `thread_id` resolved strictly through the run's active attempt
  (`attempts[].nativeThreadId` / `providerTurns[].nativeThreadRef`) or linked `providerThreads[].nativeThreadRef` (never
  treating T3's `run.providerThreadId` record ID as a native ID, and never guessing from an unattributed time window in
  the shared log; failing closed with `(no reason logged)` when attribution, the log, or a matching warning is
  unavailable). Both go out through the outbox with no mentions (revalidating any unsent queued alert after a restart
  so resolved episodes are withdrawn) and never inject into the running t3 thread.
- **Long-running open tool items** (`lib/stuck.ts`, #119): while a live `sent` run has an open tool/process item
  (`command_execution`, `subagent`, `mcp_tool_call`, etc.), the bridge suppresses the generic 30-minute `sent` stuck
  alert (which stays unchanged when there is no live run or no progress) and posts one informational `⏳` notice at
  30 minutes naming only the mapped tool kind and start time (never raw titles, paths, arguments, or command text).
  Because t3 does not update an open tool item's `updatedAt` while output streams, a real `⚠️ Stuck, needs help` alert
  fires once the same item has stayed open past a longer configurable limit (`BRIDGE_LONG_TOOL_STUCK_MS`, default 2 h),
  with the usual no-mention outbox path, restart withdrawal, and `✅` reply clear when the tool or turn finishes.
- **Watchdog** (#129) uses one read-only shell subscription. A thread update requests a fresh projection on
  the next tick. Startup, new bindings and shell catch-up after reconnect also trigger fresh reads. Changes
  coalesce per thread. Queued work and failed reads get checked again each tick.
  - Idle bindings rotate through ten fallback slots. Even with a missed update or a disconnected stream, a
    binding gets checked within ten ticks. At the default 30 s interval that is at most 5 min of timer waits
    to discover a hold and 6 min to confirm it. Tick processing and network time add to those waits. Failed
    reads cannot confirm a hold, so the bound assumes successful reads.
  - Two fresh projections of the same thread at least 60 s apart must show the same explicitly held queued
    runs, even if a newer run completed. A cleared or changed hold resets confirmation. Each `queue.resume`
    is recorded before dispatch, with up to three attempts spaced at least 2 min apart, then one notice.

- **Refused posts** (#55): a post Discord answers with 400, 403, 404 or 413 was not created; it goes back to pending
  and is tried again on the next step, and after 3 refusals it is dropped so the queue moves on. What waited for it is
  settled per part (other reply or relay parts still post), and one notice in the channel says a message
  was skipped, without ids or the error; `/status` counts skipped posts. A refused notice or alert is dropped without
  another notice. 401 stops the
  bridge as before; 5xx, network errors and timeouts keep the recovery path (the post may exist).
- **Stuck `/new`** (#55): a reset whose archive or confirm stage has not finished after 10 minutes (t3 refuses the
  archive, the fresh thread cannot be launched) raises one stuck alert, and a follow-up as a reply once it went through.
  `/status` shows the stage, how long and a fixed reason.

## Discord tool

- `lib/tooldb.ts` opens the existing DB and never creates or migrates it. It refuses any schema version other than
  `BUFFER_SCHEMA_VERSION`.
- A SQLite authorizer limits the connection:
  - reads only from `channel_message`, `human_message`, `tool_config`, `outbox` and `tool_request`;
  - inserts only into `outbox` and `tool_request`;
  - no UPDATE, DELETE, DDL, ATTACH or writable PRAGMA.
- Each mutating call requires an idempotency key. Replaying a call with the same arguments returns the first result;
  replaying with different arguments is refused.
- Every call names its channel, which must be one of the bot's channels (a `tool_config` row per bot and channel).
  Targets must be messages in that channel's log. A tool thread may be used only if it was created by this bot's
  tool under one of its channels.
- The bridge checks channel, target and mentions again right before the POST.
- `discord_edit` (#59) replaces the text of one of the bot's own posts in the place it was posted (channel or tool
  thread): a tool send by its `ref`, also while it is still queued (the edit waits behind it in the outbox), or any of
  its posts by message id. An edit pings nobody (`allowed_mentions` empty) and may name only crew bots the post already
  named, so it never hands work over or uses the cap. The bridge checks again before the PATCH; the PATCH is
  idempotent, so a crash repeats it. A deleted target drops the edit; an edit Discord refuses (400, 403, 413) is
  counted and dropped after three refusals with one notice, like a refused post, so the queue moves on. The channel
  log gets the new text. Edits of one message queued faster than they go out collapse, whether they name it by `ref`
  or by message id: an edit (pending, or attempted and not settled, e.g. throttled) followed by a newer valid edit of
  the same message is marked done without a PATCH, so only the latest text is sent. The tool only inserts (its
  connection has no UPDATE or DELETE), so it does not collapse queued edits itself; it refuses a new edit while 5
  unsent edits of the same message are waiting.
- `discord_read` reads only the named channel's log, with no network access, and only messages by this bot, its crew and the people its bridge listens to (published in `tool_config.people`; the log is shared by every bot on the buffer, #93). A config without `people` (from a bridge before #93) filters nothing. It supports optional backwards (`before`) or forward (`after`, mutually exclusive) snowflake cursors, returning oldest-first (#98).
- `discord_channels` (#98) is read-only and lists this bot's allowed guild channels, DMs, public active threads, and open legacy tool threads from `tool_config.channel_meta` and `outbox`. Private thread names and ids are never exposed (private threads are reported by count only, matching `/status` in #77), and unclassified rows (without `channel_meta`, e.g. before a bridge publishes metadata or after a rollback) are omitted so private thread ids cannot leak. Both `people` and `channel_meta` are added in place when the bridge opens an older buffer.
- **Files** (`lib/attachments.ts`). *Inbound:* each attachment of an accepted message is described under its text, one
  line each: `[attachment: name (type, size) url]`. The name and type are made harmless, the URL is kept only on Discord's
  CDN hosts, at most 10 are listed. A mention with only files is not a bare mention. The unread header names files of
  unaddressed messages. With `BRIDGE_WORKSPACE` set (#59, #102), the bridge also saves images and small UTF-8 text
  attachments into the workspace's `.inbox/` and adds `saved: <path>` to the line (or `not saved: <reason>`), so the
  agent opens them with its own tool. Only attachments Discord calls `image/*` or recognized text types/extensions are
  downloaded, and the bytes decide what is kept: png, jpeg, gif, webp (saved under the real extension) or valid UTF-8
  without NUL bytes (always saved as `.txt` regardless of original extension, so no workspace tool treats an attachment
  as code or config). At most 4 files and 8 MiB in all per message (and 256 KiB per text file), enforced while
  downloading. Files are named `<message id>-<index>-<safe name>.<ext>`, so a repeated accept downloads nothing. A
  message the exchange cap holds back (or a message deleted mid-download) keeps no file. Saved `.inbox/` files are swept
  after 7 days unless their message still waits. Native t3 image attachments
  (`t3_thread_send_attachments`) are not used: that call steers a running turn and has no retry key. *Outbound:* `discord_send` takes `files` (at most 4 paths, 8 MiB in
  all). The tool, which has no Discord credential, resolves each path (symlinks included): it must be inside
  `DISCORD_TOOL_WORKSPACE` and a regular file (the type is checked before anything is opened, so a FIFO cannot block
  the tool while it holds the DB writer lock; names are kept at their last 80 characters). It copies the files into `attachments/` next to the buffer DB (0700) and
  the outbox entry names the copies in `meta.files`. Right before the POST the bridge validates every entry with a
  `files` key again (strict staged name, inside the staging directory, plain file, same limits), uploads the bytes with
  `createMessage` and removes the copies once the post is recorded; a failing check drops the entry. The text may be
  empty with files; the recovery of a `posting` entry also matches the attachment names. At start the bridge removes
  staged directories that no unsettled entry names and that are older than an hour. Without `DISCORD_TOOL_WORKSPACE`
  `files` is refused.

## Log volume and thread reads

The bridge polls its thread every step, and its queue while a batch is open. Those reads (`bridge-read`,
`bridge-queue`) are logged only when they fail (`call.error`) or are slow (`call.end` at or over 2 seconds, with its
duration); a fast, successful poll writes nothing (#62, #84). Every other MCP call is logged as before.

To avoid re-reading long thread histories on every step (#113):
- Idle conversations (no open non-escalated batch, stop, reset, unposted reply, or pending relay candidate), `/status`,
  `/stop`'s initial active-run lookup, and archive-error checks use a head-only read (`limit: 1`, `runLimit: 50`,
  `maxCharsPerItem: 200`) for `thread.activeRunId`, `thread.archived`, and `recentRuns`.
- Full activity reads (`t3.read()` in `lib/t3.ts`) are incremental: after an initial full read per thread, `t3Adapter`
  tracks a safe cursor past all terminal runs and merges only newer/mutable tail items into a bounded cache of
  `recentRuns`' items, falling back to a full read on restart, thread switch, or any pagination/count inconsistency.
- A conversation whose only open work is an `escalated` batch (`await-resolution`, with alerts/outbox drained and no
  active run or pending request) reports `idle` to the step loop so the bridge stays on the idle tick (`10 × tickMs`)
  until a person resolves it.

## Code layout

- `bin/`: the processes.
- `lib/`: the bridge core (`bot.ts`), buffer (`buffer.ts`), reconcile, stuck, watchdog, the t3 and Discord adapters, allowlist and preflight, the writer lock, and the tool.
- `lib/vendor/`: the MCP and WS clients shared with the project's t3 test harness. Their types are in `*.d.mts`.
- `tests/`: offline tests over fakes. `tests/fixtures/` holds reduced evidence captured from a real t3 0.1.0.

## Operations

See [install and rollback](OPERATIONS.md) for release preparation, backups, health checks,
provider tool version pins and slash-command cleanup.
