// Long-running open tool notices and stuck escalation (#119):
// node --test tests/long-tool-alerts.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Buffer } from "../lib/buffer.ts";
import { makeBot } from "../lib/bot.ts";
import { bridgeConfig, conversationKeyFor } from "../lib/bots.ts";
import { memoryLog } from "../lib/log.ts";
import {
  DEFAULT_LONG_TOOL_INFO_MS,
  DEFAULT_LONG_TOOL_STUCK_MS,
  DEFAULT_SILENT_TURN_ALERT_MS,
  findOpenToolItem,
} from "../lib/stuck.ts";
import { fakeDiscord, fakeT3, HUMAN_ID } from "./fakes.ts";
import { openTempBuffer, tempDir } from "./tmp.ts";

const CH = "100000000000000119", BOT = "333333333333333333";
const MIN = 60_000;
const HOUR = 60 * MIN;

function world({
  startMs = Date.UTC(2026, 11, 5, 17, 16, 48), // 2026-12-05T17:16:48Z (incident baseline)
  longToolInfoMs,
  longToolStuckMs,
}: {
  startMs?: number;
  longToolInfoMs?: number;
  longToolStuckMs?: number;
} = {}) {
  const dir = tempDir("long-tool-");
  const path = join(dir, "buffer.db");
  const key = conversationKeyFor("gem", CH);
  let clock = startMs;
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
      t3.crash.buffer = w.buffer;
      discord.crash.buffer = w.buffer;
      w.bot = makeBot({
        name: "Gem", conversationKey: key, channelId: CH, channelName: "shell-network",
        botUserId: BOT, allowedAuthors: [HUMAN_ID], projectId: "proj-gem",
        modelSelection: { instanceId: "crewGem", model: "gemini-4-neon" },
        ...(longToolInfoMs !== undefined ? { longToolInfoMs } : {}),
        ...(longToolStuckMs !== undefined ? { longToolStuckMs } : {}),
        buffer: w.buffer, t3, discord, log, now, session: () => "s1",
      });
      return w;
    },
    restart() { try { w.buffer.close(); } catch {} return w.start(); },
    setClock: (ms: number) => { clock = ms; },
    tick: (ms: number) => { clock += ms; },
    step: () => w.bot.step(),
    thread: () => w.buffer.kvGet(`${key}:threadId`)!,
    lastRun: () => w.t3.threads.get(w.thread())!.runs.at(-1)!,
  };
  w.start();
  w.bot.initWatermark(clock - 60_000);
  return w;
}

const assertSafeNotice = (text: string) => {
  for (const bad of ["/home/", "/tmp/", "--token", "deploy.sh", "secret", "cmd-", "run:", "thread-"]) {
    assert.ok(!text.includes(bad), `leaked detail "${bad}" in: ${text}`);
  }
  assert.ok(!/<@/.test(text), `notice must carry no mentions: ${text}`);
};

