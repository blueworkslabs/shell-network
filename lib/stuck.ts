// Stuck detection for the order guard and blocking t3 runtime requests (#108). While a batch is open, newer input for
// that agent waits (no overtaking, stress-test run 3), so a batch that never settles silences the agent. This decides
// when the bridge must post a visible alert in the channel instead of going quiet. Pure: state in, alerts out; posting
// is wiring.
//   - escalated batches alert at once (reconcile could not prove delivery);
//   - held / sent / send-failed / prepared batches alert once they sat in that status longer than its limit
//     (a failed queue release leaves the batch `held`, so it surfaces here);
//   - active work (`sent` batches received by t3) is phrased distinctly from genuinely undelivered input (`prepared`,
//     `send-failed`, `held`, `escalated`, `resolved`/`cancelled`);
//   - genuinely blocking t3 approval/input requests correlated to a live run alert within 1–2 min (default 90 s),
//     ignoring stale requests from ended runs, non-resumable requests, non-blocking questions/cards, and `waiting`
//     status alone;
//   - timers run from status_since (start of the current status episode); repeated retry results in the same
//     status do not restart them;
//   - one alert per batch and status episode: skipped when alerted_episode === episode.
//   - the text names the agent only: no batch/message/request/run ids, no paths, no raw command or error text. An
//     escalated batch shows the reconcile state word (e.g. "payload-mismatch") if its last_error starts with one.
import type { ApprovalRequestKind, BatchRow, BatchStatus, BlockingRequestKind, Projection, ProjectionNode, ProjectionTurnItem, ThreadRead } from "./types.ts";

export type StuckLimits = Partial<Record<BatchStatus, number>>;
export interface StuckAlert { batchId: number; episode: number; conversationKey: string; status: BatchStatus; ageMs: number; text: string }
type StuckBatch = Pick<BatchRow, "id" | "status" | "episode" | "status_since" | "alerted_episode" | "conversation_key" | "attempts" | "last_error">;
export interface StuckAlertsOptions {
  suppressSentForBatchIds?: ReadonlySet<number>;
  pausedMsForBatch?: (b: StuckBatch) => number;
}
export interface BlockingPendingRequest {
  requestId: string;
  runId: string;
  kind: BlockingRequestKind;
  createdAtMs: number | null;
}
export interface BlockingApprovalDetail extends BlockingPendingRequest {
  kind: ApprovalRequestKind;
  prompt: string | null;
  reason: string | null;
  appName: string | null;
  cwd: string | null;
  threadWorktreePath: string | null;
}

// resolved/cancelled: only while t3 is not verified settled yet (openBatches leaves settled ones out).
export const DEFAULT_LIMITS_MS: StuckLimits = { resolved: 5 * 60_000, cancelled: 5 * 60_000, prepared: 2 * 60_000, "send-failed": 5 * 60_000, sent: 30 * 60_000, held: 5 * 60_000, escalated: 0 };
// Blocking approval / user-input alert threshold: strictly within 1–2 min even with polling intervals (#108).
export const DEFAULT_PENDING_REQUEST_ALERT_MS = 90_000;
// Silent live turn alert threshold: 5 min with no open item and no blocking request (#115).
export const DEFAULT_SILENT_TURN_ALERT_MS = 5 * 60_000;
// Informational notice when a live run has an open tool/process item (#119).
export const DEFAULT_LONG_TOOL_INFO_MS = 30 * 60_000;
// Real stuck alert when the same open tool/process item stays open past this limit (#119).
export const DEFAULT_LONG_TOOL_STUCK_MS = 2 * 60 * 60_000;
export const DEFAULT_T3_APP_LABEL = "the t3 app";

const LIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted", "rolled_back"]);
const OPEN_ITEM_STATUSES = new Set(["running", "pending", "in_progress"]);
const BLOCKING_KINDS = new Set<BlockingRequestKind>(["command", "file-read", "file-change", "mcp-elicitation", "permission", "user_input"]);
const NONBLOCKING_CARD_TYPES = new Set(["secret_request", "link_request", "feedback_request"]);
const TOOL_ITEM_TYPES = new Set([
  "command_execution",
  "file_change",
  "file_read",
  "file_search",
  "web_search",
  "dynamic_tool",
  "mcp_tool_call",
  "tool_call",
  "subagent",
]);
// Real progress items that advance or clear a silent-turn timer; "Provider retry" is explicitly excluded (#117).
const PROGRESS_ITEM_TYPES = new Set([
  ...TOOL_ITEM_TYPES,
  "assistant_message",
  "reasoning",
  "proposed_plan",
  "todo_list",
  "compaction",
  "approval_request",
  "user_input_request",
]);

export const REQUEST_KIND_LABELS: Record<BlockingRequestKind, string> = {
  command: "shell command approval",
  "file-read": "file-read approval",
  "file-change": "file-change approval",
  "mcp-elicitation": "MCP approval",
  permission: "permission approval",
  user_input: "user input",
};

