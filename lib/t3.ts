// t3 adapter for the bridge: the calls makeBot() needs, over the vendored MCP client (write path) and the read-only
// WS projection (read path). No retries here: a failed call throws and the next step() reconciles from t3's state.
// A transport failure (t3 restarting, MCP session gone) re-initializes the MCP session once, so the next step runs
// on a fresh session; the failed call itself is never replayed (a send is retried only through reconcile, with the
// same clientRequestId).
import { isTransportError } from "./vendor/mcp.mjs";
import { allowlistedMcp } from "./allowlist.ts";
import { threadProjection } from "./vendor/push.mjs";
import { errText } from "./log.ts";
import type { AllowlistPolicy, McpLike } from "./allowlist.ts";
import type { ApprovalDecision, Log, ModelSelection, Projection, QueueList, ReadItem, T3Port, ThreadListItem, ThreadRead } from "./types.ts";

const TERMINAL_RUN_STATUS = new Set(["completed", "failed", "cancelled", "interrupted", "rolled_back"]);
const HEAD_READ_MAX_CHARS = 200;

interface ThreadReadCache {
  threadId: string;
  byPos: Map<number, ReadItem>;
  safePosition: number;
  maxPosition: number;
  itemCount: number | null;
}

const hasValidPosition = (it: ReadItem): it is ReadItem & { position: number } =>
  typeof it.position === "number" && Number.isInteger(it.position) && it.position >= 0;

function computeSafePosition(head: ThreadRead, byPos: Map<number, ReadItem>, maxPosition: number): number {
  const recentRuns = head.recentRuns ?? [];
  const activeRunIds = new Set<string>();
  const terminalRunIds = new Set<string>();
  const knownRunIds = new Set<string>();
  if (typeof head.thread?.activeRunId === "string" && head.thread.activeRunId) activeRunIds.add(head.thread.activeRunId);
  for (const r of recentRuns) {
    knownRunIds.add(r.runId);
    if (TERMINAL_RUN_STATUS.has(r.status)) terminalRunIds.add(r.runId);
    else activeRunIds.add(r.runId);
  }
  const hasActive = activeRunIds.size > 0;
  let earliestMutable: number | null = null;
  for (const [pos, it] of byPos) {
    let mutable = false;
    if (typeof it.runId === "string" && it.runId) {
      if (activeRunIds.has(it.runId)) mutable = true;
      else if (terminalRunIds.has(it.runId) || knownRunIds.size > 0) mutable = false;
      else mutable = typeof it.status === "string" && it.status.length > 0 && !TERMINAL_RUN_STATUS.has(it.status);
    } else {
      mutable = hasActive || (knownRunIds.size === 0 && typeof it.status === "string" && it.status.length > 0 && !TERMINAL_RUN_STATUS.has(it.status));
    }
    if (mutable && (earliestMutable === null || pos < earliestMutable)) earliestMutable = pos;
  }
  return earliestMutable !== null ? Math.max(-1, earliestMutable - 1) : maxPosition;
}

function pruneReadCache(head: ThreadRead, byPos: Map<number, ReadItem>, safePosition: number): void {
  const recentRuns = head.recentRuns ?? [];
  if (!recentRuns.length) return;
  const recentRunIds = new Set(recentRuns.map((r) => r.runId));
  for (const [pos, it] of byPos) {
    if (pos > safePosition) continue;
    if (typeof it.runId === "string" && it.runId && !recentRunIds.has(it.runId)) byPos.delete(pos);
  }
}

const sortedCachedItems = (byPos: Map<number, ReadItem>): ReadItem[] =>
  [...byPos.entries()].sort((a, b) => a[0] - b[0]).map(([, it]) => it);