test("2026-12-05 REPLAY (#119): open command at 30+ min posts ⏳ info notice (never 'Stuck, needs help'), deduplicates across restart, clears with ✅ on finish", async () => {
  const w = world({ startMs: Date.UTC(2026, 11, 5, 17, 16, 48) });
  await w.bot.accept(w.discord.userSays("run long build"));
  await w.step(); // batch sent at 17:16:48Z
  const tid = w.thread();
  const th = w.t3.threads.get(tid)!;
  const run = w.lastRun();
  run.startedAt = new Date(w.now()).toISOString();

  // Long-running command starts at 17:18:00Z (with raw title/command that must never leak)
  const toolStart = Date.UTC(2026, 11, 5, 17, 18, 0);
  th.turnItems.push({
    id: "cmd-743",
    type: "command_execution",
    title: "Run /home/u/secret/deploy.sh --token=abc123",
    runId: run.runId,
    status: "running",
    createdAt: new Date(toolStart).toISOString(),
    updatedAt: new Date(toolStart).toISOString(),
  });

  // At 17:46:51Z (batch age = 30m 03s, tool age = 28m 51s): MUST NOT fire "Stuck, needs help" (even on a single-step jump!)
  w.setClock(Date.UTC(2026, 11, 5, 17, 46, 51));
  await w.step();
  assert.equal(w.discord.botPosts().filter((m) => m.content.includes("Stuck, needs help")).length, 0, "no stuck alert at 30m batch age while tool is open");
  assert.equal(w.discord.botPosts().filter((m) => m.content.startsWith("⏳")).length, 0, "no ⏳ notice before tool reaches 30 min");

  // At 17:48:00Z (tool age = 30m 00s): posts ONE ⏳ informational notice
  w.setClock(Date.UTC(2026, 11, 5, 17, 48, 0));
  await w.step();
  const infos = w.discord.botPosts().filter((m) => m.content.startsWith("⏳"));
  assert.equal(infos.length, 1);
  assert.equal(
    infos[0].content,
    "⏳ Gem has been running a command for 30 min (since 17:18 UTC). Newer messages wait behind it.",
  );
  assert.ok(!infos[0].content.includes("needs help"));
  assertSafeNotice(infos[0].content);
  const lastWrite = w.discord.writes.filter((x) => x.kind === "message").at(-1)!;
  assert.deepEqual(lastWrite.payload?.allowed_mentions, { parse: [] });
  assert.equal(w.discord.botPosts().filter((m) => m.content.includes("Stuck, needs help")).length, 0);

  // One notice per episode: stays deduplicated on later steps and across restart
  w.tick(20 * MIN);
  await w.step();
  w.restart();
  w.tick(10 * MIN);
  await w.step();
  assert.equal(w.discord.botPosts().filter((m) => m.content.startsWith("⏳")).length, 1);
  assert.equal(w.discord.botPosts().filter((m) => m.content.includes("Stuck, needs help")).length, 0);

  // Command finishes while run wraps up for 10 s -> ✅ clear replies to ⏳, and NO false generic sent stuck alert fires
  th.turnItems[0].status = "completed";
  th.turnItems[0].updatedAt = new Date(w.now()).toISOString();
  await w.step();
  const clears = w.discord.botPosts().filter((m) => m.content.startsWith("✅"));
  assert.equal(clears.length, 1);
  assert.equal(clears[0].content, "✅ Gem's command finished; the turn is moving again.");
  assert.equal(clears[0].message_reference?.message_id, infos[0].id);
  w.tick(10_000);
  await w.step();
  assert.equal(w.discord.botPosts().filter((m) => m.content.includes("Stuck, needs help")).length, 0, "no false stuck alert while wrapping up after long tool");

  // Run finishes cleanly -> reply is delivered
  w.t3.complete(tid, run.runId, "build succeeded");
  await w.step();
  assert.ok(w.discord.botPosts().some((m) => m.content === "build succeeded"));
});

test("HUNG OPEN ITEM (#119): same open item past 2 h escalates to real '⚠️ Stuck, needs help', clears with ✅ when done", async () => {
  const w = world({ startMs: Date.UTC(2026, 11, 5, 17, 16, 48) });
  await w.bot.accept(w.discord.userSays("run hung script"));
  await w.step();
  const tid = w.thread();
  const th = w.t3.threads.get(tid)!;
  const run = w.lastRun();
  run.startedAt = new Date(w.now()).toISOString();

  const toolStart = Date.UTC(2026, 11, 5, 17, 18, 0);
  th.turnItems.push({
    id: "cmd-hung",
    type: "command_execution",
    title: "Run /tmp/secret-hang",
    runId: run.runId,
    status: "running",
    createdAt: new Date(toolStart).toISOString(),
    updatedAt: new Date(toolStart).toISOString(),
  });

  // 30 min -> ⏳ info notice
  w.setClock(toolStart + DEFAULT_LONG_TOOL_INFO_MS);
  await w.step();
  const info = w.discord.botPosts().filter((m) => m.content.startsWith("⏳"));
  assert.equal(info.length, 1);

  // 1 ms before 2 h -> still no stuck alert
  w.setClock(toolStart + DEFAULT_LONG_TOOL_STUCK_MS - 1_000);
  await w.step();
  assert.equal(w.discord.botPosts().filter((m) => m.content.includes("Stuck, needs help")).length, 0);

  // At 2 h -> real ⚠️ Stuck, needs help replying to the ⏳ info notice, deduplicated across restart
  w.setClock(toolStart + DEFAULT_LONG_TOOL_STUCK_MS);
  await w.step();
  const stuck = w.discord.botPosts().filter((m) => m.content.startsWith("⚠️ Stuck, needs help"));
  assert.equal(stuck.length, 1);
  assert.equal(
    stuck[0].content,
    "⚠️ Stuck, needs help: Gem has been running a command for 2 h (since 17:18 UTC) without finishing. Newer messages for Gem wait behind it.",
  );
  assert.equal(stuck[0].message_reference?.message_id, info[0].id);
  assertSafeNotice(stuck[0].content);

  w.tick(15 * MIN);
  await w.step();
  w.restart();
  await w.step();
  assert.equal(w.discord.botPosts().filter((m) => m.content.startsWith("⚠️ Stuck, needs help")).length, 1, "no duplicate stuck alert");

  // Run finishes -> ✅ clear replies to the ⚠️ Stuck alert
  th.turnItems[0].status = "completed";
  th.turnItems[0].updatedAt = new Date(w.now()).toISOString();
  w.t3.complete(tid, run.runId, "finally done");
  await w.step();
  const clear = w.discord.botPosts().filter((m) => m.content.startsWith("✅"));
  assert.equal(clear.length, 1);
  assert.equal(clear[0].content, "✅ The stuck alert above is over: Gem's turn finished.");
  assert.equal(clear[0].message_reference?.message_id, stuck[0].id);
});