// Correlate a genuinely blocking pending runtime request in t3's projection with a live run (#108).
// Fail closed: ignores `waiting` status alone, stale requests from terminal/queued/other runs, `not_resumable` or
// `message` (non-blocking) response capabilities, non-blocking `responseMode === "message"` questions, internal kinds
// (`auth_refresh`, `dynamic_tool_call`), non-blocking cards (`secret_request`, `link_request`, `feedback_request`),
// and requests that cannot be unambiguously correlated to a live run.
export function findBlockingRequest(
  projection: Projection | null | undefined,
  targetRunId?: string | null,
): BlockingPendingRequest | null {
  if (!projection || !Array.isArray(projection.runs) || !Array.isArray(projection.runtimeRequests)) return null;
  const liveRunIds = new Set<string>();
  for (const r of projection.runs) {
    if (typeof r?.id !== "string" || !r.id || !LIVE_RUN_STATUSES.has(r.status)) continue;
    if (targetRunId !== undefined && targetRunId !== null && r.id !== targetRunId) continue;
    liveRunIds.add(r.id);
  }
  if (!liveRunIds.size) return null;

  const nodeById = new Map<string, ProjectionNode>();
  for (const n of projection.nodes ?? []) {
    if (typeof n?.id === "string" && n.id) nodeById.set(n.id, n);
  }
  const itemByReqId = new Map<string, ProjectionTurnItem>();
  const cardNodeIds = new Set<string>();
  for (const it of projection.turnItems ?? []) {
    if (typeof it?.requestId === "string" && it.requestId) itemByReqId.set(it.requestId, it);
    if (typeof it?.nodeId === "string" && it.nodeId && NONBLOCKING_CARD_TYPES.has(it.type)) cardNodeIds.add(it.nodeId);
  }

  const matches: BlockingPendingRequest[] = [];
  for (const req of projection.runtimeRequests) {
    if (!req || typeof req.id !== "string" || !req.id) continue;
    if (req.status !== "pending") continue;
    if (!BLOCKING_KINDS.has(req.kind as BlockingRequestKind)) continue;
    if (req.blocking === false) continue;
    if (req.responseCapability?.type !== "live") continue;
    if (typeof req.nodeId === "string" && cardNodeIds.has(req.nodeId)) continue;

    const node = typeof req.nodeId === "string" ? nodeById.get(req.nodeId) : undefined;
    const item = itemByReqId.get(req.id);
    if (node?.status && TERMINAL_STATUSES.has(node.status)) continue;
    if (item?.status && TERMINAL_STATUSES.has(item.status)) continue;
    if (req.kind === "user_input") {
      if (!item || item.type !== "user_input_request" || item.responseMode === "message") continue;
    } else if (item && item.type !== "approval_request") {
      continue;
    }

    const nodeRunId = typeof node?.runId === "string" && node.runId ? node.runId : null;
    const itemRunId = typeof item?.runId === "string" && item.runId ? item.runId : null;
    if (nodeRunId && itemRunId && nodeRunId !== itemRunId) continue;
    const runId = nodeRunId ?? itemRunId;
    if (!runId || !liveRunIds.has(runId)) continue;

    const parsed = typeof req.createdAt === "string" ? Date.parse(req.createdAt) : NaN;
    matches.push({
      requestId: req.id,
      runId,
      kind: req.kind as BlockingRequestKind,
      createdAtMs: Number.isFinite(parsed) ? parsed : null,
    });
  }
  if (!matches.length) return null;
  matches.sort((a, b) => (a.createdAtMs ?? Infinity) - (b.createdAtMs ?? Infinity) || (a.requestId < b.requestId ? -1 : a.requestId > b.requestId ? 1 : 0));
  return matches[0];
}

// Like findBlockingRequest, restricted strictly to approval requests (never user_input), returning the exact prompt,
// reason, app name, request-reported cwd (null if t3 didn't report one for this request), and optional thread
// worktreePath needed for /approve and /deny ephemeral confirmation (#110).
export function findBlockingApproval(
  projection: Projection | null | undefined,
  targetRunId?: string | null,
): BlockingApprovalDetail | null {
  if (!projection || !Array.isArray(projection.runs) || !Array.isArray(projection.runtimeRequests)) return null;
  const approvalOnly: Projection = {
    ...projection,
    runtimeRequests: projection.runtimeRequests.filter((r) => r && r.kind !== "user_input"),
  };
  const found = findBlockingRequest(approvalOnly, targetRunId);
  if (!found || found.kind === "user_input") return null;
  const req = projection.runtimeRequests.find((r) => r?.id === found.requestId);
  let item: ProjectionTurnItem | undefined;
  for (const it of projection.turnItems ?? []) {
    if (it?.type === "approval_request" && it.requestId === found.requestId) item = it;
  }
  const str = (v: unknown): string | null => (typeof v === "string" && v.trim().length > 0 ? v.trim() : null);
  const rawPrompt = typeof item?.prompt === "string" && item.prompt.trim().length > 0 ? item.prompt : null;
  return {
    ...found,
    kind: found.kind,
    prompt: rawPrompt,
    reason: str(item?.reason),
    appName: str(item?.appName),
    cwd: str(item?.cwd) ?? str(item?.workingDirectory) ?? str(req?.cwd) ?? str(req?.workingDirectory),
    threadWorktreePath: str(projection.thread?.worktreePath),
  };
}

