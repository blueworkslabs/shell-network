// Read-only one-shot lookup in Codex's local SQLite log (~/.codex/logs_2.sqlite) for hidden first-retry warnings
// (`codex_core::responses_retry`) when a Codex turn goes silent for 5+ minutes (#115).
//
// Rules:
//   - Only called when a silence alert is about to fire for a Codex provider (never watched or polled continuously).
//   - Strictly read-only, non-symlink file check, short busy timeout, never throws or blocks the alert.
//   - Never returns raw provider log text or IDs: maps known errors via mapProviderReason() and parses only the
//     retry delay into an absolute retry timestamp.
//   - Matches by native Codex thread_id when projection exposes it; otherwise falls back to the silent time window
//     ONLY if unambiguous (all retry warnings in the window belong to one thread_id), failing closed on ambiguity.
import { lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { mapProviderReason } from "./stuck.ts";
import type { ModelSelection, Projection } from "./types.ts";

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

export function isCodexProvider(
  projection: Projection | null | undefined,
  runId: string | null | undefined,
  modelSelection: Pick<ModelSelection, "instanceId" | "model">,
): boolean {
  const run = runId ? projection?.runs?.find((r) => r?.id === runId) : undefined;
  const kind = run?.providerKind ?? projection?.thread?.session?.providerKind ?? projection?.session?.providerKind ?? null;
  if (typeof kind === "string" && /codex/i.test(kind)) return true;
  if (typeof run?.providerInstanceId === "string" && /codex/i.test(run.providerInstanceId)) return true;
  if (/codex/i.test(modelSelection.instanceId) || /codex/i.test(modelSelection.model)) return true;
  return false;
}

export function extractNativeThreadId(
  projection: Projection | null | undefined,
  runId: string | null | undefined,
): string | null {
  if (!projection) return null;
  const run = runId ? projection.runs?.find((r) => r?.id === runId) : undefined;
  const candidates: unknown[] = [
    run?.providerThreadId,
    run?.providerSessionId,
    projection.thread?.providerThreadId,
    projection.thread?.providerSessionId,
    projection.thread?.session?.providerThreadId,
    projection.thread?.session?.providerSessionId,
    projection.session?.providerThreadId,
    projection.session?.providerSessionId,
  ];
  if (Array.isArray(projection.sessions)) {
    const inst = run?.providerInstanceId;
    for (const s of projection.sessions) {
      if (inst && s?.providerInstanceId && s.providerInstanceId !== inst) continue;
      candidates.push(s?.providerThreadId, s?.providerSessionId);
    }
  }
  if (runId && Array.isArray(projection.runtimeRequests)) {
    const nodeIds = new Set((projection.nodes ?? []).filter((n) => n?.runId === runId).map((n) => n.id));
    for (const req of projection.runtimeRequests) {
      if (req?.nodeId && nodeIds.has(req.nodeId)) {
        candidates.push((req.responseCapability as { providerSessionId?: unknown } | null | undefined)?.providerSessionId);
      }
    }
  }
  for (const c of candidates) {
    if (typeof c === "string" && NATIVE_THREAD_ID.test(c.trim())) return c.trim();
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
  if (!logPath || !Number.isFinite(windowStartMs) || !Number.isFinite(windowEndMs)) return null;
  let db: DatabaseSync | null = null;
  try {
    const st = lstatSync(logPath);
    if (!st.isFile()) return null;
    db = new DatabaseSync(logPath, { readOnly: true, timeout: 250 });
    const fromSec = Math.floor((windowStartMs - 15_000) / 1000);
    const toSec = Math.ceil((windowEndMs + 5_000) / 1000);
    if (nativeThreadId) {
      const row = db.prepare(
        "SELECT ts, feedback_log_body FROM logs WHERE target = 'codex_core::responses_retry' AND level = 'WARN' AND thread_id = ? AND ts >= ? AND ts <= ? ORDER BY ts DESC, ts_nanos DESC, id DESC LIMIT 1",
      ).get(nativeThreadId, fromSec, toSec) as { ts?: unknown; feedback_log_body?: unknown } | undefined;
      if (!row || typeof row.ts !== "number") return null;
      return parseCodexRetryBody(typeof row.feedback_log_body === "string" ? row.feedback_log_body : null, row.ts);
    }
    const rows = db.prepare(
      "SELECT ts, thread_id, feedback_log_body FROM logs WHERE target = 'codex_core::responses_retry' AND level = 'WARN' AND ts >= ? AND ts <= ? ORDER BY ts DESC, ts_nanos DESC, id DESC LIMIT 10",
    ).all(fromSec, toSec) as { ts?: unknown; thread_id?: unknown; feedback_log_body?: unknown }[];
    if (!rows.length) return null;
    // Fail closed if multiple distinct Codex threads logged retries in the same window without a native thread_id match.
    const distinctThreads = new Set(rows.map((r) => (typeof r.thread_id === "string" && r.thread_id ? r.thread_id : "")));
    if (distinctThreads.size !== 1) return null;
    const newest = rows[0];
    if (typeof newest.ts !== "number") return null;
    return parseCodexRetryBody(typeof newest.feedback_log_body === "string" ? newest.feedback_log_body : null, newest.ts);
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}