test("CONFIGURABLE LIMIT & TOOL KINDS (#119): custom longToolStuckMs + subagent/mcp_tool_call safe labels + BRIDGE_LONG_TOOL_STUCK_MS validation", async () => {
  const w = world({ startMs: Date.UTC(2026, 11, 5, 10, 0, 0), longToolInfoMs: 20 * MIN, longToolStuckMs: 45 * MIN });
  await w.bot.accept(w.discord.userSays("delegate work"));
  await w.step();
  const tid = w.thread();
  const th = w.t3.threads.get(tid)!;
  const run = w.lastRun();
  run.startedAt = new Date(w.now()).toISOString();

  th.turnItems.push({
    id: "sub-1",
    type: "subagent",
    title: "Private Secret Role Name /home/u/foo",
    runId: run.runId,
    status: "running",
    createdAt: new Date(w.now()).toISOString(),
    updatedAt: new Date(w.now()).toISOString(),
  });

  w.tick(20 * MIN);
  await w.step();
  const infos = w.discord.botPosts().filter((m) => m.content.startsWith("⏳"));
  assert.equal(infos.length, 1);
  assert.equal(infos[0].content, "⏳ Gem has been running a subagent for 20 min (since 10:00 UTC). Newer messages wait behind it.");
  assertSafeNotice(infos[0].content);

  w.tick(25 * MIN);
  await w.step();
  const stuck = w.discord.botPosts().filter((m) => m.content.startsWith("⚠️ Stuck, needs help"));
  assert.equal(stuck.length, 1);
  assert.equal(stuck[0].content, "⚠️ Stuck, needs help: Gem has been running a subagent for 45 min (since 10:00 UTC) without finishing. Newer messages for Gem wait behind it.");

  // bridgeConfig validation for BRIDGE_LONG_TOOL_STUCK_MS
  const dir = tempDir("cfg-lt-");
  const crewFile = join(dir, "crew.json");
  writeFileSync(crewFile, JSON.stringify([{ key: "gem", name: "Gem", id: "111", instanceId: "i", model: "m" }]));
  assert.equal(bridgeConfig({ BRIDGE_CREW_FILE: crewFile, BRIDGE_BOT: "gem" }).longToolStuckMs, 2 * HOUR);
  assert.equal(bridgeConfig({ BRIDGE_CREW_FILE: crewFile, BRIDGE_BOT: "gem", BRIDGE_LONG_TOOL_STUCK_MS: "5400000" }).longToolStuckMs, 90 * MIN);
  for (const bad of ["0", "-100", "abc", "1.5"]) {
    assert.throws(() => bridgeConfig({ BRIDGE_CREW_FILE: crewFile, BRIDGE_BOT: "gem", BRIDGE_LONG_TOOL_STUCK_MS: bad }), /BRIDGE_LONG_TOOL_STUCK_MS/);
  }
});