export function pendingRequestAlertText(
  req: Pick<BlockingPendingRequest, "kind">,
  ageMs: number,
  label: string,
  { t3AppLabel = DEFAULT_T3_APP_LABEL, hasBatch = true }: { t3AppLabel?: string; hasBatch?: boolean } = {},
): string {
  const heading = req.kind === "user_input" ? "Waiting for input" : "Waiting for approval";
  const mins = Math.max(1, Math.round(ageMs / 60_000));
  const kindLabel = REQUEST_KIND_LABELS[req.kind];
  const tail = hasBatch ? ` Newer messages for ${label} wait behind it.` : "";
  return `⚠️ ${heading}: ${label}'s turn is paused on a pending ${kindLabel} (${mins} min). Answer it in ${t3AppLabel}.${tail}`;
}

export function pendingRequestClearText(kind: BlockingRequestKind, runStatus: string | null | undefined, label: string): string {
  const noun = kind === "user_input" ? "input" : "approval";
  const outcome = runStatus === "completed" ? "finished"
    : runStatus && LIVE_RUN_STATUSES.has(runStatus) ? "resumed"
    : runStatus && TERMINAL_STATUSES.has(runStatus) ? `ended (${runStatus})`
    : "moved on";
  return `✅ The ${noun} wait above is over: ${label}'s turn ${outcome}.`;
}

export function pendingRequestStatusLine(kind: BlockingRequestKind, ageMs: number, t3AppLabel: string = DEFAULT_T3_APP_LABEL): string {
  const mins = Math.max(0, Math.floor(ageMs / 60_000));
  return `waiting on ${REQUEST_KIND_LABELS[kind]} (${mins} min; answer in ${t3AppLabel})`;
}

// ---- Provider retries and silent turns (#115) ----
export interface ProviderFailureInfo {
  class?: string | null;
  message?: string | null;
  code?: string | null;
  retryable?: boolean | null;
}
export interface ProviderRetryEpisode {
  runId: string;
  episodeKey: string;
  itemId: string | null;
  status: "retrying" | "recovered" | "failed";
  reason: string | null;
  attempt: number | null;
  latestAttempt: number | null;
  maxAttempts: number | null;
  retryCount: number;
}
export interface SilentTurnFinding {
  runId: string;
  lastActivityMs: number;
  silentMs: number;
}

const KNOWN_REASON_PATTERNS: readonly [RegExp, string][] = [
  [/\bat\s+capacity\b|\boverloaded\b|\bcapacity\b/i, "model at capacity"],
  [/\brate[\s_-]?limit|\btoo\s+many\s+requests\b|\b429\b/i, "rate limited"],
  [/\bquota\b|\busage[\s_-]?limit\b|\bbilling\b/i, "usage limit reached"],
  [/\btimed?[\s_-]*out\b|\bdeadline\b/i, "provider timed out"],
  [/\bstream[\s_-]+disconnected\b|\bconnection[\s_-]+reset\b|\beconnreset\b|\bnetwork\b|\bsocket\b|\bdisconnected\b|\btransport\b/i, "stream disconnected"],
  [/\bservice[\s_-]+unavailable\b|\bbad[\s_-]+gateway\b|\binternal[\s_-]+server[\s_-]+error\b|\bserver[\s_-]+error\b|\bunavailable\b|\b50[0234]\b/i, "provider server error"],
  [/\bcontext[\s_-]+length\b|\bcontext[\s_-]+window\b|\btoken[\s_-]+limit\b/i, "context limit reached"],
  [/\bauth(?:entication|orization)?\b|\bunauthorized\b|\bforbidden\b|\b40[13]\b/i, "provider auth error"],
];
// Fixed allowlist of public labels for normalized failure.class / failure.code values. Unknown values are never echoed.
const KNOWN_FAILURE_LABELS: Record<string, string> = {
  capacity: "model at capacity",
  model_at_capacity: "model at capacity",
  overloaded: "model at capacity",
  overloaded_error: "model at capacity",
  server_overloaded: "model at capacity",
  rate_limit: "rate limited",
  rate_limited: "rate limited",
  rate_limit_exceeded: "rate limited",
  too_many_requests: "rate limited",
  throttled: "rate limited",
  quota: "usage limit reached",
  quota_exceeded: "usage limit reached",
  insufficient_quota: "usage limit reached",
  usage_limit: "usage limit reached",
  billing: "usage limit reached",
  timeout: "provider timed out",
  timed_out: "provider timed out",
  request_timeout: "provider timed out",
  gateway_timeout: "provider timed out",
  deadline_exceeded: "provider timed out",
  network: "stream disconnected",
  network_error: "stream disconnected",
  transport: "stream disconnected",
  transport_error: "stream disconnected",
  stream_disconnected: "stream disconnected",
  connection_reset: "stream disconnected",
  connection_error: "stream disconnected",
  disconnected: "stream disconnected",
  econnreset: "stream disconnected",
  etimedout: "stream disconnected",
  server_error: "provider server error",
  internal_error: "provider server error",
  internal_server_error: "provider server error",
  service_unavailable: "provider server error",
  bad_gateway: "provider server error",
  upstream_error: "provider server error",
  transient: "provider server error",
  transient_error: "provider server error",
  unavailable: "provider server error",
  provider_error: "provider server error",
  context_length_exceeded: "context limit reached",
  context_window_exceeded: "context limit reached",
  auth_error: "provider auth error",
  authentication_error: "provider auth error",
  unauthorized: "provider auth error",
  forbidden: "provider auth error",
};

