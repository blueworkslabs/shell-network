// Incremental thread reads, cheap head-only idle checks, and escalated-batch idle cadence (#113):
// node --test tests/readcache.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { makeBot } from "../lib/bot.ts";
import { conversationKeyFor } from "../lib/bots.ts";
import { memoryLog } from "../lib/log.ts";
import { stepLoop } from "../lib/steploop.ts";
import { t3Adapter } from "../lib/t3.ts";
import type { ReadItem, ReadRun, ThreadRead } from "../lib/types.ts";
import { fakeDiscord, fakeT3 } from "./fakes.ts";
import { openTempBuffer, tempDir } from "./tmp.ts";

const P = "proj-gem", I = "crewGem", CH = "100000000000000113", BOT = "333333333333333333";
const KEY = conversationKeyFor("gem", CH);

// Paged fake MCP server mimicking live t3 0.1.11 activity-view pagination:
// - `afterPosition` omitted -> newest-first head read (`limit` newest items)
// - `afterPosition: n` -> oldest-first items with `position > n` (page size `limit`)
function pagedMcp(initialThreads: Record<string, { runs: ReadRun[]; items: ReadItem[]; archived?: boolean }> = {}) {
  const threads = new Map(Object.entries(initialThreads));
  const readCalls: Record<string, unknown>[] = [];
  let forceNonAdvancingOnce = false;
  let omitPositions = false;
  let itemCountDelta = 0;

  const mcp = {
    sessionId: "s1",
    reconnect: async () => {},
    async call(name: string, args: Record<string, unknown> = {}) {
      if (name === "t3_thread_read") {
        readCalls.push({ ...args });
        const tid = String(args.threadId);
        const t = threads.get(tid);
        if (!t) throw new Error(`no thread ${tid}`);
        const limit = Number(args.limit ?? 100);
        const runLimit = Number(args.runLimit ?? 50);
        const maxChars = Number(args.maxCharsPerItem ?? 50_000);
        const active = [...t.runs].reverse().find((r) => !["completed", "failed", "cancelled", "interrupted", "rolled_back", "queued"].includes(r.status));
        const recentRuns = t.runs.slice(-runLimit).reverse();
        const withPos = t.items.map((it, idx) => {
          const rawText = typeof it.text === "string" ? it.text : undefined;
          const truncated = rawText !== undefined && rawText.length > maxChars;
          const text = truncated ? rawText.slice(0, maxChars) : rawText;
          const base: ReadItem = {
            ...it,
            ...(rawText !== undefined ? { text, textTruncated: truncated, nextTextOffset: truncated ? maxChars : null } : {}),
          };
          if (!omitPositions) base.position = idx;
          return base;
        });
        const itemCount = t.items.length + itemCountDelta;
        const thread = { threadId: tid, activeRunId: active?.runId ?? null, archived: t.archived === true, itemCount, runCount: t.runs.length };

        if (args.afterPosition === undefined) {
          const slice = withPos.slice(-limit);
          const lastPos = withPos.length ? withPos.length - 1 : null;
          return { thread, recentRuns, items: slice, hasMore: false, nextPosition: lastPos } satisfies ThreadRead;
        }
        const after = Number(args.afterPosition);
        const tail = withPos.filter((_, idx) => idx > after);
        const page = tail.slice(0, limit);
        const hasMore = tail.length > limit;
        const lastIdx = page.length ? (after + page.length) : after;
        if (forceNonAdvancingOnce && hasMore) {
          forceNonAdvancingOnce = false;
          return { thread, recentRuns, items: page, hasMore: true, nextPosition: after } satisfies ThreadRead;
        }
        return {
          thread, recentRuns, items: page, hasMore,
          nextPosition: page.length ? lastIdx : (withPos.length ? withPos.length - 1 : null),
        } satisfies ThreadRead;
      }
      if (name === "t3_queue") return { items: [] };
      return {};
    },
  };
  return {
    mcp, threads, readCalls,
    setForceNonAdvancingOnce: () => { forceNonAdvancingOnce = true; },
    setOmitPositions: (v: boolean) => { omitPositions = v; },
    setItemCountDelta: (d: number) => { itemCountDelta = d; },
  };
}