test("NO LIVE RUN & SILENT TURN (#119): queued/no-live-run sent batch still alerts at 30 min; 5-min silent turn alert behaves as before", async () => {
  // 1. Sent batch whose run is queued (not live) -> real 30-min stuck alert fires unchanged
  const w1 = world({ startMs: Date.UTC(2026, 11, 5, 12, 0, 0) });
  await w1.bot.accept(w1.discord.userSays("queued work"));
  await w1.step();
  const th1 = w1.t3.threads.get(w1.thread())!;
  th1.runs[0].status = "queued";
  th1.queue.push({ queuedRunId: th1.runs[0].runId, text: th1.runs[0].text, truncated: false });
  th1.turnItems.push({
    id: "cmd-queued",
    type: "command_execution",
    runId: th1.runs[0].runId,
    status: "running",
    createdAt: new Date(w1.now()).toISOString(),
  });
  // Pure check: queued run is not live
  assert.equal(findOpenToolItem({ runs: [{ id: th1.runs[0].runId, status: "queued" }], turnItems: th1.turnItems }, th1.runs[0].runId, w1.now()), null);

  w1.tick(30 * MIN);
  await w1.step();
  const stuck1 = w1.discord.botPosts().filter((m) => m.content.startsWith("⚠️ Stuck, needs help"));
  assert.equal(stuck1.length, 1, "queued sent batch with no live run alerts at 30 min");
  assert.match(stuck1[0].content, /it has been sent for 30 min/);
  assert.equal(w1.discord.botPosts().filter((m) => m.content.startsWith("⏳")).length, 0);

  // 2. Live run with nothing open still triggers 5-min silent-turn alert as before
  const w2 = world({ startMs: Date.UTC(2026, 11, 5, 13, 0, 0) });
  await w2.bot.accept(w2.discord.userSays("silent work"));
  await w2.step();
  const run2 = w2.lastRun();
  run2.startedAt = new Date(w2.now()).toISOString();

  w2.tick(DEFAULT_SILENT_TURN_ALERT_MS);
  await w2.step();
  const silent = w2.discord.botPosts().filter((m) => m.content.startsWith("⚠️ Gem has been silent"));
  assert.equal(silent.length, 1);
  assert.equal(silent[0].content, "⚠️ Gem has been silent for 5 min with nothing running.");
});

test("CRASH RECOVERY (#119): unsent queued ⏳ notice is withdrawn after restart if the tool finished while down", async () => {
  const w = world({ startMs: Date.UTC(2026, 11, 5, 14, 0, 0) });
  await w.bot.accept(w.discord.userSays("crash during notice"));
  await w.step();
  const tid = w.thread();
  const th = w.t3.threads.get(tid)!;
  const run = w.lastRun();
  run.startedAt = new Date(w.now()).toISOString();

  const toolStart = w.now();
  th.turnItems.push({
    id: "cmd-crash",
    type: "command_execution",
    runId: run.runId,
    status: "running",
    createdAt: new Date(toolStart).toISOString(),
    updatedAt: new Date(toolStart).toISOString(),
  });

  // Crash right before posting the queued ⏳ notice
  w.tick(DEFAULT_LONG_TOOL_INFO_MS);
  w.discord.crash.post = "before";
  await assert.rejects(w.step(), /CRASH at post/);
  assert.equal(w.discord.botPosts().filter((m) => m.content.startsWith("⏳")).length, 0);

  // Tool completes while bridge is down
  th.turnItems[0].status = "completed";
  th.turnItems[0].updatedAt = new Date(w.now() + 5_000).toISOString();
  w.t3.complete(tid, run.runId, "done while down");
  w.restart();
  await w.step();

  assert.equal(w.discord.botPosts().filter((m) => m.content.startsWith("⏳")).length, 0, "stale ⏳ notice withdrawn");
  assert.equal(w.discord.botPosts().filter((m) => m.content.startsWith("✅")).length, 0, "no clear for withdrawn notice");
  assert.ok(w.discord.botPosts().some((m) => m.content === "done while down"));
});