// Map a provider failure object to a fixed public label without ever echoing raw provider text, request ids, or unknown codes (#115).
export function mapProviderReason(failure: ProviderFailureInfo | null | undefined): string | null {
  if (!failure || typeof failure !== "object") return null;
  const msg = typeof failure.message === "string" ? failure.message : "";
  for (const [re, label] of KNOWN_REASON_PATTERNS) {
    if (msg && re.test(msg)) return label;
  }
  for (const raw of [failure.class, failure.code]) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const norm = trimmed.toLowerCase().replace(/[\s-]+/g, "_");
    if (Object.hasOwn(KNOWN_FAILURE_LABELS, norm)) return KNOWN_FAILURE_LABELS[norm];
    for (const [re, label] of KNOWN_REASON_PATTERNS) {
      if (re.test(trimmed)) return label;
    }
  }
  return null;
}

const parseIsoMs = (v: unknown): number | null => {
  if (typeof v !== "string" || !v) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
};

const isProviderRecoveredItem = (item: ProjectionTurnItem): boolean => {
  if (item.type !== "error") return false;
  const title = typeof item.title === "string" ? item.title.trim().toLowerCase() : "";
  const status = typeof item.status === "string" ? item.status.trim().toLowerCase() : "";
  return title === "provider recovered"
    || title.startsWith("provider recovered")
    || (item.retry != null && status === "completed");
};

const classifyRetryItem = (
  item: ProjectionTurnItem,
  activeItemId: string | null,
): "retry" | "recovered" | "failed" | null => {
  const title = typeof item.title === "string" ? item.title.trim().toLowerCase() : "";
  const status = typeof item.status === "string" ? item.status.trim().toLowerCase() : "";
  const isRetryTitle = title === "provider retry" || title.startsWith("retrying provider");
  const isRecoveredTitle = title === "provider recovered" || title.startsWith("provider recovered");
  const hasRetryMeta = item.retry != null && typeof item.retry === "object";
  const isTrackedItem = Boolean(activeItemId && typeof item.id === "string" && item.id === activeItemId);

  if (!isRetryTitle && !isRecoveredTitle && !hasRetryMeta && !isTrackedItem) return null;
  if (isRecoveredTitle || status === "completed") return "recovered";
  if (status && TERMINAL_STATUSES.has(status)) return "failed";
  if (isRetryTitle) return "retry";
  if (hasRetryMeta && ((!title && !status) || OPEN_ITEM_STATUSES.has(status))) return "retry";
  if (isTrackedItem || hasRetryMeta) return "failed";
  return null;
};

// Count tool calls executed by one run across projection.turnItems and (when complete) read.items (#117).
// Returns null if neither projection nor a complete read is available (never guesses "no tools ran").
export function countRunToolCalls(
  projection: Projection | null | undefined,
  read: ThreadRead | null | undefined,
  targetRunId: string | null | undefined,
): number | null {
  if (!targetRunId) return null;
  const hasProj = Boolean(projection && Array.isArray(projection.turnItems));
  const readComplete = Boolean(
    read && Array.isArray(read.items)
    && (read.thread?.itemCount === undefined || read.items.length >= read.thread.itemCount),
  );
  if (!hasProj && !readComplete) return null;
  const seenIds = new Set<string>();
  let count = 0;
  let projCount = 0;
  if (hasProj) {
    for (const item of projection!.turnItems!) {
      if (!item || item.runId !== targetRunId || !TOOL_ITEM_TYPES.has(item.type)) continue;
      if (typeof item.id === "string" && item.id) {
        if (seenIds.has(item.id)) continue;
        seenIds.add(item.id);
      }
      count++;
      projCount++;
    }
  }
  if (readComplete) {
    for (const item of read!.items!) {
      if (!item || item.runId !== targetRunId || !TOOL_ITEM_TYPES.has(item.type)) continue;
      if (typeof item.itemId === "string" && item.itemId) {
        if (seenIds.has(item.itemId)) continue;
        seenIds.add(item.itemId);
        count++;
      } else if (projCount === 0) {
        count++;
      }
    }
  }
  return count;
}