// policy: { projectId, instanceId, boundThread } for the MCP allowlist (lib/allowlist.ts); required, so no adapter
// exists without it. The raw client is not used anywhere else in here.
export function t3Adapter({ mcp: rawMcp, policy, log, projectionTokenPath, projection = threadProjection, approval }: {
  mcp: McpLike; policy: AllowlistPolicy; log: Log; projectionTokenPath?: string; projection?: (log: Log, threadId: string, opts: { tokenPath?: string }) => Promise<Projection>;
  approval?: { respondApproval(args: { threadId: string; requestId: string; decision: ApprovalDecision; commandId: string }): Promise<{ sequence: number }> };
}): T3Port {
  const mcp = allowlistedMcp(rawMcp, policy, log);
  let readCache: ThreadReadCache | null = null;
  const call = async (name: string, args: Record<string, unknown>, label: string): Promise<any> => {
    const sid = mcp.sessionId;
    try {
      return await mcp.call(name, args, { thread: (args.threadId as string | undefined) ?? null, label });
    } catch (e) {
      if (isTransportError(e)) {
        // an archive read's error may quote the conversation (an HTTP answer body): a fixed text for those
        const quiet = label === "bridge-archive-read" || label === "bridge-schedule-list";
        log.emit("bridge.mcp_reconnect", { tool: name, error: quiet ? (label === "bridge-archive-read" ? "[archive read failed]" : "[schedule list failed]") : errText(e) });
        await mcp.reconnect(sid).catch((r) => log.emit("mcp.reconnect_failed", { tool: name, error: quiet ? "[reconnect failed]" : errText(r) }));
      }
      throw e;
    }
  };
  return {
    async listStandingJobs() {
      const result = await call("list_scheduled_tasks", { projectId: policy.projectId }, "bridge-schedule-list")
        .catch(() => { throw new Error("schedule list failed"); });
      const tasks: unknown = result?.tasks;
      if (!Array.isArray(tasks)) throw new Error("invalid schedule list");
      const seen = new Set<string>();
      return tasks.map((task) => {
        if (task?.projectId !== policy.projectId || typeof task.scheduledTaskId !== "string" || !task.scheduledTaskId ||
          (task.boundThreadId !== null && typeof task.boundThreadId !== "string") || typeof task.enabled !== "boolean" ||
          seen.has(task.scheduledTaskId)) throw new Error("invalid schedule list");
        seen.add(task.scheduledTaskId);
        return { scheduledTaskId: task.scheduledTaskId, boundThreadId: task.boundThreadId, enabled: task.enabled };
      });
    },
    // No message: the thread is created idle and every input goes through the buffer as a queued send.
    launch: ({ projectId, title, modelSelection }: { projectId: string; title: string; modelSelection: ModelSelection }) => call("t3_thread_launch", { projectId, title, modelSelection }, "bridge-launch"),
    // Candidate threads for `title` as t3 lists them (titleContains is a case-insensitive substring filter), active
    // and settled, all pages. Raw list items: makeBot() validates their shape and applies the exact match.
    async findThreads({ projectId, title }: { projectId: string; title: string }): Promise<ThreadListItem[]> {
      const out: ThreadListItem[] = [];
      let cursor: number | null = null;
      do {
        const page: { threads?: ThreadListItem[]; nextCursor?: number | null } = await call("t3_thread_list", { projectId, titleContains: title, includeSubagents: false, limit: 100, ...(cursor === null ? {} : { cursor }) }, "bridge-find-thread");
        if (!Array.isArray(page?.threads)) throw new Error("t3_thread_list: no threads array");
        out.push(...page.threads!);
        cursor = page.nextCursor ?? null;
      } while (cursor !== null);
      return out;
    },
    // Incremental activity read (#113): keeps a bounded cache of recentRuns' items and a safe cursor past all
    // terminal runs, so steady-state and in-flight steps only fetch new or mutable tail items instead of paging the
    // full thread history. If a run transitions from active to terminal between read pages, refreshes that run's
    // earlier items before exposing it as terminal or advancing the cursor. Falls back to a full read on restart,
    // thread switch, or any pagination/count inconsistency.
    async read(threadId: string): Promise<ThreadRead> {
      const activeRunsOf = (page: ThreadRead): Set<string> => {
        const active = new Set<string>();
        if (typeof page.thread?.activeRunId === "string" && page.thread.activeRunId) active.add(page.thread.activeRunId);
        for (const r of page.recentRuns ?? []) {
          if (!TERMINAL_RUN_STATUS.has(r.status)) active.add(r.runId);
        }
        return active;
      };
      const isTerminalIn = (page: ThreadRead, runId: string): boolean => {
        if (page.thread?.activeRunId === runId) return false;
        const r = (page.recentRuns ?? []).find((x) => x.runId === runId);
        return Boolean(r && TERMINAL_RUN_STATUS.has(r.status));
      };
      const readPages = async (startAfter: number): Promise<{ head: ThreadRead; fetched: ReadItem[]; refreshFrom: number | null }> => {
        const fetched: ReadItem[] = [];
        let head: ThreadRead | undefined;
        let afterPosition = startAfter;
        const activeOnEarlierPage = new Set<string>();
        const earlierRunMinPos = new Map<string, number | null>();
        const recordEarlierRun = (runId: string, pos: number | null) => {
          const prevMin = earlierRunMinPos.get(runId);
          if (prevMin === undefined) earlierRunMinPos.set(runId, pos);
          else if (pos === null || prevMin === null) earlierRunMinPos.set(runId, null);
          else if (pos < prevMin) earlierRunMinPos.set(runId, pos);
        };
        for (;;) {
          const page: ThreadRead = await call("t3_thread_read", {
            threadId, view: "activity", limit: 100, runLimit: 50, maxCharsPerItem: 50_000, afterPosition,
          }, "bridge-read");
          head = head
            ? { ...head, ...page, thread: page.thread ?? head.thread, recentRuns: page.recentRuns ?? head.recentRuns }
            : page;
          const pageItems = page.items ?? [];
          fetched.push(...pageItems);
          if (!page.hasMore) break;
          for (const runId of activeRunsOf(page)) activeOnEarlierPage.add(runId);
          for (const it of pageItems) {
            if (typeof it.runId !== "string" || !it.runId) continue;
            recordEarlierRun(it.runId, hasValidPosition(it) ? it.position : null);
            if (!isTerminalIn(page, it.runId) && typeof it.status === "string" && it.status.length > 0 && !TERMINAL_RUN_STATUS.has(it.status)) {
              activeOnEarlierPage.add(it.runId);
            }
          }
          if (typeof page.nextPosition !== "number" || page.nextPosition <= afterPosition) {
            throw new Error("t3_thread_read: pagination did not advance");
          }
          afterPosition = page.nextPosition;
        }
        let refreshFrom: number | null = null;
        for (const runId of activeOnEarlierPage) {
          if (!isTerminalIn(head, runId) || !earlierRunMinPos.has(runId)) continue;
          const minPos = earlierRunMinPos.get(runId)!;
          const target = minPos === null ? -1 : Math.max(-1, minPos - 1);
          if (refreshFrom === null || target < refreshFrom) refreshFrom = target;
        }
        return { head, fetched, refreshFrom };
      };
      const readConsistentPages = async (startAfter: number): Promise<{ head: ThreadRead; fetched: ReadItem[] }> => {
        let { head, fetched, refreshFrom } = await readPages(startAfter);
        for (let pass = 0; refreshFrom !== null && pass < 3; pass++) {
          const target = refreshFrom;
          const refreshed = await readPages(target);
          head = refreshed.head;
          if (target === -1 || !fetched.every(hasValidPosition) || !refreshed.fetched.every(hasValidPosition)) {
            fetched = refreshed.fetched;
          } else {
            fetched = [
              ...fetched.filter((it) => (it as ReadItem & { position: number }).position <= target),
              ...refreshed.fetched,
            ];
          }
          refreshFrom = refreshed.refreshFrom;
        }
        if (refreshFrom !== null) throw new Error("t3_thread_read: run completed mid-pagination");
        return { head, fetched };
      };
      const readFull = async (): Promise<ThreadRead> => {
        const { head, fetched } = await readConsistentPages(-1);
        if (fetched.length > 0 && !fetched.every(hasValidPosition)) {
          // Response omits per-item positions (e.g. minimal mock): return items as-is without incremental caching.
          readCache = null;
          return { ...head, items: fetched };
        }
        const byPos = new Map<number, ReadItem>();
        let maxPosition = -1;
        for (const it of fetched) {
          const pos = (it as ReadItem & { position: number }).position;
          byPos.set(pos, it);
          if (pos > maxPosition) maxPosition = pos;
        }
        const itemCount = typeof head.thread?.itemCount === "number" && Number.isInteger(head.thread.itemCount) ? head.thread.itemCount : null;
        const safePosition = computeSafePosition(head, byPos, maxPosition);
        pruneReadCache(head, byPos, safePosition);
        readCache = { threadId, byPos, safePosition, maxPosition, itemCount };
        return { ...head, items: sortedCachedItems(byPos) };
      };
      const prev = readCache;
      if (!prev || prev.threadId !== threadId) return readFull();
      let head: ThreadRead, fetched: ReadItem[];
      try {
        ({ head, fetched } = await readConsistentPages(prev.safePosition));
      } catch (e) {
        if (e instanceof Error && e.message === "t3_thread_read: pagination did not advance") {
          readCache = null;
          return readFull();
        }
        throw e;
      }
      const itemCount = typeof head.thread?.itemCount === "number" && Number.isInteger(head.thread.itemCount) ? head.thread.itemCount : null;
      const inconsistent = (itemCount !== null && prev.itemCount !== null && itemCount < prev.itemCount)
        || (itemCount !== null && prev.maxPosition >= itemCount)
        || (fetched.length === 0 && itemCount !== null && prev.itemCount !== null && itemCount > prev.itemCount)
        || fetched.some((it) => !hasValidPosition(it) || it.position <= prev.safePosition);
      if (inconsistent) {
        readCache = null;
        return readFull();
      }
      const byPos = new Map<number, ReadItem>();
      for (const [pos, it] of prev.byPos) {
        if (pos <= prev.safePosition) byPos.set(pos, it);
      }
      let maxPosition = prev.safePosition;
      for (const it of fetched) {
        const pos = (it as ReadItem & { position: number }).position;
        byPos.set(pos, it);
        if (pos > maxPosition) maxPosition = pos;
      }
      if (fetched.length === 0) maxPosition = prev.maxPosition;
      const safePosition = computeSafePosition(head, byPos, maxPosition);
      pruneReadCache(head, byPos, safePosition);
      readCache = { threadId, byPos, safePosition, maxPosition, itemCount };
      return { ...head, items: sortedCachedItems(byPos) };
    },
    // Cheap head-only check (#113): thread metadata + recentRuns without paging history or full item bodies.
    readHead: (threadId: string): Promise<ThreadRead> =>
      call("t3_thread_read", { threadId, view: "activity", limit: 1, runLimit: 50, maxCharsPerItem: HEAD_READ_MAX_CHARS }, "bridge-read"),
    projection: (threadId: string) => projection(log, threadId, { tokenPath: projectionTokenPath }),
    async queue(threadId: string): Promise<QueueList> {
      const items: QueueList["items"] = [];
      let cursor = 0;
      for (;;) {
        const page: QueueList & { nextCursor?: number | null } = await call("t3_queue", { action: "list", threadId, cursor, limit: 100 }, "bridge-queue");
        if (!Array.isArray(page?.items)) throw new Error("t3_queue: no items array");
        items.push(...page.items);
        if (page.nextCursor == null) return { items };
        if (page.nextCursor <= cursor) throw new Error("t3_queue: pagination did not advance");
        cursor = page.nextCursor;
      }
    },
    send: ({ threadId, message, mode, clientRequestId }: { threadId: string; message: string; mode: string; clientRequestId: string }) => {
      if (mode !== "queue") throw new Error(`t3 send mode ${mode} refused: the bridge sends queue only`);
      return call("t3_thread_send", { threadId, message, mode, clientRequestId }, "bridge-send");
    },
    interrupt: ({ threadId, runId, clientRequestId }: { threadId: string; runId: string; clientRequestId: string }) =>
      call("t3_thread_interrupt", { threadId, runId, clientRequestId }, "bridge-interrupt"),
    ...(approval ? { respondApproval: (args: { threadId: string; requestId: string; decision: ApprovalDecision; commandId: string }) => approval.respondApproval(args) } : {}),
    archive: (threadId: string) => call("t3_thread_organize", { action: "archive", threadId }, "bridge-archive"),
    readArchived: (args) => call("t3_thread_read", args, "bridge-archive-read"),
  };
}

