// Provider retry notices, silent-turn alerts, and Codex log lookup (#115):
// node --test tests/provider-alerts.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type Buffer } from "../lib/buffer.ts";
import { makeBot } from "../lib/bot.ts";
import { conversationKeyFor } from "../lib/bots.ts";
import { extractNativeThreadId, lookupCodexRetry, parseCodexRetryBody } from "../lib/codexlog.ts";
import { memoryLog } from "../lib/log.ts";
import {
  DEFAULT_SILENT_TURN_ALERT_MS,
  countRunToolCalls,
  mapProviderReason,
} from "../lib/stuck.ts";
import { fakeDiscord, fakeT3, HUMAN_ID } from "./fakes.ts";
import { openTempBuffer, tempDir } from "./tmp.ts";

const CH = "100000000000000115", BOT = "333333333333333333";
const MIN = 60_000;

function createCodexLogDb(rows: { ts: number; tsNanos?: number; level?: string; target?: string; threadId?: string | null; body: string }[]): string {
  const dir = tempDir("codex-log-");
  const dbPath = join(dir, "logs_2.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    ts_nanos INTEGER NOT NULL,
    level TEXT NOT NULL,
    target TEXT NOT NULL,
    feedback_log_body TEXT,
    thread_id TEXT
  )`);
  const ins = db.prepare("INSERT INTO logs (ts, ts_nanos, level, target, feedback_log_body, thread_id) VALUES (?, ?, ?, ?, ?, ?)");
  for (const r of rows) {
    ins.run(r.ts, r.tsNanos ?? 0, r.level ?? "WARN", r.target ?? "codex_core::responses_retry", r.body, r.threadId ?? null);
  }
  db.close();
  return dbPath;
}

function world({
  botKey = "codex",
  botName = "Codex",
  instanceId = "crewCodex",
  model = "gpt-5.4",
  silentTurnAlertMs,
  codexLogPath,
  lookupCodexRetry: customLookup,
}: {
  botKey?: string;
  botName?: string;
  instanceId?: string;
  model?: string;
  silentTurnAlertMs?: number;
  codexLogPath?: string;
  lookupCodexRetry?: typeof lookupCodexRetry;
} = {}) {
  const dir = tempDir("prov-alert-");
  const path = join(dir, "buffer.db");
  const key = conversationKeyFor(botKey, CH);
  let clock = Date.UTC(2026, 11, 2, 7, 0, 0); // 2026-12-02T07:00:00Z
  const now = () => clock;
  const t3 = fakeT3();
  const discord = fakeDiscord({ channelId: CH, botUserId: BOT, now });
  const log = memoryLog();
  const w = {
    path, key, t3, discord, log, now,
    buffer: null as unknown as Buffer,
    bot: null as unknown as ReturnType<typeof makeBot>,
    start() {
      w.buffer = openTempBuffer(path, { now });
      w.bot = makeBot({
        name: botName, conversationKey: key, channelId: CH, channelName: "shell-network",
        botUserId: BOT, allowedAuthors: [HUMAN_ID], projectId: `proj-${botKey}`,
        modelSelection: { instanceId, model },
        ...(silentTurnAlertMs !== undefined ? { silentTurnAlertMs } : {}),
        ...(codexLogPath !== undefined ? { codexLogPath } : {}),
        ...(customLookup !== undefined ? { lookupCodexRetry: customLookup } : {}),
        buffer: w.buffer, t3, discord, log, now, session: () => "s1",
      });
      return w;
    },
    restart() { try { w.buffer.close(); } catch {} return w.start(); },
    tick: (ms: number) => { clock += ms; },
    step: () => w.bot.step(),
    thread: () => w.buffer.kvGet(`${key}:threadId`)!,
    lastRun: () => w.t3.threads.get(w.thread())!.runs.at(-1)!,
  };
  w.start();
  w.bot.initWatermark(clock - 60_000);
  return w;
}

const assertNoLeaks = (text: string) => {
  for (const bad of ["req_", "request_id", "run:", "thread-", "bridge-", "http", "Selected model", "help.openai.com", "/home/", "/tmp/"]) {
    assert.ok(!text.includes(bad), `leaked raw detail "${bad}" in: ${text}`);
  }
  assert.ok(!/<@/.test(text), `alert must carry no mentions: ${text}`);
  assert.ok(!/[0-9a-f]{8}-[0-9a-f-]{27}/i.test(text), `leaked uuid in: ${text}`);
};

test("REASON MAPPING (#115): maps only fixed public labels and never leaks request ids, raw provider text, or unknown codes", () => {
  assert.equal(mapProviderReason({ message: "Selected model is at capacity. Please try a different model. request_id=req_abc123456789" }), "model at capacity");
  assert.equal(mapProviderReason({ message: "HTTP 429 Too Many Requests (req_999999999)" }), "rate limited");
  assert.equal(mapProviderReason({ message: "stream disconnected before completion; include request_id=req_deadbeef" }), "stream disconnected");
  assert.equal(mapProviderReason({ message: "503 Service Unavailable" }), "provider server error");
  assert.equal(mapProviderReason({ message: "Request timed out after 60s" }), "provider timed out");
  assert.equal(mapProviderReason({ message: "Opaque error with req_12345678", class: "rate_limit" }), "rate limited");
  assert.equal(mapProviderReason({ message: "Opaque error", code: "transient_error" }), "provider server error");
  assert.equal(mapProviderReason({ message: "Opaque error", class: "private-project" }), null);
  assert.equal(mapProviderReason({ message: "Opaque error", code: "private-project" }), null);
  assert.equal(mapProviderReason({ message: "Opaque error", class: "upstream_busy", code: "custom_internal_flag" }), null);
  assert.equal(mapProviderReason({ message: "Opaque error with req_12345678", class: "req_12345678", code: "019a2b3c4d5e6f70" }), null);
  assert.equal(mapProviderReason({ message: "Unmapped text containing secret-id-987654321" }), null);
});

test("PROVIDER RETRY (#115): posts once per episode with mapped reason and no raw text/mentions, suppresses 2nd retry, replies on Provider recovered or run end", async () => {
  const w = world();
  await w.bot.accept(w.discord.userSays("run task"));
  await w.step(); // sends batch
  const tid = w.thread();
  const th = w.t3.threads.get(tid)!;
  const run = w.lastRun();
  const sendsBefore = w.t3.sends().length;

  // 1. First Provider retry item (with request_id in raw message!)
  th.turnItems.push({
    id: "err-1", type: "error", title: "Provider retry", runId: run.runId,
    createdAt: new Date(w.now()).toISOString(),
    updatedAt: new Date(w.now()).toISOString(),
    failure: { class: "capacity", message: "Selected model is at capacity. Please include request_id=req_leak999999", retryable: true },
    retry: { attempt: 1, maxAttempts: 2 },
  });
  await w.step();
  const retryPosts = w.discord.botPosts().filter((m) => m.content.startsWith("⚠️ Codex: the provider is retrying"));
  assert.equal(retryPosts.length, 1);
  assert.equal(retryPosts[0].content, "⚠️ Codex: the provider is retrying (model at capacity, attempt 1 of 2).");
  assertNoLeaks(retryPosts[0].content);
  assert.equal(w.t3.sends().length, sendsBefore, "nothing injected into t3 thread");

  // Verify no mentions on the outbox/REST write
  const lastWrite = w.discord.writes.filter((x) => x.kind === "message").at(-1)!;
  assert.deepEqual(lastWrite.payload?.allowed_mentions, { parse: [] });

  // 2. Second retry in the SAME episode posts nothing (also across restart)
  w.tick(30_000);
  th.turnItems.push({
    id: "err-2", type: "error", title: "Provider retry", runId: run.runId,
    createdAt: new Date(w.now()).toISOString(),
    updatedAt: new Date(w.now()).toISOString(),
    failure: { class: "capacity", message: "Selected model is at capacity (req_second)", retryable: true },
    retry: { attempt: 2, maxAttempts: 2 },
  });
  await w.step();
  w.restart();
  await w.step();
  assert.equal(w.discord.botPosts().filter((m) => m.content.startsWith("⚠️ Codex: the provider is retrying")).length, 1);

  // 3. Provider recovered posts ONE follow-up as a reply to the first line
  w.tick(30_000);
  th.turnItems.push({
    id: "rec-1", type: "error", title: "Provider recovered", runId: run.runId,
    createdAt: new Date(w.now()).toISOString(),
    updatedAt: new Date(w.now()).toISOString(),
  });
  await w.step();
  const clearPosts = w.discord.botPosts().filter((m) => m.content.startsWith("✅ Codex:"));
  assert.equal(clearPosts.length, 1);
  assert.equal(clearPosts[0].content, "✅ Codex: the provider recovered.");
  assert.equal(clearPosts[0].message_reference?.message_id, retryPosts[0].id, "follow-up replies to the retry alert");
  assertNoLeaks(clearPosts[0].content);

  // 4. Second episode with unknown provider code/class omits the unknown reason completely
  w.tick(30_000);
  th.turnItems.push({
    id: "err-3", type: "error", title: "Provider retry", runId: run.runId,
    createdAt: new Date(w.now()).toISOString(),
    updatedAt: new Date(w.now()).toISOString(),
    failure: { class: "private-project", code: "private-project", message: "Opaque failure (request_id=req_abc999)" },
    retry: { attempt: 1, maxAttempts: 3 },
  });
  await w.step();
  const retry2 = w.discord.botPosts().filter((m) => m.content.startsWith("⚠️ Codex: the provider is retrying"));
  assert.equal(retry2.length, 2);
  assert.equal(retry2[1].content, "⚠️ Codex: the provider is retrying (attempt 1 of 3).");
  assert.ok(!retry2[1].content.includes("private"), "unknown provider code never reaches Discord");
  assertNoLeaks(retry2[1].content);

  w.t3.fail(tid, run.runId);
  await w.step();
  const endFail = w.discord.botPosts().filter((m) => m.content.startsWith("❌ Codex's turn failed")).at(-1)!;
  assert.equal(
    endFail.content,
    "❌ Codex's turn failed: after 1 attempt — no tools ran, nothing was changed; resend or hand off. Newer messages for Codex wait behind it until a person resolves it.",
  );
  assert.equal(endFail.message_reference?.message_id, retry2[1].id);
  assert.equal(w.discord.botPosts().filter((m) => m.content.includes("Stuck, needs help")).length, 0, "no duplicate stuck alert");
  await w.step();
  assert.equal(w.discord.botPosts().filter((m) => m.content.includes("Stuck, needs help")).length, 0, "still no duplicate stuck alert on subsequent step");
});

test("SILENT TURN (#115): alerts once at 5 min when nothing is open and no blocking request is pending; stays quiet with running command or pending approval; clears when moving again or ended", async () => {
  const w = world({ botKey: "gem", botName: "Gem", instanceId: "crewGem", model: "gemini-4-neon" });
  await w.bot.accept(w.discord.userSays("analyze repo"));
  await w.step();
  const tid = w.thread();
  const th = w.t3.threads.get(tid)!;
  const run = w.lastRun();
  run.startedAt = new Date(w.now()).toISOString();

  // 1. Open command_execution running for 10 min -> NO silence alert
  th.turnItems.push({
    id: "cmd-1", type: "command_execution", runId: run.runId, status: "running",
    updatedAt: new Date(w.now()).toISOString(),
  });
  w.tick(10 * MIN);
  await w.step();
  assert.equal(w.discord.botPosts().filter((m) => m.content.includes("silent")).length, 0, "open running item suppresses silence alert");

  // 2. Command completes now -> silence clock starts from its updatedAt
  th.turnItems[0].status = "completed";
  th.turnItems[0].updatedAt = new Date(w.now()).toISOString();
  await w.step();

  // 3. Pending blocking approval for 6 min -> NO silence alert (#108 handles it)
  th.nodes.push({ id: "node:apv", runId: run.runId, kind: "approval_request", status: "waiting", runtimeRequestId: "req-apv" });
  th.runtimeRequests.push({ id: "req-apv", nodeId: "node:apv", kind: "command", status: "pending", responseCapability: { type: "live" }, createdAt: new Date(w.now()).toISOString() });
  th.turnItems.push({ id: "apv-1", type: "approval_request", requestId: "req-apv", runId: run.runId, nodeId: "node:apv", status: "waiting", updatedAt: new Date(w.now()).toISOString() });
  w.tick(6 * MIN);
  await w.step();
  assert.equal(w.discord.botPosts().filter((m) => m.content.includes("silent")).length, 0, "pending blocking request suppresses silence alert");

  // Resolve approval and record fresh activity timestamp
  th.runtimeRequests[0].status = "resolved";
  th.nodes[0].status = "completed";
  th.turnItems[1].status = "completed";
  th.turnItems[1].updatedAt = new Date(w.now()).toISOString();
  await w.step();

  // 4. Under 5 min -> still no alert
  w.tick(DEFAULT_SILENT_TURN_ALERT_MS - 1_000);
  await w.step();
  assert.equal(w.discord.botPosts().filter((m) => m.content.includes("silent")).length, 0);

  // 5. Reaches 5 min with nothing open -> fires ONCE (also deduplicated across restart)
  w.tick(1_000);
  await w.step();
  const alerts = w.discord.botPosts().filter((m) => m.content.startsWith("⚠️ Gem has been silent"));
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].content, "⚠️ Gem has been silent for 5 min with nothing running.");
  assertNoLeaks(alerts[0].content);

  w.tick(2 * MIN);
  await w.step();
  w.restart();
  await w.step();
  assert.equal(w.discord.botPosts().filter((m) => m.content.startsWith("⚠️ Gem has been silent")).length, 1);

  // 6. Run moves again -> posts reply follow-up
  th.turnItems.push({
    id: "cmd-2", type: "command_execution", runId: run.runId, status: "running",
    updatedAt: new Date(w.now()).toISOString(),
  });
  await w.step();
  const clear1 = w.discord.botPosts().filter((m) => m.content.startsWith("✅ Gem"));
  assert.equal(clear1.length, 1);
  assert.equal(clear1[0].content, "✅ Gem is moving again.");
  assert.equal(clear1[0].message_reference?.message_id, alerts[0].id);

  // 7. Second silence episode -> fires again, then run completes -> clears as reply
  th.turnItems[2].status = "completed";
  th.turnItems[2].updatedAt = new Date(w.now()).toISOString();
  w.tick(5 * MIN);
  await w.step();
  const alerts2 = w.discord.botPosts().filter((m) => m.content.startsWith("⚠️ Gem has been silent"));
  assert.equal(alerts2.length, 2);

  w.t3.complete(tid, run.runId, "finished work");
  await w.step();
  const clear2 = w.discord.botPosts().filter((m) => m.content.includes("silent turn finished"));
  assert.equal(clear2.length, 1);
  assert.equal(clear2[0].content, "✅ Gem: the silent turn finished.");
  assert.equal(clear2[0].message_reference?.message_id, alerts2[1].id);
});

test("CODEX LOG LOOKUP (#115): resolves native thread ID via active attempt or linked providerThread in T3 0.1.11 projection; fails closed when unlinked/missing", async () => {
  const nativeTid = "019d2000-1111-7222-8333-444444444444";
  const otherTid = "019d2000-9999-7222-8333-444444444444";
  const t3PtRecordId = "019d2000-5555-7666-8777-888888888888"; // T3's own ProviderThreadId record id (even UUID-shaped, NOT Codex's native id!)
  const t0 = Date.UTC(2026, 11, 2, 7, 0, 0);
  // Logged 10s after turn went quiet: delay 318s -> retries at 07:05:28 UTC -> "07:05 UTC"
  const logTsSec = Math.floor((t0 + 10_000) / 1000);
  const logBody = `session_loop{thread_id=${nativeTid}}: stream disconnected - retrying sampling request (1/5 in 317.996554632s)... turn_id=019d2000-aaaa-7bbb-8ccc-dddddddddddd retries=1 max_retries=5 sampling_error=Selected model is at capacity. Please try a different model. request_id=req_secret123456`;

  // Pure parser & T3 0.1.11 projection extraction checks
  const parsed = parseCodexRetryBody(logBody, logTsSec);
  assert.equal(parsed?.reason, "model at capacity");
  assert.equal(new Date(parsed!.retryAtMs!).toISOString().slice(11, 16), "07:05");

  // Never treats run.providerThreadId itself as the native Codex id (T3 uses it for its own ProviderThreadId record)
  assert.equal(
    extractNativeThreadId({ runs: [{ id: "run-1", status: "running", providerThreadId: nativeTid }] }, "run-1"),
    null,
    "must not read run.providerThreadId directly as native Codex id",
  );
  // Resolves from run.activeAttemptId -> attempts[].nativeThreadId (ignoring superseded attempts and other runs)
  assert.equal(
    extractNativeThreadId({
      runs: [{ id: "run-1", status: "running", providerThreadId: t3PtRecordId, activeAttemptId: "att-2" }],
      attempts: [
        { id: "att-1", runId: "run-1", attemptOrdinal: 1, nativeThreadId: otherTid, status: "superseded" },
        { id: "att-2", runId: "run-1", attemptOrdinal: 2, nativeThreadId: nativeTid, providerThreadId: t3PtRecordId, status: "running" },
      ],
      providerThreads: [{ id: t3PtRecordId, driver: "codex", nativeThreadRef: null }],
    }, "run-1"),
    nativeTid,
  );
  // Ignores superseded attempt when activeAttemptId points to an attempt without a link
  assert.equal(
    extractNativeThreadId({
      runs: [{ id: "run-1", status: "running", activeAttemptId: "att-2" }],
      attempts: [
        { id: "att-1", runId: "run-1", attemptOrdinal: 1, nativeThreadId: otherTid, status: "superseded" },
        { id: "att-2", runId: "run-1", attemptOrdinal: 2, status: "running" },
      ],
    }, "run-1"),
    null,
  );
  // Resolves from linked providerThreads[].nativeThreadRef.nativeId (and rejects strength === "none" or non-Codex driver)
  assert.equal(
    extractNativeThreadId({
      runs: [{ id: "run-1", status: "running", providerThreadId: t3PtRecordId, activeAttemptId: "att-1" }],
      attempts: [{ id: "att-1", runId: "run-1", providerThreadId: t3PtRecordId, status: "running" }],
      providerThreads: [{ id: t3PtRecordId, driver: "codex", nativeThreadRef: { driver: "codex", nativeId: nativeTid, strength: "strong" } }],
    }, "run-1"),
    nativeTid,
  );
  assert.equal(
    extractNativeThreadId({
      runs: [{ id: "run-1", status: "running", providerThreadId: t3PtRecordId }],
      providerThreads: [{ id: t3PtRecordId, driver: "codex", nativeThreadRef: { driver: "codex", nativeId: nativeTid, strength: "none" } }],
    }, "run-1"),
    null,
  );
  assert.equal(
    extractNativeThreadId({
      runs: [{ id: "run-1", status: "running", providerThreadId: t3PtRecordId }],
      providerThreads: [{ id: t3PtRecordId, driver: "claude", nativeThreadRef: { driver: "claude", nativeId: nativeTid, strength: "strong" } }],
    }, "run-1"),
    null,
  );
  // Resolves from active attempt's linked providerTurns[].nativeThreadRef.nativeId
  assert.equal(
    extractNativeThreadId({
      runs: [{ id: "run-1", status: "running", activeAttemptId: "att-1" }],
      attempts: [{ id: "att-1", runId: "run-1", providerTurnId: "turn-1", status: "running" }],
      providerTurns: [{ id: "turn-1", runAttemptId: "att-1", nativeThreadRef: { driver: "codex", nativeId: nativeTid, strength: "strong" } }],
    }, "run-1"),
    nativeTid,
  );

  // 1a. E2E: active attempt carries nativeThreadId (T3 0.1.11 real shape) -> matches Codex log once
  const dbPath = createCodexLogDb([
    { ts: logTsSec, threadId: otherTid, body: `stream disconnected - retrying sampling request (1/5 in 60s)... sampling_error=HTTP 429 rate limit` },
    { ts: logTsSec, threadId: nativeTid, body: logBody },
  ]);
  let lookupCalls = 0;
  const w = world({
    codexLogPath: dbPath,
    lookupCodexRetry: (args) => { lookupCalls++; return lookupCodexRetry(args); },
  });
  await w.bot.accept(w.discord.userSays("review PR"));
  await w.step();
  const tid = w.thread();
  const th = w.t3.threads.get(tid)!;
  const run = w.lastRun();
  run.startedAt = new Date(t0).toISOString();
  run.providerThreadId = t3PtRecordId;
  run.activeAttemptId = "att-live";
  th.attempts.push({ id: "att-live", runId: run.runId, attemptOrdinal: 1, nativeThreadId: nativeTid, providerThreadId: t3PtRecordId, status: "running" });
  th.providerThreads.push({ id: t3PtRecordId, driver: "codex", providerInstanceId: "crewCodex", nativeThreadRef: null });

  w.tick(5 * MIN);
  await w.step();
  const a1 = w.discord.botPosts().filter((m) => m.content.startsWith("⚠️ Codex has been silent"));
  assert.equal(a1.length, 1);
  assert.equal(a1[0].content, "⚠️ Codex has been silent for 5 min: model at capacity, retrying at 07:05 UTC.");
  assertNoLeaks(a1[0].content);
  assert.equal(lookupCalls, 1, "Codex log is queried once when alert fires");

  // Subsequent ticks while still silent do NOT re-query Codex's log
  w.tick(MIN);
  await w.step();
  assert.equal(lookupCalls, 1, "Codex log is never polled continuously");

  // 1b. E2E: linked providerThreads[].nativeThreadRef.nativeId (no nativeThreadId on attempt) -> matches Codex log
  const wLinked = world({ codexLogPath: dbPath });
  await wLinked.bot.accept(wLinked.discord.userSays("linked providerThread case"));
  await wLinked.step();
  const thLinked = wLinked.t3.threads.get(wLinked.thread())!;
  const runLinked = wLinked.lastRun();
  runLinked.startedAt = new Date(t0).toISOString();
  runLinked.providerThreadId = t3PtRecordId;
  runLinked.activeAttemptId = "att-linked";
  thLinked.attempts.push({ id: "att-linked", runId: runLinked.runId, attemptOrdinal: 1, providerThreadId: t3PtRecordId, status: "running" });
  thLinked.providerThreads.push({
    id: t3PtRecordId, driver: "codex", providerInstanceId: "crewCodex",
    nativeThreadRef: { driver: "codex", nativeId: nativeTid, strength: "strong" },
  });
  wLinked.tick(5 * MIN);
  await wLinked.step();
  const aLinked = wLinked.discord.botPosts().find((m) => m.content.startsWith("⚠️ Codex has been silent"))!;
  assert.equal(aLinked.content, "⚠️ Codex has been silent for 5 min: model at capacity, retrying at 07:05 UTC.");

  // 2. Unlinked run (even with UUID run.providerThreadId and 1 single warning in shared log) -> "(no reason logged)"
  const singleDbPath = createCodexLogDb([{ ts: logTsSec, threadId: otherTid, body: logBody }]);
  assert.equal(
    lookupCodexRetry({ logPath: singleDbPath, nativeThreadId: null, windowStartMs: t0, windowEndMs: t0 + 5 * MIN }),
    null,
    "direct lookup refuses to attribute without a native thread_id",
  );
  let unattributedLookupCalls = 0;
  const wNoTid = world({
    codexLogPath: singleDbPath,
    lookupCodexRetry: (args) => { unattributedLookupCalls++; return lookupCodexRetry(args); },
  });
  await wNoTid.bot.accept(wNoTid.discord.userSays("unattributed case"));
  await wNoTid.step();
  wNoTid.lastRun().startedAt = new Date(t0).toISOString();
  wNoTid.lastRun().providerThreadId = otherTid; // T3 record id only, no providerThreads entry -> must NOT match!
  wNoTid.tick(5 * MIN);
  await wNoTid.step();
  const aNoTid = wNoTid.discord.botPosts().find((m) => m.content.startsWith("⚠️ Codex has been silent"))!;
  assert.equal(aNoTid.content, "⚠️ Codex has been silent for 5 min with nothing running (no reason logged).");
  assert.equal(unattributedLookupCalls, 0, "does not query shared log when native thread attribution is unavailable");

  // 3. Different native thread_id -> does NOT misattribute another thread's warning
  const wOther = world({ codexLogPath: singleDbPath });
  await wOther.bot.accept(wOther.discord.userSays("different thread case"));
  await wOther.step();
  const thOther = wOther.t3.threads.get(wOther.thread())!;
  const runOther = wOther.lastRun();
  runOther.startedAt = new Date(t0).toISOString();
  runOther.activeAttemptId = "att-other";
  thOther.attempts.push({ id: "att-other", runId: runOther.runId, nativeThreadId: nativeTid, status: "running" });
  wOther.tick(5 * MIN);
  await wOther.step();
  const aOther = wOther.discord.botPosts().find((m) => m.content.startsWith("⚠️ Codex has been silent"))!;
  assert.equal(aOther.content, "⚠️ Codex has been silent for 5 min with nothing running (no reason logged).");

  // 4. Missing file, corrupt file, and symlink all fail closed without blocking or throwing
  const badDir = tempDir("codex-bad-");
  const corruptPath = join(badDir, "corrupt.sqlite");
  writeFileSync(corruptPath, "not a sqlite database");
  const linkPath = join(badDir, "link.sqlite");
  symlinkSync(singleDbPath, linkPath);
  for (const badPath of [join(badDir, "missing.sqlite"), corruptPath, linkPath]) {
    assert.equal(lookupCodexRetry({ logPath: badPath, nativeThreadId: nativeTid, windowStartMs: t0, windowEndMs: t0 + 5 * MIN }), null);
  }
  const wMissing = world({ codexLogPath: join(badDir, "missing.sqlite") });
  await wMissing.bot.accept(wMissing.discord.userSays("missing log"));
  await wMissing.step();
  const thMissing = wMissing.t3.threads.get(wMissing.thread())!;
  const runMissing = wMissing.lastRun();
  runMissing.startedAt = new Date(t0).toISOString();
  runMissing.activeAttemptId = "att-missing";
  thMissing.attempts.push({ id: "att-missing", runId: runMissing.runId, nativeThreadId: nativeTid, status: "running" });
  wMissing.tick(5 * MIN);
  await wMissing.step();
  const aMissing = wMissing.discord.botPosts().find((m) => m.content.startsWith("⚠️ Codex has been silent"))!;
  assert.equal(aMissing.content, "⚠️ Codex has been silent for 5 min with nothing running (no reason logged).");
});

test("CRASH RECOVERY (#115): unsent queued provider-retry and silent-turn alerts are withdrawn after restart if resolved while down", async () => {
  // 1. Provider retry queued, crash before POST, provider recovers while down -> neither alert nor follow-up posts
  const w1 = world();
  await w1.bot.accept(w1.discord.userSays("retry crash test"));
  await w1.step();
  const tid1 = w1.thread();
  const th1 = w1.t3.threads.get(tid1)!;
  const run1 = w1.lastRun();
  th1.turnItems.push({
    id: "err-c1", type: "error", title: "Provider retry", runId: run1.runId,
    createdAt: new Date(w1.now()).toISOString(),
    updatedAt: new Date(w1.now()).toISOString(),
    failure: { class: "capacity", message: "Selected model is at capacity" },
    retry: { attempt: 1, maxAttempts: 2 },
  });
  w1.discord.crash.post = "before";
  await assert.rejects(() => w1.step(), /CRASH at post/);
  // Provider recovers while bridge is down
  th1.turnItems.push({
    id: "rec-c1", type: "error", title: "Provider recovered", runId: run1.runId,
    createdAt: new Date(w1.now() + 10_000).toISOString(),
    updatedAt: new Date(w1.now() + 10_000).toISOString(),
  });
  w1.restart();
  await w1.step();
  assert.equal(w1.discord.botPosts().length, 0, "stale unsent retry alert withdrawn without posting alert or follow-up");

  // 2. Silent turn queued, crash before POST, run completes while down -> withdrawn cleanly and reply posts
  const w2 = world({ botKey: "gem", botName: "Gem", instanceId: "crewGem", model: "gemini-4-neon" });
  await w2.bot.accept(w2.discord.userSays("silent crash test"));
  await w2.step();
  const tid2 = w2.thread();
  const run2 = w2.lastRun();
  run2.startedAt = new Date(w2.now()).toISOString();
  w2.tick(5 * MIN);
  w2.discord.crash.post = "before";
  await assert.rejects(() => w2.step(), /CRASH at post/);
  // Run finishes while bridge is down
  w2.t3.complete(tid2, run2.runId, "done after restart");
  w2.restart();
  await w2.step();
  const posts2 = w2.discord.botPosts();
  assert.equal(posts2.filter((m) => m.content.includes("silent")).length, 0, "stale unsent silence alert withdrawn");
  assert.equal(posts2.filter((m) => m.content === "done after restart").length, 1, "reply still delivers cleanly");
});

test("CAPACITY EPISODE REPLAY (#117): 2026-12-02 sequence posts silence alert -> retry line -> one ❌ failure message with 'no tools ran' (no 'moving again', no duplicate stuck alert)", async () => {
  const nativeTid = "019d2000-1111-7222-8333-555555555555";
  const t3PtRecordId = "019d2000-6666-7666-8777-888888888888";
  const tStart = Date.UTC(2026, 11, 2, 14, 19, 19);
  const logTsSec = Math.floor((tStart + 20_000) / 1000);
  // Delay 360s from 14:19:39 -> retrying at 14:25:39 UTC -> "14:25 UTC"
  const logBody = `session_loop{thread_id=${nativeTid}}: stream disconnected - retrying sampling request (1/5 in 360.0s)... sampling_error=Selected model is at capacity. request_id=req_replay999999`;
  const dbPath = createCodexLogDb([{ ts: logTsSec, threadId: nativeTid, body: logBody }]);

  const w = world({ codexLogPath: dbPath });
  // Advance clock to 14:19:19 UTC
  w.tick(tStart - w.now());
  await w.bot.accept(w.discord.userSays("review PR #80"));
  await w.step();
  const tid = w.thread();
  const th = w.t3.threads.get(tid)!;
  const run = w.lastRun();
  run.startedAt = new Date(tStart).toISOString();
  run.providerThreadId = t3PtRecordId;
  run.activeAttemptId = "att-2dec";
  th.attempts.push({ id: "att-2dec", runId: run.runId, attemptOrdinal: 1, nativeThreadId: nativeTid, providerThreadId: t3PtRecordId, status: "running" });
  th.providerThreads.push({ id: t3PtRecordId, driver: "codex", providerInstanceId: "crewCodex", nativeThreadRef: null });

  // 14:24:19 -> silence alert fires once with mapped reason + retry time
  w.tick(5 * MIN);
  await w.step();
  assert.equal(w.discord.botPosts().length, 1);
  assert.equal(w.discord.botPosts()[0].content, "⚠️ Codex has been silent for 5 min: model at capacity, retrying at 14:25 UTC.");

  // 14:25:42 -> Provider retry (attempt 2 of 5) arrives: posts retry line ONLY, must NOT clear silence alert or post "moving again"
  w.tick(83_000);
  th.turnItems.push({
    id: "retry-2", type: "error", title: "Provider retry", runId: run.runId,
    createdAt: new Date(w.now()).toISOString(),
    updatedAt: new Date(w.now()).toISOString(),
    failure: { class: "capacity", message: "Selected model is at capacity. request_id=req_22222222" },
    retry: { attempt: 2, maxAttempts: 5 },
  });
  await w.step();
  assert.equal(w.discord.botPosts().length, 2, "only silence alert + retry line; no 'moving again'");
  assert.equal(w.discord.botPosts()[1].content, "⚠️ Codex: the provider is retrying (model at capacity, attempt 2 of 5).");
  assert.equal(w.discord.botPosts().filter((m) => m.content.includes("moving again")).length, 0);

  // Attempts 3, 4, 5 arrive -> still no extra retry posts and no "moving again"
  for (const attempt of [3, 4, 5]) {
    w.tick(2 * MIN);
    th.turnItems.push({
      id: `retry-${attempt}`, type: "error", title: "Provider retry", runId: run.runId,
      createdAt: new Date(w.now()).toISOString(),
      updatedAt: new Date(w.now()).toISOString(),
      failure: { class: "capacity", message: `Selected model is at capacity. request_id=req_${attempt}00000` },
      retry: { attempt, maxAttempts: 5 },
    });
    await w.step();
  }
  assert.equal(w.discord.botPosts().length, 2, "subsequent retries in the same episode post nothing");

  // 14:35:42 -> run fails (retries exhausted), batch escalates -> ONE ❌ failure message with "no tools ran"
  w.tick(4 * MIN);
  const sendsBeforeFail = w.t3.sends().length;
  w.t3.fail(tid, run.runId);
  await w.step();
  await w.step(); // subsequent step's alertsPass() must NOT emit a second stuck alert
  const posts = w.discord.botPosts();
  assert.equal(posts.length, 3, "exact sequence: silence alert -> retry line -> one ❌ failure message");
  assert.equal(
    posts[2].content,
    "❌ Codex's turn failed: model at capacity after 5 attempts — no tools ran, nothing was changed; resend or hand off. Newer messages for Codex wait behind it until a person resolves it.",
  );
  assert.equal(posts[2].message_reference?.message_id, posts[1].id, "failure message replies to the retry line");
  for (const p of posts) assertNoLeaks(p.content);
  assert.equal(w.t3.sends().length, sendsBeforeFail, "no automatic resend");
  const openBatches = w.buffer.openBatches(conversationKeyFor("codex", CH));
  assert.equal(openBatches.length, 1);
  assert.equal(openBatches[0].status, "escalated", "batch stays escalated for a human decision");

  // When a person manually resolves the escalated batch, the follow-up replies to that ❌ failure message
  w.buffer.resolve(openBatches[0].id, { by: "operator", note: "checked: no tools ran" });
  await w.step();
  const clearPost = w.discord.botPosts().at(-1)!;
  assert.ok(clearPost.content.startsWith("✅ The stuck alert above is over:"));
  assert.equal(clearPost.message_reference?.message_id, posts[2].id);
});

test("RECOVERY & REAL PROGRESS (#117): run that recovers after silence + retry gets ✅; real progress clears silence alert while Provider retry does not", async () => {
  // 1. Silence alert -> Provider retry -> Provider recovered -> ✅ recovery post, no bogus "moving again"
  const w = world({ botKey: "gem", botName: "Gem", instanceId: "crewGem", model: "gemini-4-neon" });
  await w.bot.accept(w.discord.userSays("recover test"));
  await w.step();
  const tid = w.thread();
  const th = w.t3.threads.get(tid)!;
  const run = w.lastRun();
  run.startedAt = new Date(w.now()).toISOString();

  w.tick(5 * MIN);
  await w.step();
  assert.equal(w.discord.botPosts().length, 1);
  assert.equal(w.discord.botPosts()[0].content, "⚠️ Gem has been silent for 5 min with nothing running.");

  w.tick(30_000);
  th.turnItems.push({
    id: "r-1", type: "error", title: "Provider retry", runId: run.runId,
    createdAt: new Date(w.now()).toISOString(), updatedAt: new Date(w.now()).toISOString(),
    failure: { class: "capacity", message: "Selected model is at capacity" },
    retry: { attempt: 1, maxAttempts: 3 },
  });
  await w.step();
  assert.equal(w.discord.botPosts().length, 2, "Provider retry does not clear silence alert");
  assert.equal(w.discord.botPosts()[1].content, "⚠️ Gem: the provider is retrying (model at capacity, attempt 1 of 3).");

  w.tick(30_000);
  th.turnItems.push({
    id: "rec-1", type: "error", title: "Provider recovered", runId: run.runId,
    createdAt: new Date(w.now()).toISOString(), updatedAt: new Date(w.now()).toISOString(),
  });
  await w.step();
  assert.equal(w.discord.botPosts().length, 3, "Provider recovered posts one ✅ recovery notice");
  assert.equal(w.discord.botPosts()[2].content, "✅ Gem: the provider recovered.");
  assert.equal(w.discord.botPosts()[2].message_reference?.message_id, w.discord.botPosts()[1].id);

  // 2. Real assistant output clears a standalone silence alert with ✅ moving again
  const w2 = world({ botKey: "gem", botName: "Gem", instanceId: "crewGem", model: "gemini-4-neon" });
  await w2.bot.accept(w2.discord.userSays("assistant output test"));
  await w2.step();
  const th2 = w2.t3.threads.get(w2.thread())!;
  const run2 = w2.lastRun();
  run2.startedAt = new Date(w2.now()).toISOString();
  w2.tick(5 * MIN);
  await w2.step();
  assert.equal(w2.discord.botPosts().length, 1);

  w2.tick(10_000);
  th2.turnItems.push({
    id: "msg-1", type: "assistant_message", runId: run2.runId, status: "running",
    updatedAt: new Date(w2.now()).toISOString(),
  });
  await w2.step();
  assert.equal(w2.discord.botPosts().length, 2);
  assert.equal(w2.discord.botPosts()[1].content, "✅ Gem is moving again.");
});

test("TOOL CALL COUNT ON FAILURE (#117): reports 0, 1, and N tool calls accurately, deduplicates across projection/read, and uses ❌ for failed/interrupted/cancelled runs", async () => {
  // Pure unit checks for countRunToolCalls (0, 1, N, dedupe by id, fail closed when neither projection nor complete read)
  assert.equal(countRunToolCalls({ runs: [], turnItems: [{ id: "e1", type: "error", title: "Provider retry", runId: "r1" }] }, null, "r1"), 0);
  assert.equal(
    countRunToolCalls(
      { runs: [], turnItems: [{ id: "t1", type: "command_execution", runId: "r1" }, { id: "t2", type: "file_change", runId: "r1" }, { id: "t3", type: "command_execution", runId: "other" }] },
      { items: [{ itemId: "t1", type: "command_execution", runId: "r1" }, { itemId: "t4", type: "dynamic_tool", runId: "r1" }] },
      "r1",
    ),
    3,
  );
  assert.equal(countRunToolCalls(null, { thread: { itemCount: 10 }, items: [{ type: "user_message", runId: "r1" }] }, "r1"), null, "incomplete head-only read returns null");

  // E2E with 1 tool call -> singular "1 tool call ran before the failure; check before resending"
  const w1 = world();
  await w1.bot.accept(w1.discord.userSays("one tool task"));
  await w1.step();
  const tid1 = w1.thread();
  const th1 = w1.t3.threads.get(tid1)!;
  const run1 = w1.lastRun();
  th1.turnItems.push({
    id: "cmd-1", type: "command_execution", runId: run1.runId, status: "completed",
    updatedAt: new Date(w1.now()).toISOString(),
  });
  th1.turnItems.push({
    id: "retry-1", type: "error", title: "Provider retry", runId: run1.runId,
    createdAt: new Date(w1.now() + 5_000).toISOString(), updatedAt: new Date(w1.now() + 5_000).toISOString(),
    failure: { class: "rate_limit", message: "HTTP 429 rate limit" },
    retry: { attempt: 1, maxAttempts: 3 },
  });
  await w1.step();
  th1.turnItems.push({
    id: "retry-2", type: "error", title: "Provider retry", runId: run1.runId,
    createdAt: new Date(w1.now() + 30_000).toISOString(), updatedAt: new Date(w1.now() + 30_000).toISOString(),
    failure: { class: "rate_limit", message: "HTTP 429 rate limit" },
    retry: { attempt: 3, maxAttempts: 3 },
  });
  w1.t3.fail(tid1, run1.runId);
  await w1.step();
  await w1.step();
  const posts1 = w1.discord.botPosts();
  assert.equal(posts1.length, 2, "retry alert + one combined ❌ failure message");
  assert.equal(
    posts1[1].content,
    "❌ Codex's turn failed: rate limited after 3 attempts — 1 tool call ran before the failure; check before resending. Newer messages for Codex wait behind it until a person resolves it.",
  );

  // E2E with 3 tool calls + interrupted run -> plural "3 tool calls ran before it ended; check before resending" with ❌
  const w3 = world();
  await w3.bot.accept(w3.discord.userSays("three tools task"));
  await w3.step();
  const tid3 = w3.thread();
  const th3 = w3.t3.threads.get(tid3)!;
  const run3 = w3.lastRun();
  th3.turnItems.push(
    { id: "c1", type: "command_execution", runId: run3.runId, status: "completed", updatedAt: new Date(w3.now()).toISOString() },
    { id: "c2", type: "file_change", runId: run3.runId, status: "completed", updatedAt: new Date(w3.now()).toISOString() },
    { id: "c3", type: "dynamic_tool", runId: run3.runId, status: "completed", updatedAt: new Date(w3.now()).toISOString() },
    { id: "r1", type: "error", title: "Provider retry", runId: run3.runId, createdAt: new Date(w3.now() + 5_000).toISOString(), updatedAt: new Date(w3.now() + 5_000).toISOString(), failure: { class: "timeout" }, retry: { attempt: 2, maxAttempts: 4 } },
  );
  await w3.step();
  w3.t3.interrupted(tid3, run3.runId);
  await w3.step();
  await w3.step();
  const posts3 = w3.discord.botPosts();
  assert.equal(posts3.length, 2, "retry alert + one combined ❌ interrupted message");
  assert.equal(
    posts3[1].content,
    "❌ Codex's turn was interrupted: provider timed out after 2 attempts — 3 tool calls ran before it ended; check before resending. Newer messages for Codex wait behind it until a person resolves it.",
  );
  for (const p of [...posts1, ...posts3]) assertNoLeaks(p.content);
});

test("IN-PLACE SAME-ID RETRY UPDATES (#117): mutating the original retry item to recovered or terminal failure uses its final state, reason, and attempt count", async () => {
  // 1a. Same-ID in-place recovery (title -> "Provider recovered", status -> "completed") after silence + retry
  const wRec = world();
  await wRec.bot.accept(wRec.discord.userSays("in-place recovery"));
  await wRec.step();
  const tidRec = wRec.thread();
  const thRec = wRec.t3.threads.get(tidRec)!;
  const runRec = wRec.lastRun();
  runRec.startedAt = new Date(wRec.now()).toISOString();

  wRec.tick(5 * MIN);
  await wRec.step();
  assert.equal(wRec.discord.botPosts().length, 1);

  wRec.tick(30_000);
  const retryItem = {
    id: "retry-same-1", type: "error", title: "Provider retry" as string | null, status: "running" as string | null, runId: runRec.runId,
    createdAt: new Date(wRec.now()).toISOString(), updatedAt: new Date(wRec.now()).toISOString(),
    failure: { class: "capacity", message: "Selected model is at capacity" },
    retry: { attempt: 1, maxAttempts: 5 },
  };
  thRec.turnItems.push(retryItem);
  await wRec.step();
  assert.equal(wRec.discord.botPosts().length, 2, "silence alert + retry line; no 'moving again'");
  assert.equal(wRec.discord.botPosts()[1].content, "⚠️ Codex: the provider is retrying (model at capacity, attempt 1 of 5).");

  // Mutate the SAME item in place to attempt 2 -> still retrying, no extra post
  wRec.tick(30_000);
  retryItem.retry = { attempt: 2, maxAttempts: 5 };
  retryItem.updatedAt = new Date(wRec.now()).toISOString();
  await wRec.step();
  assert.equal(wRec.discord.botPosts().length, 2);

  // Mutate the SAME item in place to "Provider recovered" / status "completed"
  wRec.tick(30_000);
  retryItem.title = "Provider recovered";
  retryItem.status = "completed";
  retryItem.updatedAt = new Date(wRec.now()).toISOString();
  await wRec.step();
  assert.equal(wRec.discord.botPosts().length, 3);
  assert.equal(wRec.discord.botPosts()[2].content, "✅ Codex: the provider recovered.");
  assert.equal(wRec.discord.botPosts()[2].message_reference?.message_id, wRec.discord.botPosts()[1].id);

  // 1b. Same-ID in-place recovery where title stays "Provider retry" and only status becomes "completed"
  wRec.tick(30_000);
  const retryItem2 = {
    id: "retry-same-2", type: "error", title: "Provider retry", status: "running", runId: runRec.runId,
    createdAt: new Date(wRec.now()).toISOString(), updatedAt: new Date(wRec.now()).toISOString(),
    failure: { class: "capacity" }, retry: { attempt: 1, maxAttempts: 3 },
  };
  thRec.turnItems.push(retryItem2);
  await wRec.step();
  assert.equal(wRec.discord.botPosts().length, 4);
  wRec.tick(20_000);
  retryItem2.status = "completed";
  retryItem2.updatedAt = new Date(wRec.now()).toISOString();
  await wRec.step();
  assert.equal(wRec.discord.botPosts().length, 5);
  assert.equal(wRec.discord.botPosts()[4].content, "✅ Codex: the provider recovered.");
  assert.equal(wRec.discord.botPosts()[4].message_reference?.message_id, wRec.discord.botPosts()[3].id);

  // 2a. Same-ID in-place terminal failure: initial attempt 1 (capacity) -> terminal item attempt 3 (rate_limit) on fail
  const wFail = world();
  await wFail.bot.accept(wFail.discord.userSays("in-place terminal failure"));
  await wFail.step();
  const tidFail = wFail.thread();
  const thFail = wFail.t3.threads.get(tidFail)!;
  const runFail = wFail.lastRun();
  const failItem = {
    id: "retry-fail-same", type: "error", title: "Provider retry", status: "running", runId: runFail.runId,
    createdAt: new Date(wFail.now()).toISOString(), updatedAt: new Date(wFail.now()).toISOString(),
    failure: { class: "capacity", message: "Selected model is at capacity" },
    retry: { attempt: 1, maxAttempts: 5 },
  };
  thFail.turnItems.push(failItem);
  await wFail.step();
  assert.equal(wFail.discord.botPosts().length, 1);
  assert.equal(wFail.discord.botPosts()[0].content, "⚠️ Codex: the provider is retrying (model at capacity, attempt 1 of 5).");

  // Mutate the SAME item in place to terminal error (title changed, status failed, attempt 3, new final reason)
  wFail.tick(2 * MIN);
  failItem.title = "Provider error";
  failItem.status = "failed";
  failItem.failure = { class: "rate_limit", message: "HTTP 429 Too Many Requests (req_final999)" };
  failItem.retry = { attempt: 3, maxAttempts: 5 };
  failItem.updatedAt = new Date(wFail.now()).toISOString();
  wFail.t3.fail(tidFail, runFail.runId);
  await wFail.step();
  await wFail.step();
  assert.equal(wFail.discord.botPosts().length, 2, "retry line + one combined ❌ failure message");
  assert.equal(
    wFail.discord.botPosts()[1].content,
    "❌ Codex's turn failed: rate limited after 3 attempts — no tools ran, nothing was changed; resend or hand off. Newer messages for Codex wait behind it until a person resolves it.",
  );
  assert.equal(wFail.discord.botPosts()[1].message_reference?.message_id, wFail.discord.botPosts()[0].id);
  assertNoLeaks(wFail.discord.botPosts()[1].content);

  // 2b. Same-ID item flips to status "failed" (attempt 3) one step BEFORE run.status flips to "failed"
  const wRace = world();
  await wRace.bot.accept(wRace.discord.userSays("in-place terminal race"));
  await wRace.step();
  const tidRace = wRace.thread();
  const thRace = wRace.t3.threads.get(tidRace)!;
  const runRace = wRace.lastRun();
  const raceItem = {
    id: "retry-race-same", type: "error", title: "Provider retry", status: "running", runId: runRace.runId,
    createdAt: new Date(wRace.now()).toISOString(), updatedAt: new Date(wRace.now()).toISOString(),
    failure: { class: "capacity" }, retry: { attempt: 1, maxAttempts: 3 },
  };
  thRace.turnItems.push(raceItem);
  await wRace.step();
  assert.equal(wRace.discord.botPosts().length, 1);

  // Item flips to failed with attempt 3 while run is still "running" -> must NOT emit premature "✅ retry wait is over"
  wRace.tick(60_000);
  raceItem.title = "Provider error";
  raceItem.status = "failed";
  raceItem.retry = { attempt: 3, maxAttempts: 3 };
  raceItem.updatedAt = new Date(wRace.now()).toISOString();
  await wRace.step();
  assert.equal(wRace.discord.botPosts().length, 1, "waits for run to reach terminal status instead of posting premature ✅");

  // Next tick: run flips to failed -> emits ONE combined ❌ with final attempt 3
  wRace.t3.fail(tidRace, runRace.runId);
  await wRace.step();
  await wRace.step();
  assert.equal(wRace.discord.botPosts().length, 2);
  assert.equal(
    wRace.discord.botPosts()[1].content,
    "❌ Codex's turn failed: model at capacity after 3 attempts — no tools ran, nothing was changed; resend or hand off. Newer messages for Codex wait behind it until a person resolves it.",
  );
});