// Inspect t3 projection.turnItems for provider retry lifecycle items on one run (#115, #117).
// Supports both T3's in-place updates on the same item ID (Provider retry -> Provider recovered / terminal error)
// and separate appended retry/recovery items. When `activeItemId` is provided, matches terminal updates to that
// exact item so its final mapped reason and attempt count are preserved.
export function findProviderRetryState(
  projection: Projection | null | undefined,
  targetRunId: string | null | undefined,
  activeItemId: string | null = null,
): ProviderRetryEpisode | null {
  if (!projection || !targetRunId || !Array.isArray(projection.turnItems)) return null;
  const events: { idx: number; ts: number | null; kind: "retry" | "recovered" | "failed"; item: ProjectionTurnItem }[] = [];
  for (let idx = 0; idx < projection.turnItems.length; idx++) {
    const item = projection.turnItems[idx];
    if (!item || item.runId !== targetRunId || item.type !== "error") continue;
    const kind = classifyRetryItem(item, activeItemId);
    if (!kind) continue;
    events.push({
      idx,
      ts: parseIsoMs(item.createdAt) ?? parseIsoMs(item.updatedAt),
      kind,
      item,
    });
  }
  if (!events.length) return null;
  events.sort((a, b) => {
    if (a.ts !== null && b.ts !== null && a.ts !== b.ts) return a.ts - b.ts;
    return a.idx - b.idx;
  });
  let current = null as ProviderRetryEpisode | null;
  let episodeNum = 0;
  for (const ev of events) {
    const attempt = typeof ev.item.retry?.attempt === "number" && Number.isInteger(ev.item.retry.attempt) && ev.item.retry.attempt > 0 ? ev.item.retry.attempt : null;
    const maxAttempts = typeof ev.item.retry?.maxAttempts === "number" && Number.isInteger(ev.item.retry.maxAttempts) && ev.item.retry.maxAttempts > 0 ? ev.item.retry.maxAttempts : null;
    const mapped = mapProviderReason(ev.item.failure);
    const itemId = typeof ev.item.id === "string" && ev.item.id ? ev.item.id : null;
    const stableId = itemId
      ?? (typeof ev.item.createdAt === "string" && ev.item.createdAt ? ev.item.createdAt : `ep${episodeNum + 1}`);
    if (ev.kind === "retry") {
      if (!current || current.status !== "retrying") {
        episodeNum++;
        current = {
          runId: targetRunId,
          episodeKey: `${targetRunId}:${stableId}`,
          itemId,
          status: "retrying",
          reason: mapped,
          attempt,
          latestAttempt: attempt,
          maxAttempts,
          retryCount: 1,
        };
      } else {
        current.retryCount += 1;
        if (attempt !== null) current.latestAttempt = current.latestAttempt !== null ? Math.max(current.latestAttempt, attempt) : attempt;
        if (maxAttempts !== null) current.maxAttempts = maxAttempts;
        if (mapped !== null) current.reason = mapped;
      }
    } else if (ev.kind === "recovered") {
      if (!current || current.status !== "retrying") {
        episodeNum++;
        current = {
          runId: targetRunId,
          episodeKey: `${targetRunId}:${stableId}`,
          itemId,
          status: "recovered",
          reason: mapped,
          attempt,
          latestAttempt: attempt,
          maxAttempts,
          retryCount: 1,
        };
      } else {
        current.status = "recovered";
        if (attempt !== null) current.latestAttempt = current.latestAttempt !== null ? Math.max(current.latestAttempt, attempt) : attempt;
        if (maxAttempts !== null) current.maxAttempts = maxAttempts;
        if (mapped !== null) current.reason = mapped;
      }
    } else if (ev.kind === "failed") {
      if (!current || current.status !== "retrying") {
        episodeNum++;
        current = {
          runId: targetRunId,
          episodeKey: `${targetRunId}:${stableId}`,
          itemId,
          status: "failed",
          reason: mapped,
          attempt,
          latestAttempt: attempt,
          maxAttempts,
          retryCount: 1,
        };
      } else {
        current.status = "failed";
        if (attempt !== null) current.latestAttempt = current.latestAttempt !== null ? Math.max(current.latestAttempt, attempt) : attempt;
        if (maxAttempts !== null) current.maxAttempts = maxAttempts;
        if (mapped !== null) current.reason = mapped;
      }
    }
  }
  return current;
}

export function providerRetryAlertText(
  info: Pick<ProviderRetryEpisode, "reason" | "attempt" | "maxAttempts">,
  label: string,
): string {
  const parts: string[] = [];
  if (info.reason) parts.push(info.reason);
  if (info.attempt !== null) {
    parts.push(info.maxAttempts !== null ? `attempt ${info.attempt} of ${info.maxAttempts}` : `attempt ${info.attempt}`);
  }
  return parts.length
    ? `⚠️ ${label}: the provider is retrying (${parts.join(", ")}).`
    : `⚠️ ${label}: the provider is retrying.`;
}

const terminalVerb = (runStatus: string): string =>
  runStatus === "failed" ? "failed"
    : runStatus === "interrupted" ? "was interrupted"
    : runStatus === "cancelled" ? "was cancelled"
    : runStatus === "rolled_back" ? "was rolled back"
    : `ended (${runStatus})`;