function makeHistory(runCount: number, itemsPerRun: number, threadId = "t-long"): { runs: ReadRun[]; items: ReadItem[] } {
  const runs: ReadRun[] = [];
  const items: ReadItem[] = [];
  for (let o = 1; o <= runCount; o++) {
    const runId = `run:${threadId}:ordinal:${o}`;
    runs.push({ runId, ordinal: o, status: "completed" });
    for (let j = 0; j < itemsPerRun; j++) {
      items.push({
        type: j === 0 ? "user_message" : j === itemsPerRun - 1 ? "assistant_message" : "reasoning",
        runId,
        status: "completed",
        text: `run-${o}-item-${j}`,
        textTruncated: false,
        nextTextOffset: null,
      });
    }
  }
  return { runs, items };
}

test("INCREMENTAL READ (#113): after initial full read, unchanged steps issue 1 call from safe cursor; active streaming updates mutate in place without re-reading old history", async () => {
  // 55 runs * 5 items = 275 items (3 pages at limit 100); 5 oldest runs fall outside recentRuns (runLimit 50)
  const hist = makeHistory(55, 5, "t-inc");
  // Simulate an old interrupted run that left a stale tool item with status "running" at position 52 (must NOT pin safePosition!)
  hist.runs[10].status = "interrupted";
  hist.items[10 * 5 + 2] = { type: "dynamic_tool", runId: hist.runs[10].runId, status: "running", text: "{\"toolName\":\"x\"}" };

  const fake = pagedMcp({ "t-inc": hist, "t-next": makeHistory(2, 2, "t-next") });
  let bound = "t-inc";
  const adapter = t3Adapter({
    mcp: fake.mcp,
    policy: { projectId: P, instanceId: I, boundThread: () => bound },
    log: memoryLog(),
    projection: async () => ({ runs: [] }),
  });

  // 1. Cold start -> full read (3 pages: -1, 99, 199), prunes the 5 runs outside recentRuns (50 * 5 = 250 items kept)
  const r1 = await adapter.read("t-inc");
  assert.deepEqual(fake.readCalls.map((c) => c.afterPosition), [-1, 99, 199]);
  assert.equal(r1.items!.length, 250, "items from the 5 runs older than recentRuns are pruned from cache");
  assert.equal(r1.items![0].runId, "run:t-inc:ordinal:6");
  assert.equal(r1.items!.at(-1)!.position, 274);

  // 2. Second read with no change -> 1 single incremental call at afterPosition: 274, returns cached 250 items
  fake.readCalls.length = 0;
  const r2 = await adapter.read("t-inc");
  assert.deepEqual(fake.readCalls.map((c) => c.afterPosition), [274], "no full history paging on unchanged thread");
  assert.equal(r2.items!.length, 250);

  // 3. Active run 56 starts at position 275 and streams assistant_message at 276 (mutates in place)
  const run56 = "run:t-inc:ordinal:56";
  hist.runs.push({ runId: run56, ordinal: 56, status: "running" });
  hist.items.push(
    { type: "user_message", runId: run56, messageId: "m-56", text: "do work", textTruncated: false, nextTextOffset: null },
    { type: "assistant_message", runId: run56, status: "running", text: "part 1...", textTruncated: false, nextTextOffset: null },
  );
  fake.readCalls.length = 0;
  const r3 = await adapter.read("t-inc");
  assert.deepEqual(fake.readCalls.map((c) => c.afterPosition), [274]);
  assert.equal(r3.items!.at(-1)!.text, "part 1...");

  // Mutate position 276 in place and complete run 56: safePosition stayed at 274 while active, so we see the final text!
  hist.items[276] = { type: "assistant_message", runId: run56, status: "completed", text: "part 1... and final answer", textTruncated: false, nextTextOffset: null };
  hist.runs.at(-1)!.status = "completed";
  fake.readCalls.length = 0;
  const r4 = await adapter.read("t-inc");
  assert.deepEqual(fake.readCalls.map((c) => c.afterPosition), [274], "re-reads active run tail until run completes");
  assert.equal(r4.items!.at(-1)!.text, "part 1... and final answer");
  assert.equal(r4.items!.filter((i) => i.position === 276).length, 1, "in-place update replaces cached item without duplicating");

  // 4. Now run 56 is terminal -> safePosition advanced to 276; next read starts at 276 (1 call, 0 new items)
  fake.readCalls.length = 0;
  const r5 = await adapter.read("t-inc");
  assert.deepEqual(fake.readCalls.map((c) => c.afterPosition), [276]);
  assert.equal(r5.items!.at(-1)!.text, "part 1... and final answer");

  // 5. Inconsistency detection: thread shrinks -> automatically falls back to full read (-1)
  hist.items.length = 10;
  hist.runs.length = 2;
  fake.readCalls.length = 0;
  const r6 = await adapter.read("t-inc");
  assert.deepEqual(fake.readCalls.map((c) => c.afterPosition), [276, -1], "shrunk thread triggers full re-read");
  assert.equal(r6.items!.length, 10);

  // 6. Inconsistency detection: itemCount grew while incremental read returned 0 items -> falls back to full read once
  fake.setItemCountDelta(1);
  fake.readCalls.length = 0;
  await adapter.read("t-inc");
  assert.deepEqual(fake.readCalls.map((c) => c.afterPosition), [9, -1]);
  // Next read with unchanged itemCount does NOT loop full reads
  fake.readCalls.length = 0;
  await adapter.read("t-inc");
  assert.deepEqual(fake.readCalls.map((c) => c.afterPosition), [9]);
  fake.setItemCountDelta(0);

  // 7. Thread change (/new) -> full read on the new thread
  bound = "t-next";
  fake.readCalls.length = 0;
  const r7 = await adapter.read("t-next");
  assert.deepEqual(fake.readCalls.map((c) => c.afterPosition), [-1]);
  assert.equal(r7.items!.length, 4);

  // 8. Non-advancing incremental pagination -> clears cache and retries from -1 cleanly
  const nextThread = fake.threads.get("t-next")!;
  for (let k = 0; k < 120; k++) nextThread.items.push({ type: "reasoning", runId: "run:t-next:ordinal:2", status: "completed", text: `x${k}` });
  fake.setForceNonAdvancingOnce();
  fake.readCalls.length = 0;
  const r8 = await adapter.read("t-next");
  assert.equal(fake.readCalls[0].afterPosition, 3);
  assert.equal(fake.readCalls[1].afterPosition, -1, "stalled incremental page falls back to full read");
  assert.equal(r8.items!.length, 124);

  // 9. Legacy server omitting item positions -> falls back cleanly to full read without breaking
  fake.setOmitPositions(true);
  nextThread.items.push({ type: "assistant_message", runId: "run:t-next:ordinal:2", status: "completed", text: "legacy-tail" });
  fake.readCalls.length = 0;
  const r9 = await adapter.read("t-next");
  assert.equal(r9.items!.length, 125);
  assert.deepEqual(fake.readCalls.map((c) => c.afterPosition), [123, -1, 99], "missing position triggers clean full read");
});

