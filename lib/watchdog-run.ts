// Watchdog actions. Detection stays in lib/watchdog.ts (two snapshots >= graceMs apart); this acts on findings
// for the bots' own threads only (kv `<conversation>:threadId`, one per bot and channel; other threads are never touched):
//   held-queue   -> `queue.resume` for that thread (operate grant, lib/operate.ts), at most `maxResumes` times per
//                   finding, `resumeRetryMs` apart; then a notice for a person.
// t3 settles a run whose Codex app-server died by itself since 0.1.11 (pingdotgg/t3code#22422), so the watchdog no
// longer restarts t3.
// Every action is recorded before it is taken (watchdog_action), results after. Notices go into the bridge DB and are
// posted by the bridge (the watchdog has no Discord access). No ids or paths in notice texts.
import { detect, observe, type Finding, type Observation, type SnapshotRun } from "./watchdog.ts";
import { errText } from "./log.ts";
import type { Buffer } from "./buffer.ts";
import type { Log } from "./types.ts";

export interface WatchdogDeps {
  readRuns(threadId: string): Promise<SnapshotRun[]>;
  resumeQueue(threadId: string, commandId: string): Promise<unknown>;
  store: Buffer;
  log: Log;
  now?: () => number;
  newId?: () => string;
  graceMs?: number;
  resumeRetryMs?: number;
  maxResumes?: number;
}
// bot = a conversation key (`<bot>.<channel id>`, lib/bots.ts): the notice names the bot only
const label = (bot: string) => bot.charAt(0).toUpperCase() + bot.split(".")[0].slice(1);

// Stable slots spread the fallback work even when bindings are added or removed.
const FALLBACK_TICKS = 10;
interface WatchedThread {
  bot: string;
  slot: number;
  dirty: boolean;
  hold?: Observation;
}

export function makeWatchdog({ readRuns, resumeQueue, store, log, now = () => Date.now(), newId = () => crypto.randomUUID(),
  graceMs = 60_000, resumeRetryMs = 2 * 60_000, maxResumes = 3 }: WatchdogDeps) {
  const watched = new Map<string, WatchedThread>();
  let slot = 0, nextSlot = 0;
  const keyOf = (f: Finding) => `held-queue:${f.threadId}:${f.heldRunIds.join(",")}`;

  // The shell stream is a hint only. Its catch-up marker invalidates all bindings after a disconnect.
  function onChange(threadId?: string) {
    if (threadId === undefined) {
      for (const state of watched.values()) state.dirty = true;
    } else {
      const state = watched.get(threadId);
      if (state) state.dirty = true;
    }
  }

  async function onHeld(f: Finding, bot: string): Promise<string> {
    const key = keyOf(f);
    const done = store.actions("queue-resume").filter((a) => a.finding_key === key);
    if (done.length >= maxResumes) {
      store.addNotice(`resume-failed:${key}`, `⚠️ Watchdog needs help: ${label(bot)}'s queue in t3 stays held after ${maxResumes} releases. Newer messages for ${label(bot)} wait behind it.`, bot);
      return "resume-exhausted";
    }
    const last = done.at(-1);
    if (last && now() - last.at < resumeRetryMs) return "resume-wait";
    const commandId = newId();
    const id = store.recordAction({ kind: "queue-resume", findingKey: key, threadId: f.threadId, commandId });
    try {
      await resumeQueue(f.threadId, commandId);
      store.finishAction(id, "ok");
      log.emit("watchdog.resumed", { thread: f.threadId, heldRunIds: f.heldRunIds, attempt: done.length + 1 });
      return "resumed";
    } catch (e) {
      store.finishAction(id, errText(e));
      log.emit("watchdog.resume_failed", { thread: f.threadId, error: errText(e) });
      return "resume-failed";
    }
  }

  async function check(threadId: string, state: WatchedThread): Promise<Finding | undefined> {
    // Clear before awaiting so a change during the read schedules another check.
    state.dirty = false;
    let runs: SnapshotRun[];
    try {
      runs = await readRuns(threadId);
    } catch (e) {
      state.dirty = true;
      log.emit("watchdog.read_failed", { thread: threadId, error: errText(e) });
      return;
    }
    if (store.kvGet(`${state.bot}:threadId`) !== threadId) {
      watched.delete(threadId);
      return;
    }
    // A newer hint may mean this projection predates a release. Recheck before acting on a hold.
    const changedDuringRead = state.dirty;
    state.dirty ||= runs.some((r) => r.status === "queued");
    const { pending, confirmed } = detect(state.hold, observe(threadId, runs, now()), graceMs);
    if (confirmed && changedDuringRead) return;
    state.hold = pending;
    return confirmed;
  }

  async function tick(): Promise<{ findings: Finding[]; outcomes: string[] }> {
    const bindings = new Map(store.botThreads().map(({ threadId, bot }) => [threadId, bot]));
    for (const [id, state] of watched) {
      if (bindings.get(id) !== state.bot) watched.delete(id);
    }
    for (const [id, bot] of bindings) {
      if (!watched.has(id)) watched.set(id, { bot, dirty: true, slot: nextSlot++ % FALLBACK_TICKS });
    }
    const findings: Finding[] = [];
    const outcomes: string[] = [];
    for (const [id, state] of watched) {
      if (!state.dirty && state.slot !== slot) continue;
      const finding = await check(id, state);
      if (!finding) continue;
      findings.push(finding);
      outcomes.push(await onHeld(finding, state.bot));
    }
    slot = (slot + 1) % FALLBACK_TICKS;
    if (findings.length) log.emit("watchdog.tick", { findings: findings.map(keyOf), outcomes });
    return { findings, outcomes };
  }
  return { tick, onChange, hasThread: (id: string) => watched.has(id) };
}