const toolCallsClause = (toolCalls: number | null | undefined, runStatus: string): string => {
  if (toolCalls === 0) return "no tools ran, nothing was changed; resend or hand off";
  if (typeof toolCalls === "number" && toolCalls > 0) {
    const noun = toolCalls === 1 ? "1 tool call" : `${toolCalls} tool calls`;
    const when = runStatus === "failed" ? "the failure" : "it ended";
    return `${noun} ran before ${when}; check before resending`;
  }
  return "check what ran before resending";
};

export function providerRetryClearText(
  outcome: "recovered" | "ended",
  runStatus: string | null | undefined,
  label: string,
  { reason = null, attempts = null, escalated = false, toolCalls = null }: {
    reason?: string | null; attempts?: number | null; escalated?: boolean; toolCalls?: number | null;
  } = {},
): string {
  if (outcome === "recovered") return `✅ ${label}: the provider recovered.`;
  if (runStatus === "completed") return `✅ ${label}: the provider retry wait is over; the turn finished.`;
  if (runStatus && TERMINAL_STATUSES.has(runStatus)) {
    const verb = terminalVerb(runStatus);
    const attemptPhrase = typeof attempts === "number" && Number.isInteger(attempts) && attempts > 0
      ? `after ${attempts} ${attempts === 1 ? "attempt" : "attempts"}`
      : null;
    const detail = [reason, attemptPhrase].filter(Boolean).join(" ");
    const head = `❌ ${label}'s turn ${verb}${detail ? `: ${detail}` : ""}`;
    if (escalated) {
      return `${head} — ${toolCallsClause(toolCalls, runStatus)}. Newer messages for ${label} wait behind it until a person resolves it.`;
    }
    return `${head}.`;
  }
  return `✅ ${label}: the provider retry wait is over.`;
}

// Detect a live sent turn with no open real-progress turn items, no pending blocking request, and no real progress for >= limitMs (#115, #117).
// "Provider retry" items are NOT progress and never clear or reset the silence clock; only real progress items
// (assistant output, tool items, pending requests, compaction) or "Provider recovered" do.
export function findSilentTurn(
  projection: Projection | null | undefined,
  targetRunId: string | null | undefined,
  nowMs: number,
  { limitMs = DEFAULT_SILENT_TURN_ALERT_MS, fallbackStartMs = null }: { limitMs?: number; fallbackStartMs?: number | null } = {},
): SilentTurnFinding | null {
  if (!projection || !targetRunId || !Array.isArray(projection.runs)) return null;
  const run = projection.runs.find((r) => r?.id === targetRunId);
  if (!run || !LIVE_RUN_STATUSES.has(run.status)) return null;
  if (findBlockingRequest(projection, targetRunId) !== null) return null;

  let maxItemMs: number | null = null;
  for (const item of projection.turnItems ?? []) {
    if (!item || item.runId !== targetRunId) continue;
    if (!PROGRESS_ITEM_TYPES.has(item.type) && !isProviderRecoveredItem(item)) continue;
    if (typeof item.status === "string" && OPEN_ITEM_STATUSES.has(item.status)) return null;
    const ts = parseIsoMs(item.updatedAt) ?? parseIsoMs(item.createdAt);
    if (ts !== null && (maxItemMs === null || ts > maxItemMs)) maxItemMs = ts;
  }
  const lastActivityMs = maxItemMs
    ?? parseIsoMs(run.workStartedAt)
    ?? parseIsoMs(run.startedAt)
    ?? parseIsoMs(run.requestedAt)
    ?? (typeof fallbackStartMs === "number" && Number.isFinite(fallbackStartMs) ? fallbackStartMs : null);
  if (lastActivityMs === null) return null;
  const silentMs = Math.max(0, nowMs - lastActivityMs);
  if (!(silentMs >= limitMs)) return null;
  return { runId: targetRunId, lastActivityMs, silentMs };
}

export function silentTurnAlertText(
  finding: Pick<SilentTurnFinding, "silentMs">,
  label: string,
  { reason = null, retryAtMs = null, codexChecked = false }: { reason?: string | null; retryAtMs?: number | null; codexChecked?: boolean } = {},
): string {
  const mins = Math.max(1, Math.round(finding.silentMs / 60_000));
  const retryTime = typeof retryAtMs === "number" && Number.isFinite(retryAtMs)
    ? `${new Date(retryAtMs).toISOString().slice(11, 16)} UTC`
    : null;
  if (reason && retryTime) return `⚠️ ${label} has been silent for ${mins} min: ${reason}, retrying at ${retryTime}.`;
  if (reason) return `⚠️ ${label} has been silent for ${mins} min: ${reason} (retrying).`;
  if (retryTime) return `⚠️ ${label} has been silent for ${mins} min: retrying at ${retryTime}.`;
  return codexChecked
    ? `⚠️ ${label} has been silent for ${mins} min with nothing running (no reason logged).`
    : `⚠️ ${label} has been silent for ${mins} min with nothing running.`;
}