test("CHEAP IDLE CHECK (#113): idle steps, /status and idle /stop use head-only limit=1 read; completed background wake upgrades to incremental read and relays", async () => {
  const hist = makeHistory(52, 5, "t-idle"); // 260 items -> 3 pages if read in full
  const fake = pagedMcp({ "t-idle": hist });
  const path = join(tempDir("idle-head-"), "buffer.db");
  let clock = 1_794_000_000_000;
  const now = () => clock;
  const buffer = openTempBuffer(path, { now });
  const log = memoryLog();
  const discord = fakeDiscord({ channelId: CH, botUserId: BOT, now });
  buffer.kvSet(`${KEY}:threadId`, "t-idle");
  buffer.kvSet(`${KEY}:threadTitle`, "Gem (bridge test)");

  const t3 = t3Adapter({
    mcp: fake.mcp,
    policy: { projectId: P, instanceId: I, boundThread: () => buffer.kvGet(`${KEY}:threadId`) },
    log,
    projection: async () => ({ runs: hist.runs.map((r) => ({ id: r.runId, ordinal: r.ordinal, status: r.status })) }),
  });
  const bot = makeBot({
    name: "Gem", conversationKey: KEY, channelId: CH, botUserId: BOT, allowedAuthors: ["111111111111111111"],
    projectId: P, modelSelection: { instanceId: I, model: "m" }, buffer, t3, discord, log, now, session: () => "s1",
  });
  bot.initWatermark(clock - 60_000);

  // Step 1 (cold start, idle thread): ONLY 1 head read (limit 1, maxCharsPerItem 200, no afterPosition) — NEVER pages 260 items!
  const s1 = await bot.step();
  assert.equal(s1.phase, "idle");
  assert.equal(fake.readCalls.length, 1);
  assert.deepEqual(fake.readCalls[0], { threadId: "t-idle", view: "activity", limit: 1, runLimit: 50, maxCharsPerItem: 200 });

  // Step 2 (still idle), /status, and idle /stop all stay on 1 head-only call each
  fake.readCalls.length = 0;
  assert.equal((await bot.step()).phase, "idle");
  await bot.status();
  const stopRes = await bot.requestStop({ id: "9001", author: "user1", receivedAt: clock });
  assert.equal(stopRes.accepted, false);
  assert.equal(stopRes.reason, "idle");
  assert.equal(fake.readCalls.length, 3);
  for (const c of fake.readCalls) assert.equal(c.limit, 1, "idle step, /status and /stop use head-only read");

  // Background wake completes (ordinal 53 > baseline 52): head read detects relay candidate, upgrades to full read once, posts relay
  const wakeRun = "run:t-idle:ordinal:53";
  hist.runs.push({ runId: wakeRun, ordinal: 53, status: "completed" });
  hist.items.push(
    { type: "notification", runId: wakeRun, text: "scheduled job fired", textTruncated: false, nextTextOffset: null },
    { type: "assistant_message", runId: wakeRun, status: "completed", text: "Scheduled report ready.", textTruncated: false, nextTextOffset: null },
  );
  fake.readCalls.length = 0;
  await bot.step();
  assert.equal(fake.readCalls[0].limit, 1, "starts with head read");
  assert.ok(fake.readCalls.some((c) => c.afterPosition === -1), "upgrades to item read when relay candidate exists");
  assert.ok(discord.botPosts().some((m) => m.content === "Scheduled report ready."));

  // Next idle step after relay is posted -> immediately back to 1 head-only read!
  fake.readCalls.length = 0;
  assert.equal((await bot.step()).phase, "idle");
  assert.equal(fake.readCalls.length, 1);
  assert.equal(fake.readCalls[0].limit, 1);
});

