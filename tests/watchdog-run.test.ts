// Watchdog actions against a scripted t3: node --test tests/watchdog-run.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { memoryLog } from "../lib/log.ts";
import { makeWatchdog } from "../lib/watchdog-run.ts";
import type { SnapshotRun } from "../lib/watchdog.ts";
import { openTempBuffer, tempDir } from "./tmp.ts";

const MIN = 60_000;
const GEM = "thread-gem", HERMES = "thread-hermes", OTHER = "thread-other";

function world() {
  let clock = 1_000_000;
  const store = openTempBuffer(join(tempDir("wd-"), "b.db"), { now: () => clock }); // one clock for both
  store.kvSet("gem:threadId", GEM);
  store.kvSet("hermes:threadId", HERMES);
  const t = {
    runs: new Map<string, SnapshotRun[]>([[GEM, []], [HERMES, []], [OTHER, []]]),
    resumes: [] as { threadId: string; commandId: string }[],
    reads: [] as string[],
    onRead: (_id: string) => {},
  };
  const log = memoryLog();
  let ids = 0;
  const start = () => makeWatchdog({
    store, log, now: () => clock, newId: () => `cmd-${++ids}`,
    async readRuns(id) {
      t.reads.push(id);
      t.onRead(id);
      return t.runs.get(id)!.map((r) => ({ ...r }));
    },
    async resumeQueue(threadId, commandId) { t.resumes.push({ threadId, commandId }); },
  });
  let wd = start();
  const tick = async (ms = MIN) => { clock += ms; return wd.tick(); };
  const change = (id?: string) => wd.onChange(id);
  const restart = () => { wd = start(); };
  return { store, t, tick, change, restart, notices: () => [...store.pendingNotices("gem"), ...store.pendingNotices("hermes")].sort((a, b) => a.id - b.id).map((n) => n.text) };
}
const held = (): SnapshotRun[] => [
  { id: "r1", ordinal: 1, status: "failed", providerInstanceId: "claudeI" },
  { id: "r2", ordinal: 2, status: "queued", providerInstanceId: "claudeI", queueHeld: true },
];

test("held-queue on a bot thread: confirmed over two snapshots, then one queue.resume with a recorded command id", async () => {
  const w = world();
  w.t.runs.set(GEM, held());
  await w.tick(0); // first snapshot
  assert.equal(w.t.resumes.length, 0);
  await w.tick(30_000);
  assert.equal(w.t.resumes.length, 0, "below the grace time: not confirmed yet");
  const r = await w.tick(30_000);
  assert.deepEqual(r.outcomes, ["resumed"]);
  assert.deepEqual(w.t.resumes, [{ threadId: GEM, commandId: "cmd-1" }]);
});

test("NEG held-queue: not on a bot thread (a stress-test thread's held EXTRA), nor held without the explicit flag -> nothing", async () => {
  const w = world();
  w.t.runs.set(OTHER, held());
  w.t.runs.set(GEM, [{ id: "r2", ordinal: 2, status: "queued", providerInstanceId: "claudeI" }]);
  await w.tick(0); await w.tick(); await w.tick();
  assert.equal(w.t.resumes.length, 0);
});