// The MCP client logs every call. Read-type results are reduced to their size (the bridge reads the whole thread every
// tick); `keep` names tools whose results stay in full as evidence (sends, launches). Archive reads (the export after
// /new) carry conversation text in results and failures alike: sizes only, and a fixed text for a failure.
// Polling reads (`bridge-read` every step and page, `bridge-queue` while a batch is open) are logged only when they fail
// or are slow (at or over SLOW_POLL_MS): a fast, successful poll says nothing, and its start and end were nearly all of
// the log (#62, #84).
export const SLOW_POLL_MS = 2_000;
const POLLS = new Set(["bridge-read", "bridge-queue"]);
export function mcpCallLog(log: Log, keep: Set<string>): Log {
  const size = (v: unknown) => `[${JSON.stringify(v ?? null).length} bytes]`;
  return { emit: (e, d = {}) => {
    if (POLLS.has(d.label as string)) {
      if (e === "call.start") return;
      if (e === "call.end") return typeof d.ms === "number" && d.ms >= SLOW_POLL_MS ? log.emit(e, { ...d, result: size(d.result) }) : undefined;
    }
    if (d.label === "bridge-schedule-list" && (e === "call.end" || e === "call.error")) {
      return log.emit(e, { tool: d.tool, label: d.label, ms: d.ms, ...(e === "call.error" ? { error: "[schedule list failed]" } : {}) });
    }
    if (d.label === "bridge-archive-read" && (e === "call.end" || e === "call.error")) return log.emit(e, { ...d, result: size(d.result), ...(d.error !== undefined ? { error: "[archive read failed]" } : {}) });
    return log.emit(e, e === "call.end" && !keep.has(d.tool as string) ? { ...d, result: size(d.result) } : d);
  } };
}