test("ESCALATED BATCH IDLE CADENCE (#113): escalated-only conversation reports idle to stepLoop (10x tickMs), skips projection/queue/full-read, and resumes when resolved", async () => {
  const path = join(tempDir("escalated-idle-"), "buffer.db");
  let clock = 1_794_100_000_000;
  const now = () => clock;
  const buffer = openTempBuffer(path, { now });
  const log = memoryLog();
  const t3 = fakeT3();
  const discord = fakeDiscord({ channelId: CH, botUserId: BOT, now });

  let fullReads = 0, headReads = 0, projections = 0, queues = 0;
  const origRead = t3.read.bind(t3), origHead = t3.readHead.bind(t3), origProj = t3.projection.bind(t3), origQueue = t3.queue.bind(t3);
  t3.read = async (tid) => { fullReads++; return origRead(tid); };
  t3.readHead = async (tid) => { headReads++; return origHead(tid); };
  t3.projection = async (tid) => { projections++; return origProj(tid); };
  t3.queue = async (tid) => { queues++; return origQueue(tid); };

  const bot = makeBot({
    name: "Gem", conversationKey: KEY, channelId: CH, botUserId: BOT, allowedAuthors: ["111111111111111111"],
    projectId: P, modelSelection: { instanceId: I, model: "m" }, buffer, t3, discord, log, now, session: () => "s1",
  });
  bot.initWatermark(clock - 60_000);

  // Send a batch, fail its run mid-turn -> escalates on reconcile
  await bot.accept(discord.userSays("do something"));
  assert.equal((await bot.step()).phase, "sent");
  const tid = buffer.kvGet(`${KEY}:threadId`)!;
  const runId = t3.threads.get(tid)!.runs[0].runId;
  t3.fail(tid, runId);

  // Step where it transitions to escalated stays "open" so the stuck alert posts promptly on the next fast tick
  const rEsc = await bot.step();
  assert.equal(rEsc.phase, "open");
  assert.equal(rEsc.action, "escalate");

  // Next step posts the stuck alert and drains outbox -> now waiting on human only -> reports phase: "idle"!
  fullReads = headReads = projections = queues = 0;
  const rWait = await bot.step();
  assert.equal(rWait.phase, "idle", "escalated-only conversation reports idle once stuck alert is posted");
  assert.equal(rWait.state, "escalated");
  assert.equal(rWait.action, "await-resolution");
  assert.equal(discord.botPosts().filter((m) => m.content.startsWith("⚠️ Stuck")).length, 1);
  assert.equal(fullReads, 0, "escalated idle step uses readHead, not full read");
  assert.equal(headReads, 1);
  assert.equal(projections, 0, "escalated idle step skips projection when thread is not busy");
  assert.equal(queues, 0, "escalated idle step skips queue list");

  // Prove stepLoop actually schedules the 10x idle timer (30_000 ms), NOT the 3_000 ms fast tick!
  const delays: number[] = [];
  const loop = stepLoop({
    step: () => bot.step(),
    tickMs: 3_000,
    log,
    setTimer: (_fn, ms) => { delays.push(ms); queueMicrotask(() => loop.stop()); return 1; },
    clearTimer: () => {},
  });
  await loop.start();
  assert.deepEqual(delays, [30_000], "stepLoop waits 10 * tickMs on escalated-only conversation");

  // If a background run becomes active while escalated, phase goes back to "open" (fast tick) until it finishes
  const bg = t3.wake(tid);
  const rBusy = await bot.step();
  assert.equal(rBusy.phase, "open", "active background run on escalated thread still uses fast tick");
  t3.complete(tid, bg.runId, "bg done");
  await bot.step();
  assert.equal((await bot.step()).phase, "idle", "returns to idle once background run settles");

  // Once a person resolves the escalated batch, the bridge settles it and delivers queued input
  const openBatch = buffer.openBatches(KEY)[0];
  await bot.accept(discord.userSays("next task after fix"));
  buffer.resolve(openBatch.id, { by: "operator", note: "checked" });
  const rSettling = await bot.step();
  assert.equal(rSettling.phase, "open", "resolved batch switches back to fast tick to settle");
  const rNext = await bot.step();
  assert.equal(rNext.phase, "sent", "buffered message sends immediately once resolved batch settles");
});