export function silentTurnClearText(
  runStatus: string | null | undefined,
  label: string,
  { escalated = false, toolCalls = null }: { escalated?: boolean; toolCalls?: number | null } = {},
): string {
  if (runStatus === "completed") return `✅ ${label}: the silent turn finished.`;
  if (runStatus && TERMINAL_STATUSES.has(runStatus)) {
    const verb = terminalVerb(runStatus);
    const head = `❌ ${label}'s silent turn ${verb}`;
    if (escalated) {
      return `${head} — ${toolCallsClause(toolCalls, runStatus)}. Newer messages for ${label} wait behind it until a person resolves it.`;
    }
    return `${head}.`;
  }
  return `✅ ${label} is moving again.`;
}

// ---- Long-running open tool items (#119) ----
// Fixed public labels by item.type only — never echo raw item titles, paths, arguments, or command text.
const TOOL_TYPE_LABELS: Record<string, string> = {
  command_execution: "a command",
  file_change: "a file change",
  file_read: "a file read",
  file_search: "a file search",
  web_search: "a web search",
  mcp_tool_call: "an MCP tool",
  subagent: "a subagent",
  dynamic_tool: "a tool",
  tool_call: "a tool",
};
const TOOL_TYPE_NOUNS: Record<string, string> = {
  command_execution: "command",
  file_change: "file change",
  file_read: "file read",
  file_search: "file search",
  web_search: "web search",
  mcp_tool_call: "MCP tool",
  subagent: "subagent",
  dynamic_tool: "tool",
  tool_call: "tool",
};

export interface OpenToolItem {
  runId: string;
  itemKey: string;
  type: string;
  startedAtMs: number;
  ageMs: number;
}

// Find the oldest currently open tool/process item on a live run (#119).
// Returns null when the run is not live, has a pending blocking request (#108), or has no open tool item.
// T3 does not update an open tool item's updatedAt while output streams (verified on live command_execution/subagent
// items), so elapsed runtime is measured from the item's open start time (createdAt -> updatedAt -> run start).
export function findOpenToolItem(
  projection: Projection | null | undefined,
  targetRunId: string | null | undefined,
  nowMs: number,
  { fallbackStartMs = null }: { fallbackStartMs?: number | null } = {},
): OpenToolItem | null {
  if (!projection || !targetRunId || !Array.isArray(projection.runs)) return null;
  const run = projection.runs.find((r) => r?.id === targetRunId);
  if (!run || !LIVE_RUN_STATUSES.has(run.status)) return null;
  if (findBlockingRequest(projection, targetRunId) !== null) return null;

  const runFallbackMs = parseIsoMs(run.workStartedAt)
    ?? parseIsoMs(run.startedAt)
    ?? parseIsoMs(run.requestedAt)
    ?? (typeof fallbackStartMs === "number" && Number.isFinite(fallbackStartMs) ? fallbackStartMs : null);
  const open: OpenToolItem[] = [];
  for (const item of projection.turnItems ?? []) {
    if (!item || item.runId !== targetRunId) continue;
    if (!TOOL_ITEM_TYPES.has(item.type)) continue;
    if (typeof item.status !== "string" || !OPEN_ITEM_STATUSES.has(item.status)) continue;
    const startedAtMs = parseIsoMs(item.createdAt) ?? parseIsoMs(item.updatedAt) ?? runFallbackMs;
    if (startedAtMs === null) continue;
    const itemKey = typeof item.id === "string" && item.id ? item.id : `${item.type}:${startedAtMs}`;
    open.push({
      runId: targetRunId,
      itemKey,
      type: item.type,
      startedAtMs,
      ageMs: Math.max(0, nowMs - startedAtMs),
    });
  }
  if (!open.length) return null;
  open.sort((a, b) => a.startedAtMs - b.startedAtMs || (a.itemKey < b.itemKey ? -1 : a.itemKey > b.itemKey ? 1 : 0));
  return open[0];
}

// True when a live run has an open real-progress item or completed/updated one within `limitMs` (#119).
// Keeps the generic 30-min `sent` alert from firing immediately after a long tool finishes while the run wraps up.
export function hasRecentLiveProgress(
  projection: Projection | null | undefined,
  targetRunId: string | null | undefined,
  nowMs: number,
  limitMs: number,
): boolean {
  if (!projection || !targetRunId || !Array.isArray(projection.runs)) return false;
  const run = projection.runs.find((r) => r?.id === targetRunId);
  if (!run || !LIVE_RUN_STATUSES.has(run.status)) return false;
  for (const item of projection.turnItems ?? []) {
    if (!item || item.runId !== targetRunId) continue;
    if (!PROGRESS_ITEM_TYPES.has(item.type) && !isProviderRecoveredItem(item)) continue;
    if (typeof item.status === "string" && OPEN_ITEM_STATUSES.has(item.status)) return true;
    const ts = parseIsoMs(item.updatedAt) ?? parseIsoMs(item.createdAt);
    if (ts !== null && nowMs - ts < limitMs) return true;
  }
  return false;
}

const formatUtcTime = (ms: number): string => `${new Date(ms).toISOString().slice(11, 16)} UTC`;
const formatDuration = (ageMs: number): string => {
  const mins = Math.max(1, Math.round(ageMs / 60_000));
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem === 0 ? `${hours} h` : `${hours} h ${rem} min`;
};

