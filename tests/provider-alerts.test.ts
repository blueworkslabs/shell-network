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
  const endClear = w.discord.botPosts().filter((m) => m.content.startsWith("✅ Codex:")).at(-1)!;
  assert.equal(endClear.content, "✅ Codex: the turn ended (failed).");
  assert.equal(endClear.message_reference?.message_id, retry2[1].id);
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