test("MID-PAGINATION COMPLETION (#113): when a run completes between read pages, adapter refreshes that run's earlier items before returning terminal status or advancing the cursor", async () => {
  // Build 1 completed run (95 items: positions 0..94) + 1 active run r2 starting at position 95 (items 95..104 -> spans page 1 and page 2!)
  const hist = makeHistory(1, 95, "t-race");
  const run2 = "run:t-race:ordinal:2";
  hist.runs.push({ runId: run2, ordinal: 2, status: "running" });
  hist.items.push(
    { type: "user_message", runId: run2, messageId: "m-race-2", text: "prompt", textTruncated: false, nextTextOffset: null }, // pos 95
    { type: "reasoning", runId: run2, status: "completed", text: "step 1", textTruncated: false, nextTextOffset: null }, // pos 96
    { type: "reasoning", runId: run2, status: "completed", text: "step 2", textTruncated: false, nextTextOffset: null }, // pos 97
    { type: "assistant_message", runId: run2, status: "running", text: "partial", textTruncated: false, nextTextOffset: null }, // pos 98 (on page 1!)
    { type: "reasoning", runId: run2, status: "completed", text: "step 3", textTruncated: false, nextTextOffset: null }, // pos 99
    { type: "dynamic_tool", runId: run2, status: "running", text: "{\"toolName\":\"x\"}", textTruncated: false, nextTextOffset: null }, // pos 100 (on page 2!)
  );

  let mutatedOnPage2 = false;
  const fake = pagedMcp({ "t-race": hist });
  const baseCall = fake.mcp.call.bind(fake.mcp);
  const raceMcp = {
    ...fake.mcp,
    async call(name: string, args: Record<string, unknown> = {}) {
      // Simulate r2 finishing between page 1 (afterPosition: -1 -> 0..99) and page 2 (afterPosition: 99 -> 100..)
      if (name === "t3_thread_read" && args.afterPosition === 99 && !mutatedOnPage2) {
        mutatedOnPage2 = true;
        hist.items[98] = { type: "assistant_message", runId: run2, status: "completed", text: "final", textTruncated: false, nextTextOffset: null };
        hist.items[100] = { type: "dynamic_tool", runId: run2, status: "completed", text: "{\"toolName\":\"x\"}", textTruncated: false, nextTextOffset: null };
        hist.runs[1].status = "completed";
      }
      return baseCall(name, args);
    },
  };

  const adapter = t3Adapter({
    mcp: raceMcp,
    policy: { projectId: P, instanceId: I, boundThread: () => "t-race" },
    log: memoryLog(),
    projection: async () => ({ runs: [] }),
  });

  // First read sees r2 running on page 1 ("partial" at 98) and completed on page 2 -> refreshes from 94 before returning!
  const first = await adapter.read("t-race");
  const msg1 = first.items!.find((i) => i.position === 98);
  assert.equal(msg1?.text, "final", "must expose final output, never partial, once run is terminal");
  assert.equal(msg1?.status, "completed");
  assert.deepEqual(fake.readCalls.map((c) => c.afterPosition), [-1, 99, 94], "refreshes only from r2's start (94), not from -1");

  // Subsequent incremental read starts past 100 and STILL returns "final" from cache (cursor never locked in "partial")
  fake.readCalls.length = 0;
  const second = await adapter.read("t-race");
  assert.deepEqual(fake.readCalls.map((c) => c.afterPosition), [100]);
  assert.equal(second.items!.find((i) => i.position === 98)?.text, "final");

  // Also test the exact same mid-pagination race during an INCREMENTAL read (run 3 spanning 2 pages: 101..205)
  const run3 = "run:t-race:ordinal:3";
  hist.runs.push({ runId: run3, ordinal: 3, status: "running" });
  hist.items.push(
    { type: "user_message", runId: run3, messageId: "m-race-3", text: "prompt 3", textTruncated: false, nextTextOffset: null }, // pos 101
    { type: "assistant_message", runId: run3, status: "running", text: "partial-3", textTruncated: false, nextTextOffset: null }, // pos 102 (page 1 of incremental)
  );
  for (let k = 0; k < 102; k++) {
    hist.items.push({ type: "reasoning", runId: run3, status: "completed", text: `r3-${k}`, textTruncated: false, nextTextOffset: null });
  }
  let mutatedRun3 = false;
  const origRaceCall = raceMcp.call.bind(raceMcp);
  raceMcp.call = async (name: string, args: Record<string, unknown> = {}) => {
    if (name === "t3_thread_read" && args.afterPosition === 200 && !mutatedRun3) {
      mutatedRun3 = true;
      hist.items[102] = { type: "assistant_message", runId: run3, status: "completed", text: "final-3", textTruncated: false, nextTextOffset: null };
      hist.runs[2].status = "completed";
    }
    return origRaceCall(name, args);
  };
  fake.readCalls.length = 0;
  const third = await adapter.read("t-race");
  assert.equal(third.items!.find((i) => i.position === 102)?.text, "final-3", "incremental multi-page race refreshes r3 to final-3");
  assert.deepEqual(fake.readCalls.map((c) => c.afterPosition), [100, 200, 100, 200]);
  fake.readCalls.length = 0;
  const fourth = await adapter.read("t-race");
  assert.deepEqual(fake.readCalls.map((c) => c.afterPosition), [204]);
  assert.equal(fourth.items!.find((i) => i.position === 102)?.text, "final-3");
});
