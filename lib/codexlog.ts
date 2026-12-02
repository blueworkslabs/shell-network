// Read-only one-shot lookup in Codex's local SQLite log (~/.codex/logs_2.sqlite) for hidden first-retry warnings
// (`codex_core::responses_retry`) when a Codex turn goes silent for 5+ minutes (#115).
//
// Rules:
//   - Only called when a silence alert is about to fire for a Codex provider (never watched or polled continuously).
//   - Strictly read-only, non-symlink file check, short busy timeout, never throws or blocks the alert.
//   - Never returns raw provider log text or IDs: maps known errors via mapProviderReason() and parses only the
//     retry delay into an absolute retry timestamp.
//   - Requires a positive native Codex thread_id match from the projection; never guesses from an unattributed
//     time window in the shared host log, failing closed whenever thread attribution is unavailable.
import { lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { mapProviderReason } from "./stuck.ts";
import type { ModelSelection, Projection, ProjectionNativeRef } from "./types.ts";

export interface CodexRetryInfo {
  reason: string | null;
  retryAtMs: number | null;
}

export interface LookupCodexRetryArgs {
  logPath: string;
  nativeThreadId: string | null;
  windowStartMs: number;
  windowEndMs: number;
}

const NATIVE_THREAD_ID = /^[0-9a-f-]{16,64}$/i;
const DELAY_RE = /\bin\s+(\d+(?:\.\d+)?)\s*(ms|s|m)\b/i;
const MAX_RETRY_DELAY_MS = 24 * 60 * 60_000;

const validNativeId = (v: unknown): string | null =>
  typeof v === "string" && NATIVE_THREAD_ID.test(v.trim()) ? v.trim() : null;

const codexNativeIdFromRef = (ref: ProjectionNativeRef | null | undefined): string | null => {
  if (!ref || typeof ref !== "object") return null;
  if (ref.strength === "none") return null;
  if (typeof ref.driver === "string" && ref.driver && !/codex/i.test(ref.driver)) return null;
  return validNativeId(ref.nativeId);
};

function resolveRunContext(projection: Projection | null | undefined, runId: string | null | undefined) {
  const run = runId ? projection?.runs?.find((r) => r?.id === runId) ?? null : null;
  const attempts = Array.isArray(projection?.attempts) ? projection!.attempts : [];
  const activeAttempt = run && typeof run.activeAttemptId === "string" && run.activeAttemptId
    ? attempts.find((a) => a?.id === run.activeAttemptId && a.runId === run.id) ?? null
    : null;
  const providerThreads = Array.isArray(projection?.providerThreads) ? projection!.providerThreads : [];
  const attemptProviderThread = activeAttempt?.providerThreadId
    ? providerThreads.find((t) => t?.id === activeAttempt.providerThreadId) ?? null
    : null;
  const runProviderThread = run?.providerThreadId
    ? providerThreads.find((t) => t?.id === run.providerThreadId) ?? null
    : null;
  return { run, activeAttempt, providerThreads, attemptProviderThread, runProviderThread };
}

export function isCodexProvider(
  projection: Projection | null | undefined,
  runId: string | null | undefined,
  modelSelection: Pick<ModelSelection, "instanceId" | "model">,
): boolean {
  const { run, attemptProviderThread, runProviderThread } = resolveRunContext(projection, runId);
  const pt = attemptProviderThread ?? runProviderThread;
  if (typeof pt?.driver === "string" && pt.driver) return /codex/i.test(pt.driver);
  const sessions = Array.isArray(projection?.providerSessions) ? projection!.providerSessions : [];
  const ps = pt?.providerSessionId
    ? sessions.find((s) => s?.id === pt.providerSessionId)
    : run?.providerInstanceId
      ? sessions.findLast((s) => s?.providerInstanceId === run.providerInstanceId)
      : undefined;
  if (typeof ps?.driver === "string" && ps.driver) return /codex/i.test(ps.driver);
  if (typeof run?.providerInstanceId === "string" && /codex/i.test(run.providerInstanceId)) return true;
  if (typeof run?.modelSelection?.model === "string" && /codex/i.test(run.modelSelection.model)) return true;
  if (/codex/i.test(modelSelection.instanceId) || /codex/i.test(modelSelection.model)) return true;
  return false;
}

// Resolve the native Codex thread ID strictly from the target run's active attempt or linked provider-thread record
// in T3's projection contract:
//   1. attempts[] matching run.activeAttemptId (with a.runId === run.id): attempt.nativeThreadId,
//      then its linked providerTurns[].nativeThreadRef.nativeId,
//      then its linked providerThreads[].nativeThreadRef.nativeId;
//   2. providerThreads[] matching run.providerThreadId: providerThread.nativeThreadRef.nativeId.
// Never treats run.providerThreadId itself (T3's own ProviderThreadId record ID) as a native Codex thread ID, and
// never guesses from superseded attempts or unrelated runs/threads.
export function extractNativeThreadId(
  projection: Projection | null | undefined,
  runId: string | null | undefined,
): string | null {
  const { run, activeAttempt, providerThreads, attemptProviderThread, runProviderThread } = resolveRunContext(projection, runId);
  if (!run) return null;

  if (activeAttempt) {
    const attemptDriver = attemptProviderThread?.driver ?? null;
    if (!attemptDriver || /codex/i.test(attemptDriver)) {
      const direct = validNativeId(activeAttempt.nativeThreadId);
      if (direct) return direct;
    }
    const turns = Array.isArray(projection?.providerTurns) ? projection!.providerTurns : [];
    const turn = activeAttempt.providerTurnId
      ? turns.find((t) => t?.id === activeAttempt.providerTurnId && (t.runAttemptId == null || t.runAttemptId === activeAttempt.id)) ?? null
      : turns.reduce<(typeof turns)[number] | null>(
          (best, t) => (t?.runAttemptId === activeAttempt.id && (!best || (t.ordinal ?? -Infinity) > (best.ordinal ?? -Infinity)) ? t : best),
          null,
        );
    const fromTurn = codexNativeIdFromRef(turn?.nativeThreadRef);
    if (fromTurn) return fromTurn;
    if (turn?.providerThreadId) {
      const turnPt = providerThreads.find((t) => t?.id === turn.providerThreadId) ?? null;
      if (turnPt && (!turnPt.driver || /codex/i.test(turnPt.driver))) {
        const fromTurnPt = codexNativeIdFromRef(turnPt.nativeThreadRef);
        if (fromTurnPt) return fromTurnPt;
      }
    }
    if (attemptProviderThread && (!attemptProviderThread.driver || /codex/i.test(attemptProviderThread.driver))) {
      const fromAttemptPt = codexNativeIdFromRef(attemptProviderThread.nativeThreadRef);
      if (fromAttemptPt) return fromAttemptPt;
    }
  }

  if (runProviderThread && (!runProviderThread.driver || /codex/i.test(runProviderThread.driver))) {
    const fromRunPt = codexNativeIdFromRef(runProviderThread.nativeThreadRef);
    if (fromRunPt) return fromRunPt;
  }

  return null;
}

export function parseCodexRetryBody(body: string | null | undefined, tsSec: number): CodexRetryInfo | null {
  if (typeof body !== "string" || !body) return null;
  // Strip tracing span prefix (`session_loop{...}:...}: `) when present so only the warning message is inspected.
  const idx = body.lastIndexOf("}:");
  const tail = idx >= 0 ? body.slice(idx + 2) : body;
  const reason = mapProviderReason({ message: tail });
  let retryAtMs: number | null = null;
  const m = DELAY_RE.exec(tail);
  if (m && Number.isFinite(tsSec) && tsSec > 0) {
    const amount = Number(m[1]);
    const unit = m[2].toLowerCase();
    const mult = unit === "ms" ? 1 : unit === "m" ? 60_000 : 1_000;
    const delayMs = amount * mult;
    if (Number.isFinite(delayMs) && delayMs > 0 && delayMs <= MAX_RETRY_DELAY_MS) {
      retryAtMs = Math.round(tsSec * 1000 + delayMs);
    }
  }
  if (reason === null && retryAtMs === null) return null;
  return { reason, retryAtMs };
}

export function lookupCodexRetry({ logPath, nativeThreadId, windowStartMs, windowEndMs }: LookupCodexRetryArgs): CodexRetryInfo | null {
  if (!logPath || !nativeThreadId || !NATIVE_THREAD_ID.test(nativeThreadId) || !Number.isFinite(windowStartMs) || !Number.isFinite(windowEndMs)) return null;
  let db: DatabaseSync | null = null;
  try {
    const st = lstatSync(logPath);
    if (!st.isFile()) return null;
    db = new DatabaseSync(logPath, { readOnly: true, timeout: 250 });
    const fromSec = Math.floor((windowStartMs - 15_000) / 1000);
    const toSec = Math.ceil((windowEndMs + 5_000) / 1000);
    const row = db.prepare(
      "SELECT ts, feedback_log_body FROM logs WHERE target = 'codex_core::responses_retry' AND level = 'WARN' AND thread_id = ? AND ts >= ? AND ts <= ? ORDER BY ts DESC, ts_nanos DESC, id DESC LIMIT 1",
    ).get(nativeThreadId, fromSec, toSec) as { ts?: unknown; feedback_log_body?: unknown } | undefined;
    if (!row || typeof row.ts !== "number") return null;
    return parseCodexRetryBody(typeof row.feedback_log_body === "string" ? row.feedback_log_body : null, row.ts);
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}
