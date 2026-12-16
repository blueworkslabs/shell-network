// Watchdog detection: node --test tests/watchdog.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { detect, observe } from "../lib/watchdog.ts";

const runs = [
  { id: "k1", ordinal: 1, status: "failed", providerInstanceId: "claudeAgent" },
  { id: "k2", ordinal: 2, status: "queued", providerInstanceId: "claudeAgent", queueHeld: true },
];

test("NEG debounce: snapshots closer than grace, or a condition that cleared in between -> nothing", () => {
  const first = observe("tk", runs, 0);
  const early = detect(first, observe("tk", runs, 59_999));
  assert.equal(early.confirmed, undefined);
  assert.equal(early.pending, first);
  const released = observe("tk", [runs[0], { ...runs[1], status: "completed", queueHeld: false }], 60_000);
  assert.deepEqual(detect(first, released), { pending: undefined });
  assert.ok(detect(first, observe("tk", runs, 60_000)).confirmed);
});

test("held-queue (stress-test run 3): a later message started and completed while the held one stayed held -> still reported", () => {
  const overtaken = [...runs, { id: "k3", ordinal: 3, status: "completed", providerInstanceId: "claudeAgent" }];
  const result = detect(observe("tk", overtaken, 0), observe("tk", overtaken, 60_000));
  assert.deepEqual(result.confirmed, { kind: "held-queue", threadId: "tk", heldRunIds: ["k2"], failedRunId: "k1" });
  assert.ok(detect(observe("tk", [runs[1]], 0), observe("tk", [runs[1]], 60_000)).confirmed, "the flag alone is authoritative");
});
