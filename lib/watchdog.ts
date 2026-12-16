// Watchdog detection only (no actions). Each thread has its own observation clock.
// Finding (from the t3 stress test's kill runs, upstream pingdotgg/t3code#22423):
//   held-queue     — at least one queued run carries queueHeld: true (explicit flag only), whatever ran after it:
//                    in stress-test run 3 a later message started and COMPLETED while the held one stayed held, so "latest run
//                    failed" would miss it. Reports the failed/interrupted run that caused the hold if visible.
//                    Needs queue.resume.
// A finding is reported only when the same condition holds in BOTH snapshots (prev, cur) and they are at least
// graceMs apart, so one racy snapshot (a run just finishing) never triggers an action.
export interface SnapshotRun { id: string; status: string; providerInstanceId?: string; queueHeld?: boolean; ordinal?: number }
export type Finding = { kind: "held-queue"; threadId: string; failedRunId: string | null; heldRunIds: string[] };
export interface Observation { at: number; finding: Finding }

const ENDED_BAD = new Set(["failed", "interrupted", "cancelled"]);

// Keep only the evidence needed for confirmation, never a cached projection.
export function observe(threadId: string, runs: SnapshotRun[], at: number): Observation | undefined {
  const held = runs.filter((r) => r.status === "queued" && r.queueHeld === true);
  if (!held.length) return;
  held.sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
  const firstHeld = held[0].ordinal ?? Infinity;
  const cause = runs.filter((r) => ENDED_BAD.has(r.status) && (r.ordinal ?? 0) < firstHeld)
    .sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0)).at(-1);
  return { at, finding: { kind: "held-queue", threadId, failedRunId: cause?.id ?? null, heldRunIds: held.map((r) => r.id) } };
}

// An intermediate matching read must not restart the grace period. A changed or cleared hold must.
export function detect(prev: Observation | undefined, cur: Observation | undefined, graceMs = 60_000):
  { pending: Observation | undefined; confirmed?: Finding } {
  if (!prev || !cur || prev.finding.threadId !== cur.finding.threadId) return { pending: cur };
  const before = prev.finding.heldRunIds;
  const after = cur.finding.heldRunIds;
  if (before.length !== after.length || before.some((id, i) => id !== after[i])) return { pending: cur };
  if (cur.at - prev.at < graceMs) return { pending: prev };
  return { pending: cur, confirmed: cur.finding };
}