test("held-queue: still held -> retried after resumeRetryMs, at most 3 times, then one notice for a person", async () => {
  const w = world();
  w.t.runs.set(GEM, held());
  await w.tick(0);
  for (let i = 0; i < 12; i++) await w.tick();
  assert.equal(w.t.resumes.length, 3);
  assert.deepEqual(new Set(w.t.resumes.map((r) => r.commandId)).size, 3, "a new command id per attempt");
  const n = w.notices();
  assert.equal(n.length, 1);
  assert.match(n[0], /^⚠️ Watchdog needs help: Gem's queue in t3 stays held after 3 releases/);
  assert.ok(!/thread|run|r2|cmd/.test(n[0]), "no ids in the text");
});

test("held-queue: resumes are spaced resumeRetryMs apart (no second resume one minute after the first)", async () => {
  const w = world();
  w.t.runs.set(GEM, held());
  await w.tick(0);
  await w.tick();            // confirmed: resume 1
  await w.tick();            // +1 min, still held: too early
  assert.equal(w.t.resumes.length, 1);
  await w.tick();            // +2 min: resume 2
  assert.equal(w.t.resumes.length, 2);
});

test("idle: each distinct binding gets one fallback read per ten ticks, staggered across ticks", async () => {
  const w = world();
  for (let i = 0; i < 27; i++) {
    w.store.kvSet(`bot.${i}:threadId`, `thread-${i}`);
    w.t.runs.set(`thread-${i}`, []);
  }
  w.store.kvSet("alias:threadId", GEM);
  await w.tick(0);
  const initial = w.t.reads.splice(0);
  assert.equal(initial.length, 29);
  for (let i = 0; i < 10; i++) {
    const before = w.t.reads.length;
    await w.tick(30_000);
    assert.ok(w.t.reads.length - before <= 3);
  }
  assert.deepEqual(w.t.reads.sort(), initial.sort());
  assert.equal(w.t.resumes.length, 0);
});

test("updates coalesce and a hold behind a newer success gets its own full grace period", async () => {
  const w = world();
  await w.tick(0);
  await w.tick(30_000);
  w.t.reads.length = 0;
  w.t.runs.set(GEM, [...held(), { id: "newer", ordinal: 3, status: "completed" }]);
  w.change(OTHER);
  w.change(GEM);
  w.change(GEM);
  await w.tick(30_000);
  assert.deepEqual(w.t.reads, [GEM]);
  await w.tick(30_000);
  assert.equal(w.t.resumes.length, 0);
  await w.tick(30_000);
  assert.deepEqual(w.t.resumes.map((r) => r.threadId), [GEM]);
  w.t.runs.set(GEM, []);
  await w.tick(30_000);
  w.t.reads.length = 0;
  await w.tick(30_000);
  assert.deepEqual(w.t.reads, [], "a released queue returns to idle");
});

test("missed update just after a scan: discover by tick 10 and resume by tick 12 at defaults", async () => {
  const w = world();
  await w.tick(0);
  w.t.runs.set(GEM, held());
  w.t.reads.length = 0;
  for (let i = 1; i < 10; i++) await w.tick(30_000);
  assert.ok(!w.t.reads.includes(GEM));
  await w.tick(30_000);
  assert.ok(w.t.reads.includes(GEM));
  await w.tick(30_000);
  assert.equal(w.t.resumes.length, 0);
  await w.tick(30_000);
  assert.deepEqual(w.t.resumes.map((r) => r.threadId), [GEM]);
});

test("reconnect scans every binding and recovers a hold missed during the disconnect", async () => {
  const w = world();
  await w.tick(0);
  w.t.runs.set(GEM, held());
  w.change();
  w.t.reads.length = 0;
  await w.tick(30_000);
  assert.deepEqual(w.t.reads, [GEM, HERMES]);
  assert.equal(w.t.resumes.length, 0);
  await w.tick(MIN);
  assert.deepEqual(w.t.resumes.map((r) => r.threadId), [GEM]);
});

test("restart requires two fresh observations of an existing hold and preserves retry spacing", async () => {
  const w = world();
  w.t.runs.set(GEM, held());
  await w.tick(0);
  w.restart();
  await w.tick(MIN);
  assert.equal(w.t.resumes.length, 0);
  await w.tick(MIN);
  assert.equal(w.t.resumes.length, 1);
  w.restart();
  await w.tick(0);
  await w.tick(MIN);
  assert.equal(w.t.resumes.length, 1, "retry spacing survives restart");
});

test("an update during confirmation invalidates a stale hold before recovery", async () => {
  const w = world();
  w.t.runs.set(GEM, held());
  await w.tick(0);
  w.t.onRead = (id) => { if (id === GEM) w.change(GEM); };
  await w.tick(MIN);
  w.t.onRead = () => {};
  w.t.runs.set(GEM, []);
  await w.tick(30_000);
  assert.equal(w.t.resumes.length, 0);
});

test("healthy queued work stays watched, and a different hold restarts confirmation", async () => {
  const w = world();
  w.t.runs.set(GEM, [{ id: "r2", status: "queued" }]);
  await w.tick(0);
  await w.tick(MIN);
  w.t.runs.set(GEM, held());
  await w.tick(30_000);
  w.t.runs.set(GEM, [{ id: "replacement", status: "queued", queueHeld: true }]);
  await w.tick(30_000);
  await w.tick(30_000);
  assert.equal(w.t.resumes.length, 0);
  await w.tick(30_000);
  assert.equal(w.t.resumes.length, 1);
});

test("a failed projection retries without starving other bindings, and an in-flight update survives", async () => {
  const w = world();
  w.t.runs.set(HERMES, held());
  w.t.onRead = (id) => { if (id === GEM) throw new Error("offline"); };
  await w.tick(0);
  await w.tick(MIN);
  assert.deepEqual(w.t.resumes.map((r) => r.threadId), [HERMES]);
  w.t.onRead = (id) => { if (id === GEM) w.change(GEM); };
  await w.tick(30_000);
  w.t.onRead = () => {};
  w.t.runs.set(GEM, held());
  await w.tick(30_000);
  assert.equal(w.t.reads.filter((id) => id === GEM).length, 4);
});

test("a binding replaced during confirmation cannot resume the old thread or reuse its evidence", async () => {
  const w = world();
  w.t.runs.set(GEM, held());
  w.t.runs.set(OTHER, held());
  await w.tick(0);
  w.t.onRead = (id) => { if (id === GEM) w.store.kvSet("gem:threadId", OTHER); };
  await w.tick(MIN);
  await w.tick(MIN);
  assert.equal(w.t.resumes.length, 0);
  await w.tick(MIN);
  assert.deepEqual(w.t.resumes.map((r) => r.threadId), [OTHER]);
});
