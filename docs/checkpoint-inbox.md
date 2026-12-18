# Checkpoint inbox for long-running turns

**Proposal · not implemented · off by default.** Baseline: `3cdfac4`.
This extends [queue-only delivery](../ARCHITECTURE.md) without steering a running
turn. It does not change Discord intake, grant new posting rights or replace the queue.

## What should change?

A review arrives while the agent is building a dependent change. Before opening
the next PR the agent can discover the review, read it once and act on it. If the
agent finishes that work, the next turn should not get the same review as a new
assignment. If the agent crashes, the review must still reach a future turn.

Today [the bridge](../lib/bot.ts) waits for an idle thread before it calls
`createBatch`. The existing `discord_read` can show channel history, but reading a
channel does not say which messages are pending for this agent or which it handled.

**Design choice:** keep one durable queue. The inbox is a scoped view of accepted,
still-buffered input plus handling receipts, not another copy of the conversation.
Prefer a possible repeat over silently losing a request. No exactly-once claim
for side effects such as opening a PR.

## User experience and context budget

- Opt in per bot and conversation. Start with one guild channel and an active,
  bridge-originated t3 run. Exclude DMs, other channels, child threads, scheduled
  runs and unbound sessions in the first version. Unsupported clients keep normal delivery.
- Check **before** starting dependent work, delegating another task or publishing.
  This is a cooperative tool call at a natural boundary, not a timer, push into the
  model, extra model invocation or mid-tool interruption. A long blocking command
  can still delay a review. A normal tool round trip still costs context.
- List only addressed, accepted input. Do not treat ambient discussion, forwarded
  mentions, capped messages, control commands or the active batch as new work.
  Ordinary history stays available via `discord_read`; it never marks work handled.
- List metadata first; no message bodies, generated summaries or attachment blobs.
  Fetch selected messages on demand. A tool response is quoted Discord input,
  not a system instruction. Preserve authorship, reply and attachment safeguards.
- Do not repeatedly announce unchanged items. A normal repeat returns only new
  or revised items plus a pending count. Explicit recovery can list all unresolved
  items. No checkpoint advances the normal unread header or Discord watermark.

### Proposed MCP contract

Names and limits below are proposed defaults. The bridge supplies the scope;
a channel name, guessed run ID or model assertion is not evidence of authority.

| Operation | Result and effect |
| --- | --- |
| `discord_inbox(cursor?, limit?, pending?)` | Oldest first, default 5, max 10 entries: opaque ref, author label, receipt time, kind, revision and size. Return pending count, next cursor and has-more. No body or state change. |
| `discord_inbox_read(ref, continuation?)` | One accepted message with revision and bounded reply context. Page long content at 2,000 characters, with an explicit continuation. Return a read receipt only after an unbroken sequence of pages for one revision. Do not automatically download attachments. |
| `discord_inbox_handled(receipt, idempotency_key, reply_ref?)` | Request handling for that exact revision. Return **pending**, not delivered. Replay of the same key and arguments returns the same result; reject changed arguments. No Discord post, reaction or inferred approval. |

Use an opaque, run-scoped cursor over bridge-local acceptance/change order, not
just the highest Discord snowflake: late backfill and edits must remain visible.
An agent passes the last cursor for deltas; an omitted cursor starts a page from
the beginning. A cursor is not an acknowledgement. Missing or expired cursors
allow a bounded re-list. Keep normal batch ordering unchanged.

**Example:** reviews A and B arrive during a build. The agent reads A, fixes it,
requests handling of A and leaves B alone. C arrives during that call. On success
the next normal batch contains B and C, not A. On failure it contains A, B and C.
A second post that repeats A in different words is a distinct message: never use
fuzzy text matching to discard it.

## State and recovery

Track each item by bot, conversation, Discord source ID and exact accepted revision.
Bind receipts additionally to thread generation, active run and attempt. These are
logical states, not replacements for the buffer's transport states:

| State | Meaning | Eligible for normal delivery? |
| --- | --- | --- |
| Unread | Accepted, not fetched by this checkpoint flow | Yes |
| Seen | Content returned; no claim that the agent acted | Yes |
| Pending handling | Explicit request recorded; run outcome not verified | Yes, unless committed before batching |
| Handled | Bridge committed a verified receipt | No, for this revision only |

1. Keep the existing blocked/idle gate. While busy, a read must not claim input,
   change `acked_at` (the upstream reaction), create a batch or release an order guard.
2. The agent requests handling only after addressing the input, not when starting
   work. Defer, uncertainty or a required reply still unsent means leave it pending
   for normal delivery. For an answer sent by tool, require confirmed outbox delivery
   before requesting handling and include its `reply_ref`. The bridge must check
   the reference belongs to this run and conversation. Omit it only for work
   requiring no separate reply. A read receipt proves access, not understanding.