export function longToolInfoText(
  finding: Pick<OpenToolItem, "type" | "startedAtMs" | "ageMs">,
  label: string,
): string {
  const toolLabel = TOOL_TYPE_LABELS[finding.type] ?? "a tool";
  return `⏳ ${label} has been running ${toolLabel} for ${formatDuration(finding.ageMs)} (since ${formatUtcTime(finding.startedAtMs)}). Newer messages wait behind it.`;
}

export function longToolStuckText(
  finding: Pick<OpenToolItem, "type" | "startedAtMs" | "ageMs">,
  label: string,
): string {
  const toolLabel = TOOL_TYPE_LABELS[finding.type] ?? "a tool";
  return `⚠️ Stuck, needs help: ${label} has been running ${toolLabel} for ${formatDuration(finding.ageMs)} (since ${formatUtcTime(finding.startedAtMs)}) without finishing. Newer messages for ${label} wait behind it.`;
}

export function longToolClearText(
  stage: "info" | "stuck",
  type: string,
  runStatus: string | null | undefined,
  label: string,
): string {
  const noun = TOOL_TYPE_NOUNS[type] ?? "tool";
  if (stage === "stuck") {
    if (runStatus === "completed") return `✅ The stuck alert above is over: ${label}'s turn finished.`;
    if (runStatus && LIVE_RUN_STATUSES.has(runStatus)) return `✅ The stuck alert above is over: ${label}'s ${noun} finished and the turn is moving again.`;
    if (runStatus && TERMINAL_STATUSES.has(runStatus)) return `✅ The stuck alert above is over: ${label}'s turn ended (${runStatus}).`;
    return `✅ The stuck alert above is over: ${label}'s turn moved on.`;
  }
  if (runStatus === "completed") return `✅ ${label}'s turn finished.`;
  if (runStatus && TERMINAL_STATUSES.has(runStatus)) return `✅ ${label}'s turn ended (${runStatus}).`;
  return `✅ ${label}'s ${noun} finished; the turn is moving again.`;
}

export function stuckAlerts(batches: StuckBatch[], now: number, limits: StuckLimits = DEFAULT_LIMITS_MS, label?: string, opts?: StuckAlertsOptions): StuckAlert[] {
  const out: StuckAlert[] = [];
  for (const b of batches) {
    const limit = limits[b.status];
    if (limit === undefined) continue; // delivered / unknown: never alert
    if (b.alerted_episode === b.episode) continue; // already alerted for this status episode
    if (b.status === "sent" && opts?.suppressSentForBatchIds?.has(b.id)) continue;
    const pausedMs = b.status === "sent" ? Math.max(0, opts?.pausedMsForBatch?.(b) ?? 0) : 0;
    const age = Math.max(0, now - b.status_since - pausedMs);
    if (!(age >= limit)) continue;
    out.push({ batchId: b.id, episode: b.episode, conversationKey: b.conversation_key, status: b.status, ageMs: age, text: alertText(b, age, label) });
  }
  return out;
}

// The reconcile state word at the start of last_error ("payload-mismatch: ..."), never the rest of it.
const stateWord = (e: string | null) => /^([a-z][a-z0-9-]{0,40})(:|$)/.exec(e ?? "")?.[1] ?? null;

export function alertText(b: Pick<StuckBatch, "id" | "status" | "conversation_key" | "attempts" | "last_error">, ageMs: number, label: string = b.conversation_key): string {
  const mins = Math.max(1, Math.round(ageMs / 60_000));
  const tries = b.attempts > 1 ? ` (${b.attempts} attempts)` : "";
  if (b.status === "sent") {
    return `⚠️ Stuck, needs help: ${label}'s turn is still in progress (it has been sent for ${mins} min${tries}, not finished yet). Newer messages for ${label} wait behind it.`;
  }
  const word = b.status === "escalated" ? stateWord(b.last_error) : null;
  const why = b.status === "escalated" ? `needs a human decision${word ? ` (${word})` : ""}`
    : b.status === "held" ? `t3 is holding it in the queue and the release did not get it moving`
    : b.status === "resolved" || b.status === "cancelled" ? `it was ${b.status} by hand, but t3 still has it pending`
    : `it has been ${b.status} for ${mins} min${tries}`;
  return `⚠️ Stuck, needs help: ${label}'s input is not delivered: ${why}. Newer messages for ${label} wait behind it.`;
}

const STATUS_WORDS: Record<string, string> = {
  prepared: "prepared, not sent yet", sent: "sent to t3", "send-failed": "being retried", delivered: "delivered", held: "held in t3's queue",
  escalated: "waiting for a human decision", resolved: "resolved by hand", cancelled: "cancelled", settled: "settled in t3",
};
// Follow-up once the alerted status episode is over (whatever comes next has its own alert, if it gets stuck).
export function clearText(status: string, label: string): string {
  return `✅ The stuck alert above is over: ${label}'s input is now ${STATUS_WORDS[status] ?? "in a new state"}.`;
}