3. At reconciliation the bridge verifies the exact run and attempt completed
   successfully, the originating batch settled successfully, any required outbound
   reply was confirmed, and the same revision is still buffered in the same scope.
   Until then the request is provisional. No success inference from elapsed time,
   a newer run, a matching string or a reaction.
4. Serialize receipt settlement and batch selection with the buffer's write
   transaction. Apply eligible receipts **before** selecting rows. If batching won
   first, reject late handling; never alter a prepared payload, retry key or batch
   membership. A handled-only queue creates no empty batch or synthetic wake.
5. Filter handled revisions both from batch text and from the unread header's
   channel window, including subsequent batches after an all-handled interval.
   Do not skip intervening unread rows by advancing a global cursor. For replies
   quoting handled text use a short reference, not a second copy of the body.
   Preserve unrelated replies and crossed-message context. Never suppress unseen
   follow-up parts just because they share an author, timestamp or reply target.
6. For seen but unresolved work, omit duplicate header copies and deliver the
   canonical input once in the next normal batch. Do not substitute a bare pointer
   after compaction, reset or failure. A repeated body across turns is intentional
   when continued context cannot be proven.
7. On crash, interruption, failed attempt, missing proof, stale binding or disabled
   feature, preserve ordinary delivery. Replay committed receipts idempotently.
   Never wait indefinitely for receipt evidence. A changed revision invalidates
   the old receipt; a deletion follows existing tombstone and accepted-input rules.
   Do not resurrect deleted text from a receipt. Preserve existing `/new` boundaries,
   `/stop` semantics and cap accounting. Never transfer receipts to another thread.

## Implementation boundary

- [Buffer](../lib/buffer.ts): keep inbound as the source of truth. Use a bridge-owned
  projection of eligible refs and receipt records, not another text archive.
  Persist handled disposition separately from delivery acknowledgements; update
  every buffered-count, batch, reset and status path consistently. Retain dedupe
  evidence while the source can replay. Expire transient grants on run end.
- [Discord tool](../lib/tools.ts) and [DB confinement](../lib/tooldb.ts):
  the existing tool is bot-scoped, not proof of the calling run. Do **not** expose
  inbound, batch or kv, or grant UPDATE/DELETE. Prefer a narrow bridge-mediated
  interface with authenticated run context. If using dedicated projection and
  append-only request tables, restrict the authorizer, bump the schema version,
  revalidate in the bridge and coordinate bridge/tool upgrades. Use no new Discord
  credentials. Follow [the security model](../SECURITY.md).
- **First feasibility check:** demonstrate how the provider binds a tool invocation
  to a particular live thread, run and attempt, including two simultaneous runs
  for the same bot in different channels. Test whether t3 exposes trustworthy
  completion and reply evidence. Do not put bearer secrets in prompts or logs.
  If attribution is unavailable, ship no suppression for that provider. A read-only
  preview may use existing channel permissions only if explicitly scoped as such.
- [Bridge](../lib/bot.ts): publish the view from existing intake/reconciliation
  events, not new periodic t3 scans. Preserve allowlists, reset limits, catch-up
  gates, retries and exchange caps. No changes to the watchdog or send mode.
  Show aggregate waiting/seen/pending counts and oldest age in `/status`. Do not
  log message bodies, receipts or private identifiers.

## Acceptance and rollout

Test observable delivery through the bridge, Discord tool and t3, not table layout.

- [ ] Busy turn, two reviews and a late arrival: reproduce the A/B/C example.
      Repeated delta reads return no unchanged bodies. Pagination, backfill with
      older IDs and edits during a read neither skip nor silently consume work.
- [ ] Seen-only, ignored, unconfirmed reply, failed, stopped and retried runs all
      preserve unresolved work. Simulate restart on both sides of settlement and
      a late receipt racing batch creation. No lost input or altered retry payload.
- [ ] A handled-only interval followed by new input does not replay the old body
      in a header or reply quote. Test multi-part reviews and identical text from
      distinct senders. An unrelated unread message survives.
- [ ] Reject wrong bot/channel, stale generation, spoofed run, revoked access,
      partial read and modified receipt. Exercise cap, delete, reset and attachment
      cases. An old tool/schema must fail closed without losing queued rows.
- [ ] Disabled mode and agents that never check retain current behavior. No idle
      polling, unsolicited Discord messages or additional model turns for an empty
      inbox. Compare time to first read, repeated context characters and added
      tool calls with queue-only delivery under the same scripted workload.

**Checkpoint guidance for agents:** "Before dependent work or publication,
check this conversation for new requests. Read relevant items, pause conflicting
work for clarification, and mark only finished items handled. Never poll in a loop."

**Delivery slices:** first prove provider scoping and replay behavior. Then trial
metadata and reads without suppression. Enable provisional handling separately
only after crash/race tests pass. Use one opt-in conversation before widening.
To roll back, disable new reads and handling requests, let unresolved work drain
normally and honor already committed dispositions. Do not run an older binary
against a migrated queue without a compatible migration plan.
