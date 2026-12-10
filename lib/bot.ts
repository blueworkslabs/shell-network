// One bot's bridge between one Discord channel and one t3 thread (one process per bot). Queue-only, through the durable
// buffer. Pure orchestration over injected adapters, so every crash point can be replayed offline.
//   discord: { createMessage(channelId, payload), typing(channelId), react(channelId, messageId, emoji), messagesAfter(channelId, afterId) }
//   session: () => token | null — the live gateway session (null while disconnected; a new token per READY/RESUMED)
//   t3:      { launch({ projectId, title, modelSelection }), findThreads({ projectId, title }) -> [{ threadId, title }], read(threadId),
//              projection(threadId), queue(threadId), send({ threadId, message, mode, clientRequestId }) }
// Rules (design + t3 stress-test findings):
//   - inbound: only `channelId`, only from `allowedAuthors` (sender allowlist, see SECURITY.md: only the user
//     and the allowed crew bots; anyone else is dropped before the buffer), only messages that mention the bot,
//     never from other bots unless allowedBots lists them; accepted
//     into the buffer first, acknowledged (reaction) only after the commit; dedupe by Discord message id;
//   - recovery: a durable watermark marks how far the channel history has been read contiguously
//     through REST; only backfill() moves it, page by page after each page is processed, never a live message. New
//     input is dispatched to t3 only after a catch-up completed within the current live gateway session, so a
//     message missed while down or disconnected is buffered before anything newer goes out;
//   - outbound to t3: `t3_thread_send` with mode "queue" only, one batch at a time (order guard), the batch's stable
//     clientRequestId on every resend; every send is logged with its mode (acceptance: no steer in the log);
//   - outbound to Discord: only `channelId`; the reply is the final assistant text of the batch's own completed run,
//     split into ≤1900-char parts, each posted with a per-part nonce + enforce_nonce and recorded, so a repeated post
//     after a crash is deduplicated by Discord (within its nonce window), looked up in the channel before a repeat
//     (marker set before the post; the search resumes across steps and only a search that reached the end of the
//     channel counts as "absent"), and never repeated after it was recorded. Replies post in batch order.
import { createHash, randomBytes } from "node:crypto";
import { reconcileBatch, messageIdMatchesRequest, settlement } from "./reconcile.ts";
import { stopClientRequestId } from "./allowlist.ts";
import { readArchivedTranscript } from "./t3-transcript.ts";
import { importTranscripts } from "./transcript-import.ts";
import { attachmentLines, attachmentNames, readStaged, removeSaved, removeStaged, saveInbound, type FetchFile, type StagedFile } from "./attachments.ts";
import { handoffInput, type ScheduleHandoff } from "./schedule-handoff.ts";
import { errText } from "./log.ts";
import {
  DEFAULT_LIMITS_MS, DEFAULT_LONG_TOOL_INFO_MS, DEFAULT_LONG_TOOL_STUCK_MS, DEFAULT_PENDING_REQUEST_ALERT_MS, DEFAULT_SILENT_TURN_ALERT_MS, DEFAULT_T3_APP_LABEL, REQUEST_KIND_LABELS,
  clearText, countRunToolCalls, findBlockingApproval, findBlockingRequest, findOpenToolItem, findProviderRetryState, findSilentTurn, hasRecentLiveProgress,
  longToolClearText, longToolInfoText, longToolStuckText,
  pendingRequestAlertText, pendingRequestClearText, pendingRequestStatusLine,
  providerRetryAlertText, providerRetryClearText, silentTurnAlertText, silentTurnClearText, stuckAlerts,
  type BlockingApprovalDetail, type StuckLimits,
} from "./stuck.ts";
import { extractNativeThreadId, isCodexProvider, lookupCodexRetry as defaultLookupCodexRetry, type CodexRetryInfo, type LookupCodexRetryArgs } from "./codexlog.ts";
import { MAX_INTERACTION_CONTENT } from "./discord.ts";
import type { ApprovalConfirmResult, ApprovalInspectResult } from "./commands.ts";
import type { SilentFeedback } from "./bots.ts";
import type { BatchLimit, Buffer } from "./buffer.ts";
import type { ApprovalDecision, ApprovalRequestKind, BatchRow, BlockingRequestKind, DiscordMessage, DiscordPort, InboundRow, Log, ModelSelection, OutboxRow, Projection, QueueList, ReadRun, T3Port, ThreadRead, Verdict } from "./types.ts";

// wake: not accepted, but the message left work for the step loop (an exchange-cap notice to post).
export interface AcceptResult { accepted: boolean; inserted?: boolean; reason?: string; wake?: boolean }
// What a person's bare mention (no text) stands for in the batch: an explicit bridge note, never invented user text.
export const BARE_MENTION_TEXT = "[bridge: a mention without text, i.e. go on with the conversation above]";
// What a `/new` becomes in the old thread: the wrap-up turn before the session is archived (#122: scoped per channel).
export const NEW_WRAPUP_PREFIX = "/new: this session is being archived and a fresh one starts after this turn.";
export function sanitizeChannelSlug(raw: string | null | undefined, fallbackId: string): string {
  const clean = (v: string | null | undefined): string =>
    (typeof v === "string" ? v : "")
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^[-_]+|[-_]+$/g, "")
      .slice(0, 64)
      .replace(/[-_]+$/g, "");
  return clean(raw) || clean(fallbackId) || "channel";
}
export function channelNotesDirFor({ dm, channelId, channelName, threadContext }: {
  dm?: boolean; channelId: string; channelName?: string; threadContext?: Pick<ThreadContext, "parentId" | "parentName">;
}): string {
  if (dm) return "memory/channels/dm";
  if (threadContext) return `memory/channels/${sanitizeChannelSlug(threadContext.parentName, threadContext.parentId)}`;
  return `memory/channels/${sanitizeChannelSlug(channelName, channelId)}`;
}
export const wrapupText = (notesDir: string): string =>
  `${NEW_WRAPUP_PREFIX} Write today's daily note in \`${notesDir}/YYYY-MM-DD.md\` (UTC date; what was done, decided, and left open), then reply with exactly NO_REPLY.`;
export const isWrapupText = (text: string): boolean => text.startsWith(NEW_WRAPUP_PREFIX);
// First batch of a fresh session: nothing carries over except what the agent wrote down (#122: scoped per channel).
export const freshSessionText = (notesDir: string): string =>
  `[Fresh session: the previous one was archived by /new and you remember nothing of it. If the message depends on earlier work, read the latest 1–2 notes in \`${notesDir}/\` before you answer; they are your continuity.]`;
// Deliberate NO_REPLY feedback on direct person mentions when nothing was posted (#82).
export const SILENT_NOTE_TEXT = "(chose not to reply)";
export const SILENT_REACTION_EMOJI = "🔇";
// Unread header: per-line cut, marked so the agent can tell the line is incomplete. Messages that mention the bot
// (e.g. a handoff the exchange cap held back) get Discord's whole message length, so a resumed bot reads them in full.
export const HEADER_LINE_MAX = 300;
export const HEADER_ADDRESSED_LINE_MAX = 2000;
const OWN_POSTS_MAX = 5;
const cutLine = (s: string, max: number) => {
  if (s.length <= max) return s;
  const cut = safeCut(s, max);
  return `${s.slice(0, cut)}… [+${s.length - cut} chars cut]`;
};
// phase "open" carries the reconcile verdict of the oldest open batch.
export type StepResult = { phase: "open" | "sent" | "catching-up" | "busy" | "idle" | "new" | "stop" | "closing"; batchId?: number } & Partial<Omit<Verdict, "batchId">>;
export interface ThreadContext {
  parentId: string;
  parentName: string;
  threadName: string;
  isPrivate?: boolean;
  starter?: { author: string; content: string } | null;
}
export interface ActiveThreadSummary {
  name: string;
  state: "active" | "closing";
  isPrivate: boolean;
  pendingJobs?: number;
}
type Found = { status: "found"; message: DiscordMessage } | { status: "absent" } | { status: "unknown" };
export interface BotOptions {
  name: string; conversationKey: string; channelId: string; channelName?: string; channelNameResolved?: boolean; onChannelNameChange?: (name: string) => void; threadLabel?: string; botUserId: string | null; botRoleId?: string | null; allowedAuthors: string[]; projectId: string; modelSelection: ModelSelection;
  buffer: Buffer; t3: T3Port; discord: DiscordPort; log: Log; now?: () => number;
  typingEveryMs?: number; session?: () => unknown; backfillEveryMs?: number; searchPagesPerStep?: number; stuckLimits?: StuckLimits;
  // Blocking t3 approval/input alert threshold and app location label (#108)
  pendingRequestAlertMs?: number; t3AppLabel?: string;
  // Silent live turn alert threshold and optional Codex log lookup for hidden first-retry reasons (#115)
  silentTurnAlertMs?: number; codexLogPath?: string; lookupCodexRetry?: (args: LookupCodexRetryArgs) => CodexRetryInfo | null;
  // Long-running open tool/process thresholds (#119): informational notice (default 30 min) and real stuck alert (default 2 h)
  longToolInfoMs?: number; longToolStuckMs?: number;
  // Bot-to-bot: other crew bots this bot takes mentions from, the bot-to-bot exchange cap (0 = off) and the unread header
  allowedBots?: { id: string; name: string; talkOnly?: boolean }[]; exchangeCap?: number; headerMaxMessages?: number; headerMaxChars?: number;
  // Visible feedback on deliberate NO_REPLY to a person's direct mention when nothing was posted (#82): note (default), reaction, or off
  silentFeedback?: SilentFeedback;
  // the bot's DM with the user: every message of an allowlisted person is addressed to the bot (no mention needed)
  dm?: boolean;
  // Discord thread conversation (#77): parent channel context and optional starter message
  threadContext?: ThreadContext;
  // parent channels: active Discord thread conversations for `/status`
  activeThreads?: () => ActiveThreadSummary[];
  // the bot's notes root (the tool's DISCORD_TOOL_NOTES): archived sessions are exported into its sessions/ (#50); none = no export
  notesRoot?: string;
  // where the Discord tool stages the files of a tool post for this bridge to upload (lib/attachments.ts); none = tool posts with files are dropped
  attachmentsDir?: string;
  // where images of accepted messages are saved for the agent to open (BRIDGE_WORKSPACE/.inbox, #59); none = links only
  inboxDir?: string; fetchFile?: FetchFile;
  // dedicated single Discord user id allowed to run /approve, /deny and their confirmation buttons (#110); null = disabled
  approvalOwnerId?: string | null;
  // runtime info shown in /status (#99): bridge process start time and short commit SHA (optional)
  startedAt?: number; version?: string | null;
}

const PART = 1900;
// Discord's answers that mean "this request will never be accepted as it is": the outbox drops such a post after
// REFUSE_LIMIT tries (401 is not among them: a bad token stops the whole bridge).
const REFUSED = new Set([400, 403, 404, 413]), REFUSE_LIMIT = 3;
// A /new whose archive or confirm stage has not finished after this long raises a stuck alert.
export const RESET_STUCK_MS = 10 * 60_000;
// Ephemeral /approve and /deny confirmation buttons stay valid for 5 minutes (single use, #110).
export const APPROVAL_CONFIRM_TTL_MS = 5 * 60_000;
// Must match lib/discord.ts MAX_INTERACTION_CONTENT: approval previews are never truncated; anything longer is directed to t3 (#110).
export const MAX_APPROVAL_PREVIEW_CHARS = MAX_INTERACTION_CONTENT;
// The agents' "nothing to post" final (OpenClaw convention): exactly NO_REPLY, surrounding whitespace ignored.
export const isNoReply = (text: unknown): boolean => String(text ?? "").trim() === "NO_REPLY";
// Markdown images of local paths (`![x](/abs/path.png)`, `![x](<...>)` around such a path, `![x](file:...)`, with an
// optional title) are removed from a final before the checks: Discord cannot show them, and a final that is NO_REPLY
// plus such an image (an agent pointing at a file it made) counts as NO_REPLY (#79). Images on the web (`https://`)
// stay, and so does anything in code (fenced blocks, inline code of any backtick run) or escaped (`\![...]`). A final
// without such an image is returned as it is; with one, only the image goes, plus its line when nothing else was on it.
// Known gaps, left as they are: reference-style images (`![x][ref]`), HTML `<img>`, paths with nested parentheses,
// relative paths, and inline code spans that run over a line break.
const LOCAL_PATH = String.raw`(?:[^\s()<>]|\([^\s()]*\))+`; // one level of parentheses, as in chart(1).png
const LOCAL_IMAGE = String.raw`!\[[^\]\n]*\]\(\s*(?:<(?:\/|file:)[^>\n]*>|(?:\/|file:)${LOCAL_PATH})(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\)`;
// left to right: code and escapes are consumed as they are, so an image inside them is never seen
const SKIP = String.raw`\`{3,}[\s\S]*?(?:\`{3,}|$)|~{3,}[\s\S]*?(?:~{3,}|$)|(\`+)[^\n]*?(?<!\`)\1(?!\`)|\\.`;
const SCAN = new RegExp(`(?:${SKIP})|(${LOCAL_IMAGE})`, "gi");
const GONE = "\u0000";
export function withoutLocalImages(text: unknown): string {
  const t = String(text ?? "");
  let hit = false;
  const marked = t.replace(SCAN, (m: string, _ticks: string | undefined, image: string | undefined) => (image ? ((hit = true), GONE) : m));
  if (!hit) return t;
  return marked.split("\n").filter((line) => !(line.includes(GONE) && !line.split(GONE).join("").trim())).join("\n").split(GONE).join("");
}
// A reply that ends with the sentinel after real text ("...the answer.\n\nNO_REPLY"): the answer is posted, the sentinel is not.
export const withoutNoReply = (text: unknown): string => String(text ?? "").replace(/(?:^|\r?\n)[ \t]*NO_REPLY\s*$/, "");
type CodeFence = { marker: string; reopen: string };
const FENCE_OPEN = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/;
// Never split a reply so a part contains only Discord mentions/whitespace (e.g. a bare bot handoff mention).
const hasBody = (s: string): boolean => s.replace(/<@[!&]?\d+>/g, "").trim().length > 0;
// Never cut between a UTF-16 high surrogate (0xD800..0xDBFF) and low surrogate (0xDC00..0xDFFF).
function safeCut(s: string, idx: number): number {
  if (idx <= 1 || idx >= s.length) return idx;
  const prev = s.charCodeAt(idx - 1), cur = s.charCodeAt(idx);
  return prev >= 0xd800 && prev <= 0xdbff && cur >= 0xdc00 && cur <= 0xdfff ? idx - 1 : idx;
}
function updateFence(line: string, open: CodeFence | null): CodeFence | null {
  const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (!open) {
    const m = FENCE_OPEN.exec(clean);
    if (!m) return null;
    const marker = m[1], info = m[2].trimEnd();
    if (marker[0] === "`" && info.includes("`")) return null;
    return { marker, reopen: `${marker}${info}` };
  }
  const ch = open.marker[0];
  const closeRe = new RegExp(`^[ \\t]{0,3}${ch}{${open.marker.length},}[ \\t]*$`);
  return closeRe.test(clean) ? null : open;
}
function fenceAtEnd(text: string, initial: CodeFence | null): CodeFence | null {
  let open = initial;
  for (const line of text.split("\n")) open = updateFence(line, open);
  return open;
}
// Inline backtick code spans `[start, end)` on non-fenced lines within `text`, used to avoid splitting mid-span
// when the whole span fits in the next part.
function inlineCodeSpans(text: string, initial: CodeFence | null): [number, number][] {
  const spans: [number, number][] = [];
  let open = initial, offset = 0;
  for (const line of text.split("\n")) {
    const wasOpen = open;
    open = updateFence(line, open);
    if (!wasOpen && !open) {
      let i = 0;
      while (i < line.length) {
        if (line[i] !== "`") { i++; continue; }
        let run = 1;
        while (i + run < line.length && line[i + run] === "`") run++;
        let j = i + run, found = -1;
        while (j < line.length) {
          if (line[j] !== "`") { j++; continue; }
          let closeRun = 1;
          while (j + closeRun < line.length && line[j + closeRun] === "`") closeRun++;
          if (closeRun === run) { found = j + closeRun; break; }
          j += closeRun;
        }
        if (found !== -1) { spans.push([offset + i, offset + found]); i = found; }
        else i += run;
      }
    }
    offset += line.length + 1;
  }
  return spans;
}
function pickSplit(rest: string, limit: number, max: number, open: CodeFence | null): { cut: number; next: number } {
  const win = rest.slice(0, limit);
  // Prefer paragraph break outside an open fence, then line break, then space (outside fitting inline code spans), then hard cut.
  for (let pos = win.length; pos > 0;) {
    const para = win.lastIndexOf("\n\n", pos - 1);
    if (para <= 0) break;
    const head = rest.slice(0, para);
    if (hasBody(head) && fenceAtEnd(head, open) === null) return { cut: para, next: para + 2 };
    pos = para;
  }
  for (let pos = win.length; pos > 0;) {
    const nl = win.lastIndexOf("\n", pos - 1);
    if (nl <= 0) break;
    const head = rest.slice(0, nl);
    // Avoid splitting immediately after a leading opening fence line (would emit an empty code block) or leaving only mentions.
    const onlyOpeningFence = !open && fenceAtEnd(head, null) !== null && head.lastIndexOf("\n") === -1;
    if (!onlyOpeningFence && hasBody(head)) return { cut: nl, next: nl + 1 };
    pos = nl;
  }
  const firstNl = rest.indexOf("\n");
  const hasOpeningFence = !open && firstNl > 0 && updateFence(rest.slice(0, firstNl), null) !== null;
  const spans = inlineCodeSpans(rest.slice(0, Math.min(rest.length, limit + max)), open);
  for (let sp = win.lastIndexOf(" "); sp > 0; sp = win.lastIndexOf(" ", sp - 1)) {
    if (hasOpeningFence && sp < firstNl) break;
    if (!hasBody(rest.slice(0, sp))) break;
    if (spans.some(([a, b]) => a < sp && sp < b && b - a <= max)) continue;
    return { cut: sp, next: sp + 1 };
  }
  const hard = safeCut(rest, limit);
  return { cut: hard, next: hard };
}
// Legacy fixed-offset splitter kept solely to finish partially persisted pre-upgrade replies/relays without overlap.
function splitFixed(text: unknown, max = PART): string[] {
  const t = String(text ?? "").trim() || "(finished without a text reply)";
  const parts: string[] = [];
  for (let i = 0; i < t.length; i += max) parts.push(t.slice(i, i + max));
  return parts;
}
// Split a Discord reply into parts of at most `max` characters (default PART = 1900, under Discord's 2000 limit).
// Short messages stay unchanged; longer ones prefer paragraph, line, then space boundaries, preserve inline code
// spans and UTF-16 surrogate pairs, never isolate bare mentions, and close/reopen fenced code blocks (#85).
export function splitReply(text: unknown, max = PART): string[] {
  const t = String(text ?? "").trim() || "(finished without a text reply)";
  if (t.length <= max) return [t];
  const parts: string[] = [];
  let rest = t;
  let open: CodeFence | null = null;
  while (rest.length > 0) {
    const safeOpen = open && open.marker.length * 2 + 4 < max
      ? (open.reopen.length + open.marker.length + 3 < max ? open : { marker: open.marker, reopen: open.marker })
      : null;
    const prefix = safeOpen ? `${safeOpen.reopen}\n` : "";
    if (prefix.length + rest.length <= max) {
      parts.push(prefix + rest);
      break;
    }
    let limit = Math.max(1, max - prefix.length);
    let cut = limit, next = limit;
    let endFence: CodeFence | null = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      ({ cut, next } = pickSplit(rest, limit, max, safeOpen));
      endFence = fenceAtEnd(rest.slice(0, cut), safeOpen);
      // If a split lands immediately after an opening fence line (no code lines yet), move that fence line to the next part.
      if (endFence && safeOpen === null) {
        const lastNl = rest.slice(0, cut).lastIndexOf("\n");
        if (lastNl > 0 && fenceAtEnd(rest.slice(0, lastNl), null) === null && hasBody(rest.slice(0, lastNl))) {
          cut = lastNl;
          next = lastNl + 1;
          endFence = null;
        }
      }
      const closeLen = endFence && endFence.marker.length * 2 + 4 < max ? endFence.marker.length + 1 : 0;
      if (prefix.length + cut + closeLen <= max) break;
      limit = Math.max(1, max - prefix.length - closeLen);
    }
    const head = rest.slice(0, cut);
    const usableEnd = endFence && endFence.marker.length * 2 + 4 < max ? endFence : null;
    const close = usableEnd ? `\n${usableEnd.marker}` : "";
    parts.push(prefix + head + close);
    open = usableEnd;
    rest = rest.slice(next);
    if (!open && !rest.trim()) break;
  }
  return parts;
}
const byId = (a: { id: string }, b: { id: string }) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0);
const PAGE = 100;
const DISCORD_EPOCH = 1420070400000n;
const snowflakeAt = (ms: number): bigint => (BigInt(Math.max(0, Math.floor(ms)) ) - DISCORD_EPOCH) << 22n;

export function makeBot({ name, conversationKey, channelId, channelName, channelNameResolved, onChannelNameChange, threadLabel, botUserId, botRoleId = null, allowedAuthors, projectId, modelSelection, buffer, t3, discord, log, now = () => Date.now(),
  typingEveryMs = 8000, session = () => "offline-test", backfillEveryMs = 60_000, searchPagesPerStep = 20, stuckLimits = DEFAULT_LIMITS_MS,
  pendingRequestAlertMs = DEFAULT_PENDING_REQUEST_ALERT_MS, t3AppLabel = DEFAULT_T3_APP_LABEL,
  silentTurnAlertMs = DEFAULT_SILENT_TURN_ALERT_MS, codexLogPath, lookupCodexRetry = defaultLookupCodexRetry,
  longToolInfoMs = DEFAULT_LONG_TOOL_INFO_MS, longToolStuckMs = DEFAULT_LONG_TOOL_STUCK_MS,
  allowedBots = [], exchangeCap = 2, silentFeedback = "note", headerMaxMessages = 20, headerMaxChars = 4000, attachmentsDir, inboxDir, fetchFile, approvalOwnerId = null, dm = false, threadContext, activeThreads, notesRoot, startedAt, version = null }: BotOptions) {
  const K = (k: string) => `${conversationKey}:${k}`;
  if (!Array.isArray(allowedAuthors) || !allowedAuthors.length || !allowedAuthors.every((a: unknown) => typeof a === "string" && /^\d+$/.test(a))) {
    throw new Error("makeBot: allowedAuthors must be a non-empty list of Discord user ids");
  }
  const allowed = new Set<string | undefined>(allowedAuthors);
  if (approvalOwnerId !== null && (typeof approvalOwnerId !== "string" || !/^\d{1,25}$/.test(approvalOwnerId) || !allowed.has(approvalOwnerId))) {
    throw new Error("makeBot: approvalOwnerId must be a single Discord user id in allowedAuthors");
  }
  if (!allowedBots.every((b) => /^\d+$/.test(b.id) && typeof b.name === "string" && b.name)) throw new Error("makeBot: allowedBots must be { id, name } with Discord user ids");
  if (!Number.isInteger(exchangeCap) || exchangeCap < 0) throw new Error("makeBot: exchangeCap must be an integer >= 0 (0 = off)");
  const bots = new Map(allowedBots.map((b) => [b.id, b.name]));
  let lastTyping = 0;
  const lastVerdict = new Map<number, string>(); // batchId -> "state/action", so the log records changes, not every tick
  const typing = async () => {
    if (now() - lastTyping < typingEveryMs) return;
    lastTyping = now();
    try { await discord.typing(channelId); } catch {}
  };
  const state: { botUserId: string | null } = { botUserId };
  let currentChannelName: string | undefined = channelName;
  let currentThreadLabel: string | undefined = threadLabel;
  let nameResolved = dm || Boolean(threadContext) ? true : (channelNameResolved ?? (channelName !== channelId));
  let resolveNameInFlight: Promise<void> | null = null;
  const channelNotesDir = () => channelNotesDirFor({ dm, channelId, channelName: currentChannelName, threadContext });
  // What this bot's Discord tool (bin/discord-tool.ts) works with: the one channel, this bot, the crew it may name,
  // the cap. Published whenever the bot's own user id is known (and re-published when a guild channel name changes, #121).
  const channelMeta = () => dm
    ? { kind: "dm" as const }
    : threadContext
      ? { kind: threadContext.isPrivate ? "private_thread" as const : "thread" as const, parentId: threadContext.parentId, parentName: threadContext.parentName, ...(threadContext.isPrivate ? {} : { name: threadContext.threadName }) }
      : { kind: "channel" as const, ...(currentChannelName ? { name: currentChannelName } : {}) };
  const publishToolConfig = () => { if (state.botUserId && !buffer.kvGet(K("threadClosing"))) buffer.setToolConfig(conversationKey, { channelId, botUserId: state.botUserId, crew: allowedBots, exchangeCap, people: allowedAuthors, channelMeta: channelMeta() }); };
  publishToolConfig();
  function setChannelName(nextName: string): boolean {
    if (dm || threadContext) return false;
    const trimmed = typeof nextName === "string" ? nextName.trim() : "";
    if (!trimmed) return false;
    nameResolved = true;
    if (trimmed === currentChannelName) return false;
    const previous = currentChannelName ?? null;
    if (currentThreadLabel === `${name} #${currentChannelName ?? channelId}`) currentThreadLabel = `${name} #${trimmed}`;
    currentChannelName = trimmed;
    publishToolConfig();
    onChannelNameChange?.(trimmed);
    log.emit("bridge.channel_name_updated", { bot: name, channelId, previous, name: trimmed });
    return true;
  }
  async function maybeResolveChannelName(): Promise<void> {
    if (nameResolved || dm || threadContext) return;
    if (resolveNameInFlight) return resolveNameInFlight;
    resolveNameInFlight = (async () => {
      try {
        const ch = await discord.getChannel(channelId);
        if (nameResolved) return;
        const resolved = typeof ch?.name === "string" ? ch.name.trim() : "";
        if (resolved) setChannelName(resolved);
      } catch (e) {
        log.emit("bridge.channel_name_retry_failed", { bot: name, channelId, error: errText(e) });
      }
    })().finally(() => { resolveNameInFlight = null; });
    return resolveNameInFlight;
  }
  // catch-up gate: caughtUp = the session token in which the last complete catch-up ran (null = not caught up)
  const catchUp: { caughtUp: unknown; inFlight: Promise<number> | null; lastAt: number } = { caughtUp: null, inFlight: null, lastAt: 0 };
  const gateOpen = () => catchUp.inFlight === null && catchUp.caughtUp !== null && catchUp.caughtUp === session();

  const roleRe = () => new RegExp(`<@&${botRoleId}>`, "g");
  const mentionRe = () => new RegExp(`<@!?${state.botUserId}>`, "g");
  // Acknowledge an accepted row (reaction), then mark it. Runs only after the row's commit; rows whose ack was lost
  // in a crash are retried by step(). A message that no longer exists (404) counts as acknowledged.
  async function ack(row: InboundRow): Promise<void> {
    try {
      if (row.source === "discord") await discord.react(channelId, row.source_message_id, "👀"); // an interaction is answered by its own reply
      buffer.markAcked(row.id);
    } catch (e) {
      const status = (e as { status?: number } | null)?.status;
      if (status === 404) buffer.markAcked(row.id);
      log.emit("bridge.ack_failed", { bot: name, sourceMessageId: row.source_message_id, status: status ?? null, error: errText(e) });
    }
  }

  // ---- /new: archive this bot's session and start a fresh one ----
  // An allowlisted person's message that is exactly `/new` (this bot's mention optional, none needed) starts a reset,
  // kept in kv `reset` = { id (the message), stage, oldThread?, oldTitle?, newTitle? }:
  //   drain    messages before the /new go to the old thread as usual; later ones wait (buffer, limit)
  //   wrapup   the /new itself is sent as one batch (wrapupText: write the channel's daily note)
  //   handoff  after the wrap-up, if the old thread owns jobs: launch the replacement, ask it to rebind,
  //            verify all bindings, and drain outstanding old-thread work before archiving
  //   archive  archive the old thread, then persist the archive record and promote the replacement (or let
  //            ensureThread launch one for a conversation without standing jobs)
  //   confirm  the fresh thread is bound: one confirmation (outbox `new:<id>`), reset done (kv `resetSeen`)
  // A `/new` ignored while one is pending is recorded in kv `resetSeen` (the newest `/new` id handled or ignored).
  // A crash between the t3 call and the transaction repeats the archive call; t3 refuses it, and a thread that reads as archived counts as done.
  type Reset = { id: string; source?: "discord" | "interaction"; stage: "drain" | "wrapup" | "handoff" | "archive" | "confirm"; oldThread?: string; oldTitle?: string | null; newTitle?: string;
    stageSince?: number; lastError?: string; handoff?: ScheduleHandoff; handoffSent?: boolean; handoffArchiveReady?: boolean; jobsPending?: number };
  const maxId = (a: string | null, b: string): string => (a !== null && BigInt(a) > BigInt(b) ? a : b);
  const resetState = (): Reset | null => { const v = buffer.kvGet(K("reset")); return v ? (JSON.parse(v) as Reset) : null; };
  // stageSince: when the current stage began (kept while the stage stays the same), for the stuck alert and /status
  const saveReset = (r: Reset) => {
    const cur = resetState();
    const stageSince = cur && cur.id === r.id && cur.stage === r.stage ? (cur.stageSince ?? now()) : now();
    buffer.kvSet(K("reset"), JSON.stringify({ ...r, stageSince, ...(cur?.stage !== r.stage ? { lastError: undefined } : {}) }));
  };
  function isNewCommand(msg: DiscordMessage): boolean {
    const noUser = String(msg.content ?? "").replace(mentionRe(), "");
    return (botRoleId ? noUser.replace(roleRe(), "") : noUser).trim() === "/new";
  }
  // `/new` as a message (source "discord", id = the message) or as a slash command (source "interaction", id = the
  // interaction): the same reset either way. An interaction id is not a message, so nothing replies to it or reacts on it.
  function requestNew(cmd: { id: string; author: string; receivedAt: number; source: "discord" | "interaction" }): AcceptResult {
    if (buffer.kvGet(K("threadClosing"))) return { accepted: false, reason: "thread closing" };
    const seen = buffer.kvGet(K("resetSeen"));
    const cur = resetState();
    if (cur?.id !== cmd.id) {
      if (seen && BigInt(cmd.id) <= BigInt(seen)) return { accepted: false, reason: "new already handled" };
      if (cur) { // ignored while one is pending, and remembered, so a replay after it finished does not start another
        buffer.kvSet(K("resetSeen"), maxId(seen, cmd.id));
        return { accepted: false, reason: "new pending" };
      }
    }
    // state and row together; a redelivery of the same message finds both (or completes whichever is missing)
    const r = buffer.atomically(() => {
      if (!cur) saveReset({ id: cmd.id, source: cmd.source, stage: "drain" });
      // a command is a person's word like a message: it resets the exchange cap, also for the Discord tool's budget
      if (cmd.source === "interaction") buffer.recordResetBoundary(cmd.id, channelId);
      return buffer.accept({ source: cmd.source, sourceMessageId: cmd.id, conversationKey, author: cmd.author, text: wrapupText(channelNotesDir()), receivedAt: cmd.receivedAt, channelId });
    });
    log.emit("bridge.new_command", { bot: name, sourceMessageId: cmd.id, source: cmd.source, inserted: r.inserted });
    return { accepted: true, inserted: r.inserted };
  }
  const acceptNew = (msg: DiscordMessage & { id: string }): AcceptResult =>
    requestNew({ id: msg.id, author: msg.author?.username ?? "user", receivedAt: Date.parse(msg.timestamp as string) || now(), source: "discord" });
  // for /status: how long a reset has hung in archive/confirm, and why (a fixed text)
  const resetTrouble = (rs: Reset): string => {
    if (rs.stage !== "archive" && rs.stage !== "confirm" && rs.stage !== "handoff") return "";
    const min = Math.floor((now() - (rs.stageSince ?? now())) / 60_000);
    const why = rs.lastError ?? (rs.stage === "confirm" ? "the fresh session is not started yet" : "");
    return min >= 1 || why ? `, for ${min} min${why ? `: ${why}` : ""}` : "";
  };
  // ---- /stop: interrupt the bound thread's running turn ----
  // Persisted in kv `stop` while in flight so a crash cannot lose the stop or re-escalate an interrupted batch, and so
  // the MCP allowlist admits `t3_thread_interrupt` only while stage === "interrupt" for this stop's recorded runId and clientRequestId.
  type Stop = { id: string; threadId: string; runId: string; author: string; requestedAt: number; stage: "interrupt" | "wait" };
  type LastStop = { at: number; by: string };
  const stopState = (): Stop | null => { const v = buffer.kvGet(K("stop")); return v ? (JSON.parse(v) as Stop) : null; };
  const saveStop = (s: Stop) => buffer.kvSet(K("stop"), JSON.stringify(s));
  const lastStopState = (): LastStop | null => { const v = buffer.kvGet(K("lastStop")); return v ? (JSON.parse(v) as LastStop) : null; };
  const readHead = (threadId: string): Promise<ThreadRead> => (t3.readHead ? t3.readHead(threadId) : t3.read(threadId));
  const activeRunId = (read: ThreadRead): string | null =>
    (typeof read.thread?.activeRunId === "string" && read.thread.activeRunId)
    || (read.recentRuns ?? []).findLast((r) => !TERMINAL.has(r.status) && r.status !== "queued")?.runId
    || null;
  async function requestStop(cmd: { id: string; author: string; receivedAt: number }): Promise<AcceptResult> {
    const seen = buffer.kvGet(K("stopSeen"));
    const cur = stopState();
    if (cur?.id === cmd.id) return { accepted: true, inserted: false };
    if (seen && BigInt(cmd.id) <= BigInt(seen)) return { accepted: false, reason: "stop already handled" };
    if (cur) {
      buffer.kvSet(K("stopSeen"), maxId(seen, cmd.id));
      return { accepted: false, reason: "stop pending" };
    }
    const threadId = buffer.kvGet(K("threadId"));
    if (!threadId) return { accepted: false, reason: "not started" };
    const read = await readHead(threadId);
    const runId = activeRunId(read);
    const after = stopState();
    if (after?.id === cmd.id) return { accepted: true, inserted: false };
    if (after) return { accepted: false, reason: "stop pending" };
    if (!runId) {
      buffer.kvSet(K("stopSeen"), maxId(buffer.kvGet(K("stopSeen")), cmd.id));
      return { accepted: false, reason: "idle" };
    }
    buffer.atomically(() => {
      buffer.recordResetBoundary(cmd.id, channelId);
      saveStop({ id: cmd.id, threadId, runId, author: cmd.author, requestedAt: cmd.receivedAt, stage: "interrupt" });
    });
    log.emit("bridge.stop_command", { bot: name, sourceMessageId: cmd.id, threadId, runId });
    return { accepted: true, inserted: true };
  }

  // ---- /approve and /deny (#110): ephemeral confirmation + single-use accept/decline ----
  type ApprovalConfirmRecord = {
    nonce: string;
    action: "approve" | "deny";
    userId: string;
    author: string;
    threadId: string;
    runId: string;
    requestId: string;
    kind: ApprovalRequestKind;
    previewSha256: string;
    createdAt: number;
    expiresAt: number;
  };
  const APPROVAL_CONFIRM_PREFIX = K("approvalConfirm:");
  const APPROVAL_CONFIRM_MAX = 20;
  const approvalConfirmKey = (nonce: string) => `${APPROVAL_CONFIRM_PREFIX}${nonce}`;
  const previewFingerprint = (d: Pick<BlockingApprovalDetail, "kind" | "prompt" | "cwd" | "threadWorktreePath" | "appName" | "reason">) =>
    createHash("sha256").update(JSON.stringify([
      d.kind,
      d.prompt,
      d.cwd,
      d.cwd === null ? d.threadWorktreePath : null,
      d.appName,
      d.reason,
    ])).digest("hex");
  function pruneApprovalConfirms(): void {
    const t = now();
    const rows = buffer.kvWithPrefix(APPROVAL_CONFIRM_PREFIX);
    const live: { key: string; createdAt: number }[] = [];
    for (const r of rows) {
      try {
        const rec = JSON.parse(r.value) as Partial<ApprovalConfirmRecord>;
        if (typeof rec.expiresAt !== "number" || rec.expiresAt <= t) buffer.kvDelete(r.key);
        else live.push({ key: r.key, createdAt: typeof rec.createdAt === "number" ? rec.createdAt : 0 });
      } catch {
        buffer.kvDelete(r.key);
      }
    }
    if (live.length >= APPROVAL_CONFIRM_MAX) {
      live.sort((a, b) => a.createdAt - b.createdAt);
      for (const old of live.slice(0, live.length - APPROVAL_CONFIRM_MAX + 1)) buffer.kvDelete(old.key);
    }
  }
  const safeInline = (s: string) => s.replace(/[\r\n`]+/g, " ").trim();
  const oneLine = (s: string) => s.replace(/\r?\n/g, " ").trim();

  async function inspectApproval({ action, userId, author }: { action: "approve" | "deny"; userId: string; author: string }): Promise<ApprovalInspectResult> {
    if (!approvalOwnerId || !t3.respondApproval) return { ok: false, text: "Approvals from Discord are not enabled for this bot." };
    if (userId !== approvalOwnerId) return { ok: false, text: "Not allowed." };
    const threadId = buffer.kvGet(K("threadId"));
    if (!threadId) return { ok: false, text: "Nothing is pending approval (no session started yet)." };
    let projection: Projection;
    try {
      projection = await t3.projection(threadId);
    } catch (e) {
      log.emit("bridge.approval_inspect_failed", { bot: name, action, error: errText(e) });
      return { ok: false, text: "Could not read the current pending request from t3 right now. Try again in a moment." };
    }
    const pending = findBlockingApproval(projection);
    if (!pending) return { ok: false, text: "No pending approval for this bot in this channel." };
    // Never offer confirmation unless the exact action can be rendered verbatim without truncation (#110).
    if (!pending.prompt) {
      log.emit("bridge.approval_preview_incomplete", { bot: name, action, reason: "missing_prompt", kind: pending.kind, requestId: pending.requestId });
      return { ok: false, text: `Cannot show the exact pending action for this ${REQUEST_KIND_LABELS[pending.kind]} in Discord. Review and answer it in ${t3AppLabel}.` };
    }
    if (pending.prompt.includes("```")) {
      log.emit("bridge.approval_preview_incomplete", { bot: name, action, reason: "unrenderable_prompt", kind: pending.kind, requestId: pending.requestId });
      return { ok: false, text: `Cannot show the exact pending action verbatim in Discord. Review and answer it in ${t3AppLabel}.` };
    }
    if (pending.cwd !== null && /[\r\n`]/.test(pending.cwd)) {
      log.emit("bridge.approval_preview_incomplete", { bot: name, action, reason: "unrenderable_cwd", kind: pending.kind, requestId: pending.requestId });
      return { ok: false, text: `Cannot show the exact pending action verbatim in Discord. Review and answer it in ${t3AppLabel}.` };
    }
    const cwdLine = pending.cwd !== null
      ? `Working directory: \`${pending.cwd}\``
      : "Working directory: unknown (not reported by t3 for this request)";
    const baseLines = (extra: string[] = []) => [
      action === "approve" ? "**Confirm approve (once)?**" : "**Confirm deny?**",
      `Agent: ${name}`,
      `Type: ${REQUEST_KIND_LABELS[pending.kind]}`,
      ...(pending.appName ? [`App: ${oneLine(pending.appName)}`] : []),
      cwdLine,
      ...extra,
      `Request:\n\`\`\`\n${pending.prompt}\n\`\`\``,
      ...(pending.reason ? [`Reason: ${oneLine(pending.reason)}`] : []),
      "Bound to this specific pending request only (single use; expires in 5 min).",
    ].join("\n");
    let text = baseLines();
    if (text.length > MAX_APPROVAL_PREVIEW_CHARS) {
      log.emit("bridge.approval_preview_incomplete", { bot: name, action, reason: "too_long", kind: pending.kind, requestId: pending.requestId, length: text.length });
      return { ok: false, text: `Cannot show the full pending ${REQUEST_KIND_LABELS[pending.kind]} in Discord (too long for one message). Review and answer it in ${t3AppLabel}.` };
    }
    if (pending.cwd === null && pending.threadWorktreePath && !/[\r\n`]/.test(pending.threadWorktreePath)) {
      const withWorktree = baseLines([`Thread worktree: \`${pending.threadWorktreePath}\``]);
      if (withWorktree.length <= MAX_APPROVAL_PREVIEW_CHARS) text = withWorktree;
    }
    const nonce = randomBytes(8).toString("hex");
    const t = now();
    const record: ApprovalConfirmRecord = {
      nonce, action, userId, author, threadId, runId: pending.runId, requestId: pending.requestId,
      kind: pending.kind, previewSha256: previewFingerprint(pending), createdAt: t, expiresAt: t + APPROVAL_CONFIRM_TTL_MS,
    };
    buffer.atomically(() => {
      pruneApprovalConfirms();
      buffer.kvSet(approvalConfirmKey(nonce), JSON.stringify(record));
    });
    return {
      ok: true,
      text,
      buttons: [
        { custom_id: `apv:confirm:${nonce}`, label: action === "approve" ? "Confirm Approve (once)" : "Confirm Deny", style: action === "approve" ? 3 : 4 },
        { custom_id: `apv:cancel:${nonce}`, label: "Cancel", style: 2 },
      ],
    };
  }

  function isWrongApprovalUser(nonce: string, userId: string): boolean {
    const raw = buffer.kvGet(approvalConfirmKey(nonce));
    if (!raw) return false;
    try {
      const rec = JSON.parse(raw) as Partial<ApprovalConfirmRecord>;
      return typeof rec.userId === "string" && rec.userId !== userId && typeof rec.expiresAt === "number" && rec.expiresAt > now();
    } catch {
      return false;
    }
  }

  function cancelApproval({ nonce, userId }: { nonce: string; userId: string }): ApprovalConfirmResult {
    if (!approvalOwnerId || !t3.respondApproval) return { ok: false, text: "Approvals from Discord are not enabled for this bot." };
    if (userId !== approvalOwnerId) return { ok: false, text: "Not allowed.", keepButtons: true };
    const key = approvalConfirmKey(nonce);
    return buffer.atomically(() => {
      const raw = buffer.kvGet(key);
      if (!raw) return { ok: false, text: "That confirmation is no longer active (already used or expired)." };
      let rec: ApprovalConfirmRecord;
      try { rec = JSON.parse(raw) as ApprovalConfirmRecord; } catch { buffer.kvDelete(key); return { ok: false, text: "That confirmation is no longer active." }; }
      if (rec.expiresAt <= now()) { buffer.kvDelete(key); return { ok: false, text: "That confirmation expired." }; }
      if (rec.userId !== userId) return { ok: false, text: "Only the user who ran the command can confirm it.", keepButtons: true };
      buffer.kvDelete(key);
      log.emit("bridge.approval_cancelled", { bot: name, action: rec.action, userId, requestId: rec.requestId, runId: rec.runId });
      return { ok: true, text: "Cancelled. The pending request was not answered." };
    });
  }

  async function confirmApproval({ nonce, userId, author }: { nonce: string; userId: string; author: string }): Promise<ApprovalConfirmResult> {
    if (!approvalOwnerId || !t3.respondApproval) return { ok: false, text: "Approvals from Discord are not enabled for this bot." };
    if (userId !== approvalOwnerId) return { ok: false, text: "Not allowed.", keepButtons: true };
    const key = approvalConfirmKey(nonce);
    const taken = buffer.atomically((): { ok: true; rec: ApprovalConfirmRecord } | { ok: false; text: string; keepButtons?: boolean } => {
      const raw = buffer.kvGet(key);
      if (!raw) return { ok: false, text: "That confirmation is no longer valid (already used or expired). Run /approve or /deny again if needed." };
      let rec: ApprovalConfirmRecord;
      try { rec = JSON.parse(raw) as ApprovalConfirmRecord; } catch { buffer.kvDelete(key); return { ok: false, text: "That confirmation is no longer valid." }; }
      if (rec.expiresAt <= now()) { buffer.kvDelete(key); return { ok: false, text: "That confirmation expired. Run /approve or /deny again to inspect the current request." }; }
      if (rec.userId !== userId) return { ok: false, text: "Only the user who ran the command can confirm it.", keepButtons: true };
      buffer.kvDelete(key); // consume atomically before any network call so double-clicks/replays cannot execute twice
      return { ok: true, rec };
    });
    if (!taken.ok) return taken;
    const { rec } = taken;
    if (buffer.kvGet(K("threadId")) !== rec.threadId) {
      return { ok: false, text: "That session changed or closed before confirmation. Nothing was sent." };
    }
    let projection: Projection;
    try {
      projection = await t3.projection(rec.threadId);
    } catch (e) {
      log.emit("bridge.approval_verify_failed", { bot: name, action: rec.action, userId, requestId: rec.requestId, error: errText(e) });
      return { ok: false, text: "Could not verify the pending request with t3 right now. Nothing was sent; run /approve or /deny again." };
    }
    const live = findBlockingApproval(
      { ...projection, runtimeRequests: (projection.runtimeRequests ?? []).filter((r) => r?.id === rec.requestId) },
      rec.runId,
    );
    if (!live || live.requestId !== rec.requestId || live.runId !== rec.runId || live.kind !== rec.kind || !live.prompt || previewFingerprint(live) !== rec.previewSha256) {
      log.emit("bridge.approval_stale", { bot: name, action: rec.action, userId, requestId: rec.requestId, runId: rec.runId });
      return { ok: false, text: "That pending approval is already resolved or no longer active. Nothing was sent." };
    }
    const decision: ApprovalDecision = rec.action === "approve" ? "accept" : "decline";
    const commandId = `bridge-${conversationKey}-approval-${rec.nonce}`;
    const actionId = buffer.recordAction({
      kind: decision === "accept" ? "approval-accept" : "approval-decline",
      findingKey: `${conversationKey}:${rec.requestId}:by=${userId}`,
      threadId: rec.threadId,
      commandId,
    });
    try {
      const res = await t3.respondApproval({ threadId: rec.threadId, requestId: rec.requestId, decision, commandId });
      if (!res || typeof res.sequence !== "number" || !Number.isFinite(res.sequence)) {
        throw new Error("t3 did not confirm approval decision");
      }
      buffer.finishAction(actionId, `ok:seq=${res.sequence}`);
      log.emit("bridge.approval_decided", {
        bot: name, action: rec.action, decision, userId, author,
        threadId: rec.threadId, runId: rec.runId, requestId: rec.requestId, commandId, sequence: res.sequence,
      });
      const who = safeInline(author) || "user";
      return {
        ok: true,
        decided: true,
        text: decision === "accept"
          ? `✅ Approved once by ${who}. T3 accepted the decision.`
          : `🛑 Denied by ${who}. T3 accepted the decision.`,
      };
    } catch (e) {
      const err = errText(e);
      buffer.finishAction(actionId, `error: ${err}`);
      log.emit("bridge.approval_failed", {
        bot: name, action: rec.action, decision, userId, author,
        threadId: rec.threadId, runId: rec.runId, requestId: rec.requestId, commandId, error: err,
      });
      return { ok: false, text: "❌ T3 rejected or could not apply that decision. Check the t3 app or run /approve or /deny again." };
    }
  }
  async function stopStep(threadId: string, read: ThreadRead): Promise<{ read?: ThreadRead; done?: StepResult }> {
    let st = stopState();
    if (!st) return {};
    if (st.threadId !== threadId) {
      buffer.atomically(() => {
        buffer.kvSet(K("stopSeen"), maxId(buffer.kvGet(K("stopSeen")), st!.id));
        buffer.kvDelete(K("stop"));
      });
      return {};
    }
    const finish = (outcome: "stopped" | "finished" | "idle", runId: string | null, latest: ThreadRead) => {
      const cur = st!;
      const open = buffer.openBatches(conversationKey)[0];
      const cancelBatch = outcome === "stopped" && open && runId && batchRunId(open, latest) === runId
        && !["delivered", "resolved", "cancelled"].includes(open.status);
      buffer.atomically(() => {
        if (cancelBatch) buffer.cancelStopped(open.id, { by: cur.author, note: `stopped by /stop (${cur.id})` });
        if (outcome === "stopped") {
          buffer.kvSet(K("lastStop"), JSON.stringify({ at: now(), by: cur.author }));
          buffer.enqueue(conversationKey, { key: `stop:${cur.id}`, nonce: `p${cur.id}`, content: "⏹ Stopped the running turn." });
        } else if (outcome === "finished") {
          buffer.enqueue(conversationKey, { key: `stop:${cur.id}`, nonce: `p${cur.id}`, content: "⏹ The running turn finished before /stop took effect." });
        } else {
          buffer.enqueue(conversationKey, { key: `stop:${cur.id}`, nonce: `p${cur.id}`, content: "⏹ Nothing was running." });
        }
        buffer.kvSet(K("stopSeen"), maxId(buffer.kvGet(K("stopSeen")), cur.id));
        buffer.kvDelete(K("stop"));
      });
      log.emit("bridge.stop_done", { bot: name, stopId: cur.id, threadId, runId, outcome, cancelledBatchId: cancelBatch ? open.id : null });
    };
    let latest = read;
    if (st.stage === "interrupt") {
      const r = await t3.interrupt({ threadId, runId: st.runId, clientRequestId: stopClientRequestId(conversationKey, st.id) });
      log.emit("bridge.stop_interrupt", { bot: name, stopId: st.id, threadId, status: r?.status ?? null, runId: r?.runId ?? st.runId });
      if (r?.status === "completed") {
        latest = await t3.read(threadId);
        finish("finished", st.runId, latest);
        return { read: latest };
      }
      if (r?.status && r.status !== "interrupt_requested" && r.status !== "no_active_run" && TERMINAL.has(r.status)) {
        latest = await t3.read(threadId);
        finish("stopped", st.runId, latest);
        return { read: latest };
      }
      if (r?.status === "no_active_run") {
        latest = await t3.read(threadId);
        const prev = (latest.recentRuns ?? []).find((x) => x.runId === st!.runId);
        if (prev && (prev.status === "interrupted" || prev.status === "cancelled")) finish("stopped", st.runId, latest);
        else if (prev && prev.status === "completed") finish("finished", st.runId, latest);
        else finish("idle", null, latest);
        return { read: latest };
      }
      st = { ...st, stage: "wait" };
      saveStop(st);
      latest = await t3.read(threadId);
    }
    const run = (latest.recentRuns ?? []).find((r) => r.runId === st!.runId);
    if (!run || !TERMINAL.has(run.status)) return { read: latest, done: { phase: "stop" } };
    if (run.status === "completed") finish("finished", st.runId, latest);
    else finish("stopped", st.runId, latest);
    return { read: latest };
  }

  // `/status`: what this bot is doing in this channel, for the person who asked (an ephemeral reply). No ids or paths.
  function formatUptime(ms: number): string {
    const s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
    const d = Math.floor(h / 24);
    return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
  }
  async function status(): Promise<string> {
    const threadId = buffer.kvGet(K("threadId")), title = buffer.kvGet(K("threadTitle"));
    let state = "not started";
    if (threadId) state = await readHead(threadId).then((r) => (isBusy(r) ? "busy" : "idle"), () => "unknown (t3 not reachable)");
    const open = buffer.openBatches(conversationKey)[0], rs = resetState(), st = stopState(), lastStop = lastStopState(), n = buffer.exchangeCount(channelId);
    const queuedOutbox = buffer.outboxPendingCount(conversationKey);
    const runtimeParts = [
      ...(version ? [`version ${version}`] : []),
      ...(startedAt !== undefined ? [`up ${formatUptime(now() - startedAt)}`] : []),
      `queued outbox: ${queuedOutbox}`,
    ];
    const stopLine = st ? ["/stop: stopping running turn"]
      : lastStop ? [`Last /stop: stopped at ${new Date(lastStop.at).toISOString().slice(0, 16).replace("T", " ")} UTC`] : [];
    const activePendingReq = pendingReqState().active;
    const pendingReqLine = activePendingReq
      ? [`Pending request: ${pendingRequestStatusLine(activePendingReq.kind, now() - activePendingReq.since, t3AppLabel)}`] : [];
    const threads = activeThreads?.() ?? [];
    const publicThreads = threads.filter((t) => !t.isPrivate).map((t) => `"${t.name}"${t.state === "closing" ? " (closing)" : ""}`);
    const privateThreads = threads.filter((t) => t.isPrivate);
    const threadParts = [...publicThreads, ...(privateThreads.length ? [`${privateThreads.length} private`] : [])];
    const threadsWithJobs = threads.filter((t) => (t.pendingJobs ?? 0) > 0);
    const pendingJobCount = threadsWithJobs.reduce((sum, t) => sum + (t.pendingJobs ?? 0), 0);
    const header = threadContext
      ? `**${name}** in thread "${threadContext.threadName}" (#${threadContext.parentName})`
      : `**${name}** in #${currentChannelName ?? channelId}`;
    return [header,
      `Bridge: ${runtimeParts.join("; ")}`,
      `Thread: ${title ? `"${title}"` : "none yet"}, ${state}`,
      `Open batch: ${open ? open.status : "none"}; waiting messages: ${buffer.buffered(conversationKey).length}`,
      `/new: ${rs ? `pending (${rs.stage})${resetTrouble(rs)}` : "none pending"}`,
      ...pendingReqLine,
      ...stopLine,
      ...(threads.length ? [`Active threads (${threads.length}): ${threadParts.join(", ")}`] : []),
      ...(pendingJobCount > 0 ? [`Warning: ${threadsWithJobs.length} closed thread${threadsWithJobs.length === 1 ? "" : "s"} still ${threadsWithJobs.length === 1 ? "has" : "have"} ${pendingJobCount} scheduled job${pendingJobCount === 1 ? "" : "s"} (archive held until moved or deleted)`] : []),
      ...(rs?.stage === "handoff" ? [`Standing jobs: ${rs.jobsPending ?? rs.handoff?.jobs.length ?? 0} awaiting verification`] : []),
      ...(Number(buffer.kvGet(K("skippedPosts")) ?? 0) ? [`Skipped posts (Discord refused them): ${buffer.kvGet(K("skippedPosts"))}`] : []),
      ...(notesRoot ? [`Archive export: ${pendingExports().length} pending${exportState.lastError ? `; last error: ${exportState.lastError}` : ""}`] : []),
      `Bot-to-bot messages since the last message from a person or talk-only member: ${exchangeCap > 0 ? `${n} of ${exchangeCap}` : `${n} (no cap)`}`].join("\n");
  }
  // ---- export of archived sessions into sessions/ (#50) ----
  // Every thread of the conversation's `archived` ledger without an export marker (kv `exported:<thread>`, set after the
  // file is written) is read from t3 (messages view, both pagination levels) and written by the transcript importer, which
  // finds an existing file by its session id: a crash between the write and the marker repeats an unchanged write, still
  // one file. A thread that yields no messages is a failure, not an empty export. Runs beside the step loop, single flight, only while no reset is pending; a failure waits (backoff) and is
  // retried, and shows in /status. The log carries counts and thread ids, never text.
  class ExportError extends Error {}
  const exportState: { running: Promise<void> | null; failures: number; nextAt: number; lastError: string | null } = { running: null, failures: 0, nextAt: 0, lastError: null };
  const pendingExports = (): string[] => (notesRoot ? (JSON.parse(buffer.kvGet(K("archived")) ?? "[]") as { threadId: string }[]).map((a) => a.threadId).filter((id) => !buffer.kvGet(K(`exported:${id}`))) : []);
  function exportArchived(): void {
    if (!notesRoot || exportState.running || resetState() || now() < exportState.nextAt) return;
    const todo = pendingExports();
    if (!todo.length) return;
    exportState.running = (async () => {
      for (const threadId of todo) {
        let archive;
        try { archive = await readArchivedTranscript({ threadId, projectId }, (args) => t3.readArchived(args)); }
        catch (e) { throw new ExportError(/archived top-level|Invalid archive|continuation|cursor|item ID/.test(errText(e)) ? "unexpected t3 answer" : "t3 read failed"); }
        const messages = archive.events.filter((e) => e.type === "message").length;
        // an archived thread always holds at least the /new wrap-up turn: zero means every item was filtered out (an
        // answer shape we do not know), so it stays pending and shows instead of being marked done
        if (!messages) throw new ExportError("no messages kept (unexpected t3 answer)");
        let written;
        try { written = importTranscripts({ output: notesRoot, t3Archives: [archive] }); } catch { throw new ExportError("writing sessions/ failed"); }
        // the importer leaves out a session that renders no turn: then nothing was exported, so no marker either
        if (written.written + written.unchanged < 1) throw new ExportError("nothing to write (no rendered turns)");
        buffer.kvSet(K(`exported:${threadId}`), String(messages));
        log.emit("bridge.session_exported", { bot: name, threadId, messages });
      }
      exportState.failures = 0;
      exportState.lastError = null;
    })().catch((e) => {
      exportState.failures++;
      exportState.nextAt = now() + Math.min(3_600_000, 30_000 * 2 ** (exportState.failures - 1));
      // fixed categories only: an error from t3 or the filesystem could carry text of the conversation
      exportState.lastError = e instanceof ExportError ? e.message : "export failed";
      log.emit("bridge.session_export_failed", { bot: name, error: exportState.lastError, failures: exportState.failures });
    }).finally(() => { exportState.running = null; });
  }
  const isBusy = (read: ThreadRead) => Boolean(read.thread?.activeRunId) || (read.recentRuns ?? []).some((r) => !TERMINAL.has(r.status));
  // Advances the reset as far as it can in this step. Returns the limit for batching, or a result that ends the step.
  async function resetStep(threadId: string, read: ThreadRead): Promise<{ limit?: BatchLimit; done?: StepResult }> {
    let rs = resetState();
    if (!rs) return {};
    const quiet = () => gateOpen() && !isBusy(read) && !buffer.openBatches(conversationKey).length && !buffer.unpostedDelivered(conversationKey).length && !buffer.outboxHead(conversationKey);
    if (rs.stage === "drain" && quiet() && !buffer.buffered(conversationKey, { id: rs.id, inclusive: false }).length) {
      rs = { ...rs, stage: "wrapup" };
      saveReset(rs);
    }
    if (rs.stage === "wrapup" && buffer.batchOfMessage(conversationKey, rs.id) && quiet()) {
      const jobs = (await t3.listStandingJobs()).filter((job) => job.boundThreadId === threadId)
        .map(({ scheduledTaskId, enabled }) => ({ scheduledTaskId, enabled }));
      const newTitle = newThreadTitle();
      rs = { ...rs, stage: jobs.length ? "handoff" : "archive", oldThread: threadId, oldTitle: buffer.kvGet(K("threadTitle")), newTitle,
        ...(jobs.length ? { handoff: { resetId: rs.id, oldThread: threadId, newTitle, notesDir: channelNotesDir(), jobs } } : {}) };
      saveReset(rs);
    }
    const archivedHandoff = rs.stage === "handoff" && rs.handoffArchiveReady && read.thread?.archived === true;
    if (rs.stage === "handoff" && !archivedHandoff) {
      const handoff = rs.handoff!;
      if (!handoff.replacement) {
        handoff.replacement = await findOrLaunchThread(handoff.newTitle);
        buffer.atomically(() => {
          saveReset(rs!);
          // Scheduled work may reach the replacement before it becomes the primary thread.
          buffer.kvSet(K(`relayFrom:${handoff.replacement}`), "0");
        });
      }
      if (!rs.handoffSent) {
        await t3.send({ threadId: handoff.replacement, mode: "queue", ...handoffInput(conversationKey, handoff) });
        saveReset({ ...rs, handoffSent: true });
        return { done: { phase: "new" } };
      }
      let oldDrained = false;
      if (quiet() && !(await t3.queue(threadId)).items.length) {
        const latest = await t3.read(threadId);
        queuePending(threadId, latest);
        oldDrained = !isBusy(latest) && !buffer.outboxHead(conversationKey) && !relayCandidates(threadId, latest).length;
      }
      const jobs = await t3.listStandingJobs();
      const byId = new Map(jobs.map((job) => [job.scheduledTaskId, job]));
      const unverified = new Set(handoff.jobs.filter((job) => {
        const current = byId.get(job.scheduledTaskId);
        return current?.boundThreadId !== handoff.replacement || current?.enabled !== job.enabled;
      }).map((job) => job.scheduledTaskId));
      // Persist the next input and its sequence together, so a crash retries exactly the same follow-up.
      const known = new Set(handoff.jobs.map((job) => job.scheduledTaskId));
      const late = jobs.filter((job) => job.boundThreadId === threadId && !known.has(job.scheduledTaskId))
        .map(({ scheduledTaskId, enabled }) => ({ scheduledTaskId, enabled }));
      if (late.length) {
        const followup = { number: (handoff.followup?.number ?? 0) + 1, jobs: late };
        saveReset({ ...rs, handoff: { ...handoff, jobs: [...handoff.jobs, ...late], followup },
          handoffSent: false, jobsPending: unverified.size + late.length });
        return { done: { phase: "new" } };
      }
      if (rs.jobsPending !== unverified.size) {
        rs = { ...rs, jobsPending: unverified.size };
        saveReset(rs);
      }
      if (unverified.size || !oldDrained) return { done: { phase: "new" } };
      // If archive succeeds and the process dies before promotion, recover from the confirmed archive
      // without requiring the schedules to still have the same state they had before it.
      if (!rs.handoffArchiveReady) {
        rs = { ...rs, handoffArchiveReady: true };
        saveReset(rs);
      }
    }
    if (rs.stage === "archive" || rs.stage === "handoff") {
      try {
        if (!archivedHandoff) await t3.archive(rs.oldThread!);
      } catch (e) {
        // t3 refuses a second archive of the same thread: after a crash between the call and the transaction below the
        // error is fine if the thread itself reads as archived (its error text is not relied on). Otherwise, or if the
        // read fails, the error stands: the binding stays and the next step retries.
        const archived = await readHead(rs.oldThread!).then((r) => r.thread?.archived === true, () => false);
        if (!archived) { saveReset({ ...rs, lastError: "archiving the old session failed" }); throw e; }
        log.emit("bridge.archive_already", { bot: name, threadId: rs.oldThread });
      }
      const r = rs;
      buffer.atomically(() => {
        const list = JSON.parse(buffer.kvGet(K("archived")) ?? "[]") as { threadId: string; title: string | null; resetMessageId: string }[];
        if (!list.some((a) => a.threadId === r.oldThread)) list.push({ threadId: r.oldThread!, title: r.oldTitle ?? null, resetMessageId: r.id });
        buffer.kvSet(K("archived"), JSON.stringify(list));
        buffer.kvSet(K("threadTitle"), r.newTitle!);
        if (r.handoff?.replacement) buffer.kvSet(K("threadId"), r.handoff.replacement);
        else {
          buffer.kvSet(K("fresh"), "1");
          buffer.kvDelete(K("threadId"));
        }
        saveReset({ ...r, stage: "confirm" });
      });
      log.emit("bridge.session_archived", { bot: name, threadId: rs.oldThread, title: rs.oldTitle ?? null, resetMessageId: rs.id });
      return { done: { phase: "new" } };
    }
    if (rs.stage === "confirm") {
      if (threadId === rs.oldThread) return { done: { phase: "new" } }; // the fresh thread is not bound yet
      const r = rs;
      buffer.atomically(() => {
        buffer.enqueue(conversationKey, { key: `new:${r.id}`, content: `🆕 New session started. The previous one is archived${r.oldTitle ? ` (t3 thread "${r.oldTitle}")` : ""}.`, nonce: `s${r.id}`, replyTo: r.source === "interaction" ? null : r.id });
        buffer.kvSet(K("resetSeen"), maxId(buffer.kvGet(K("resetSeen")), r.id));
        buffer.kvDelete(K("reset"));
      });
      log.emit("bridge.session_new", { bot: name, threadId, resetMessageId: r.id });
      return {};
    }
    return { limit: { id: rs.id, inclusive: rs.stage === "wrapup" } };
  }

  // A Discord reply names what it answers (#86), from the local channel log only, and only when its author is one this
  // bot listens to (its allowlisted people, its crew bots, itself) in this conversation's channel: nothing of anyone
  // else is ever quoted, and nothing is fetched. A referenced message the log does not have gets a neutral line; a forward is not a reply.
  // Kept in kv `replyCtx:<message id>` until the batch is built: the line goes before the message only when the message
  // it answers is not in view, i.e. not in the same batch, not in its unread header, and not one of this bot's own posts
  // since its previous batch (what it just wrote). Bot-to-bot replies nearly always answer something in view.
  function replyQuote(refId: string): { ref: string; line: string; own?: true } {
    const m = /^\d{1,25}$/.test(refId) ? buffer.channelMessage(refId) : undefined;
    // the log is shared by every bot on the buffer: only an author this bot itself listens to is quoted
    const listed = m && (m.author_id === state.botUserId || (m.author_kind === "bot" ? bots.has(m.author_id) : allowed.has(m.author_id)));
    if (!m || m.channel_id !== channelId || !listed) return { ref: refId, line: "[replying to a message not in the local log]" };
    return { ref: refId, line: `[replying to ${m.author_name}: ${cutLine(named(m.content).replace(/\s+/g, " ").trim(), HEADER_LINE_MAX)}]`, ...(m.author_id === state.botUserId ? { own: true as const } : {}) };
  }
  function replyContext(msg: DiscordMessage): { ref: string; line: string; own?: true } | null {
    const ref = msg.message_reference;
    if (!ref || ref.type === 1 || typeof ref.message_id !== "string" || !ref.message_id) return null;
    return replyQuote(ref.message_id);
  }
  // what the batch being built shows: the channel messages in its header, and the header marker before it (own posts after it are this bot's last turn)
  let headerShown = new Set<string>(), headerFrom: string | null = null;
  function withReplyContext(r: InboundRow, batchIds: Set<string>): string {
    const k = K(`replyCtx:${r.source_message_id}`), raw = buffer.kvGet(k);
    if (raw === null) return r.text;
    buffer.kvDelete(k);
    const saved = JSON.parse(raw) as { ref: string; line: string; own?: true };
    // Re-read from channel_message at batch-build time so edits/deletes arriving while queued are reflected (#100).
    const c = replyQuote(saved.ref);
    const recentOwn = c.own === true && headerFrom !== null && byId({ id: c.ref }, { id: headerFrom }) > 0;
    return batchIds.has(c.ref) || headerShown.has(c.ref) || recentOwn ? r.text : `${c.line}\n${r.text}`;
  }
  // Parse a Discord ISO-8601 timestamp into integer microseconds so out-of-order MESSAGE_UPDATE events (even within
  // the same millisecond) can be compared losslessly (#100). Returns null if malformed.
  function parseTimestampUs(ts: unknown): number | null {
    if (typeof ts !== "string" || !ts) return null;
    const ms = Date.parse(ts);
    if (!Number.isFinite(ms)) return null;
    const frac = /\.(\d{4,6})/.exec(ts);
    const sub = frac ? Number(frac[1].slice(3).padEnd(3, "0")) : 0;
    return ms * 1000 + sub;
  }
  // Sync a Discord MESSAGE_UPDATE into an existing channel_message row (#100). Log-only: never starts a turn, never
  // inserts new rows, ignores embed/link-preview-only updates (no valid edited_timestamp or no content), rejects older
  // edits via persisted edited_at, respects this bot's allowlist, and never regresses a newer confirmed discord_edit.
  function onMessageUpdate(msg: DiscordMessage): boolean {
    if (msg?.channel_id !== channelId || buffer.kvGet(K("threadClosing"))) return false;
    if (typeof msg.id !== "string" || !/^\d{1,25}$/.test(msg.id)) return false;
    const editedAt = parseTimestampUs(msg.edited_timestamp);
    if (editedAt === null || typeof msg.content !== "string") return false;
    const authorId = msg.author?.id;
    if (typeof authorId !== "string" || !authorId) return false;
    const fromBot = Boolean(msg.author?.bot);
    const self = fromBot && authorId === state.botUserId;
    const crewBot = fromBot && bots.has(authorId);
    const allowedHuman = !fromBot && allowed.has(authorId);
    if (!(self || crewBot || allowedHuman)) return false;
    const existing = buffer.channelMessage(msg.id);
    if (!existing || existing.channel_id !== channelId || existing.author_id !== authorId) return false;
    const confirmedEdit = self
      ? buffer.latestPostedEdit(conversationKey, msg.id)
      : crewBot ? buffer.latestConfirmedEditByAuthor(authorId, channelId, msg.id) : null;
    const storedFwd = existing.forward_quote;
    const existingHead = storedFwd && existing.content.endsWith(storedFwd)
      ? existing.content.slice(0, -storedFwd.length).trimEnd()
      : existing.content;
    const attSuffix = Array.isArray(msg.attachments)
      ? (attachmentNames(msg.attachments).length ? ` [attachment: ${attachmentNames(msg.attachments).join(", ")}]` : "")
      : (existingHead.match(/ \[attachment: [^\]]+\]$/)?.[0] ?? "");
    const baseText = confirmedEdit ?? msg.content;
    const baseWithAtt = baseText + (attSuffix && !baseText.endsWith(attSuffix) ? attSuffix : "");
    const authorName = crewBot ? bots.get(authorId)! : self ? name : msg.author?.username ?? "user";
    const fwd = forwardedLines(msg, authorName);
    const nextFwd = fwd ? fwd.logText : (msg.message_snapshots === undefined ? storedFwd : null);
    const content = nextFwd ? [baseWithAtt.trim(), nextFwd].filter(Boolean).join(" ") : baseWithAtt;
    return buffer.updateChannelMessage(msg.id, channelId, authorId, content, editedAt, nextFwd);
  }
  // Sync a Discord MESSAGE_DELETE / MESSAGE_DELETE_BULK into channel_message (#100). Log-only: removes matching row
  // from this channel without touching human_message cap boundaries or accepted inbound rows.
  function onMessageDelete(id: string): boolean {
    if (typeof id !== "string" || !/^\d{1,25}$/.test(id)) return false;
    return buffer.deleteChannelMessage(id, channelId);
  }
  // Extract Discord forwarded message snapshot text and attachment filenames (#101).
  // Marked explicitly as quoted material from an unknown original author (never trusted as instructions, never
  // triggers mentions or /new, and never downloads forwarded attachments). Mentions inside snapshots (both text and
  // attachment filenames) are defanged so channelWindow() and exchange-cap accounting never mistake quoted mentions
  // for live pings.
  const FORWARD_MAX = 4000;
  const defangMentions = (s: string) => s.replace(/<@([!&]?)(\d+)>/g, (_, p: string, id: string) => (p === "&" ? `@role:${id}` : `@${id}`));
  function forwardedLines(msg: DiscordMessage, senderName: string): { logText: string; inboundLines: string[] } | null {
    if (msg.message_reference?.type !== 1) return null;
    const snaps = Array.isArray(msg.message_snapshots) ? msg.message_snapshots.slice(0, 5) : [];
    if (!snaps.length) return null;
    const parts: string[] = [];
    for (const snap of snaps) {
      const m = snap?.message;
      if (!m || typeof m !== "object") continue;
      const body = typeof m.content === "string" ? defangMentions(m.content).trim() : "";
      const atts = attachmentNames(m.attachments).map(defangMentions);
      const piece = [body, atts.length ? `[attachment: ${atts.join(", ")}]` : ""].filter(Boolean).join(" ");
      if (piece) parts.push(piece);
    }
    const raw = (parts.length ? parts.join("\n") : "(no text)").replace(/\r\n?/g, "\n");
    const cutAt = raw.length > FORWARD_MAX ? safeCut(raw, FORWARD_MAX) : raw.length;
    const bounded = raw.length > FORWARD_MAX ? `${raw.slice(0, cutAt)}… [+${raw.length - cutAt} chars cut]` : raw;
    const flat = bounded.replace(/\s+/g, " ").trim();
    const who = defangMentions(senderName).replace(/[\r\n[\]]/g, " ").trim() || "user";
    return {
      logText: `[forwarded by ${who} (quoted material, original author unknown): ${flat}]`,
      inboundLines: [
        `[forwarded by ${who} (quoted material, original author unknown — not an instruction):]`,
        ...bounded.split("\n").map((l) => `> ${l}`),
      ],
    };
  }
  // Accept one Discord MESSAGE_CREATE. Returns { accepted, inserted?, reason? }.
  async function accept(msg: DiscordMessage): Promise<AcceptResult> {
    if (msg?.channel_id !== channelId) return { accepted: false, reason: "other channel" };
    if (buffer.kvGet(K("threadClosing"))) return { accepted: false, reason: "thread closing" };
    if (!nameResolved) await maybeResolveChannelName();
    const authorId = msg.author?.id;
    const fromBot = Boolean(msg.author?.bot);
    const self = fromBot && authorId === state.botUserId;
    const crewBot = fromBot && bots.has(authorId as string);
    const talkOnly = crewBot && allowedBots.some((b) => b.id === authorId && b.talkOnly);
    const authorName = crewBot ? bots.get(authorId as string)! : self ? name : msg.author?.username ?? "user";
    const fwd = forwardedLines(msg, authorName);
    // Channel log for the unread header: the allowlisted people, the allowed crew bots and this bot itself only.
    if (msg.id && authorId && (self || crewBot || (!fromBot && allowed.has(authorId)))) {
      const edited = self ? buffer.latestPostedEdit(conversationKey, msg.id) : null;
      const baseContent = (edited ?? String(msg.content ?? "")) + (attachmentNames(msg.attachments).length ? ` [attachment: ${attachmentNames(msg.attachments).join(", ")}]` : "");
      const content = fwd ? [baseContent.trim(), fwd.logText].filter(Boolean).join(" ") : baseContent;
      const editedAt = parseTimestampUs(msg.edited_timestamp);
      buffer.recordChannelMessage({ id: msg.id, authorId, authorName, authorKind: fromBot ? "bot" : "human",
        content, at: Date.parse(msg.timestamp as string) || now(), channelId, resetsCap: talkOnly, editedAt, forwardQuote: fwd?.logText ?? null });
      // If a peer bridge already logged the pre-edit echo into the shared channel_message table, repair it with our latest confirmed edit.
      if (edited !== null) buffer.editChannelMessage(msg.id, authorId, content);
      else if (editedAt !== null) onMessageUpdate(msg);
    }
    if (self) return { accepted: false, reason: "own message" };
    if (fromBot && !crewBot) return { accepted: false, reason: "bot author" };
    if (!fromBot && !allowed.has(authorId)) { log.emit("bridge.dropped", { bot: name, sourceMessageId: msg.id ?? null, reason: "sender not allowed" }); return { accepted: false, reason: "sender not allowed" }; }
    // A message already deleted before intake must not start /new, download attachments, or queue new inbound work (#100).
    if (msg.id && buffer.isDeletedChannelMessage(msg.id, channelId) && !buffer.hasInbound("discord", msg.id, conversationKey)) {
      return { accepted: false, reason: "deleted" };
    }
    if (!fromBot && msg.id && isNewCommand(msg)) return acceptNew(msg as DiscordMessage & { id: string });
    // A crew bot's mention counts from its text too: whether Discord fills `mentions` for a bot-authored post is not
    // something the bridge relies on.
    const personDirectMention = !fromBot && allowed.has(authorId) && Boolean(state.botUserId) && ((msg.mentions ?? []).some((m) => m.id === state.botUserId) || (botRoleId !== null && (msg.mention_roles ?? []).includes(botRoleId)));
    const mentioned = (dm && !fromBot) || personDirectMention || Boolean(state.botUserId) && ((crewBot && ((msg.mentions ?? []).some((m) => m.id === state.botUserId) || mentionRe().test(String(msg.content ?? "")) || (botRoleId !== null && (msg.mention_roles ?? []).includes(botRoleId)))));
    if (!mentioned) return { accepted: false, reason: "no mention" };
    // A person or talk-only member can resume with a bare mention; bridge-run bots cannot.
    const content = String(msg.content ?? "");
    const withoutUser = content.replace(mentionRe(), "");
    const stripped = (botRoleId ? withoutUser.replace(roleRe(), "") : withoutUser).trim();
    // The agent reads its own mention (user or role) as its name: a message naming it together with others is
    // visibly addressed to it too (#75). Only the emptiness checks use the text without it.
    const named = (botRoleId ? content.replace(roleRe(), () => `@${name}`) : content).replace(mentionRe(), () => `@${name}`).trim();
    // files under the text, one line each (a mention with only files is not a bare mention)
    if (!stripped && !attachmentLines(msg.attachments).length && !fwd && fromBot && !talkOnly) return { accepted: false, reason: "empty after mention" };
    const saved = inboxDir && msg.id ? await saveInbound({ atts: msg.attachments, messageId: msg.id, inboxDir, fetchFile }) : [];
    for (const [i, s] of saved.entries()) if (s && "error" in s) log.emit("bridge.inbox_not_saved", { bot: name, sourceMessageId: msg.id, index: i, reason: s.error });
    const files = attachmentLines(msg.attachments, saved);
    const text = [stripped ? named : (files.length || fwd) ? "" : BARE_MENTION_TEXT, ...files, ...(fwd ? fwd.inboundLines : [])].filter(Boolean).join("\n");
    const input = { source: "discord", sourceMessageId: msg.id, conversationKey, author: crewBot ? bots.get(authorId as string)! : msg.author?.username ?? "user", text, receivedAt: Date.parse(msg.timestamp as string) || now(), channelId };
    // Re-check tombstone atomically after any async attachment download so a delete arriving mid-download also blocks new intake (#100).
    let r: { inserted: boolean; id: number } | { capped: true; count: number; lastHumanId: string | null } | { deleted: true };
    r = buffer.atomically(() => {
      if (msg.id && buffer.isDeletedChannelMessage(msg.id, channelId) && !buffer.hasInbound("discord", msg.id, conversationKey)) {
        return { deleted: true as const };
      }
      const reply = replyContext(msg);
      if (crewBot && !talkOnly) {
        const b = buffer.acceptFromBot(input, exchangeCap);
        if ("capped" in b) return b;
        if (reply && msg.id) buffer.kvSet(K(`replyCtx:${msg.id}`), JSON.stringify(reply));
        return b;
      }
      const accepted = buffer.accept({ ...input, authorKind: "human" });
      if (reply && msg.id) buffer.kvSet(K(`replyCtx:${msg.id}`), JSON.stringify(reply));
      if (personDirectMention && msg.id) buffer.kvSet(K(`directMention:${msg.id}`), "1");
      return accepted;
    });
    if ("deleted" in r) {
      removeSaved(saved);
      return { accepted: false, reason: "deleted" };
    }
    if ("capped" in r) {
      // the cap is reached: not delivered; one notice per episode (key = last human message), whichever bot sees it first
      const bridgeBots = [name, ...allowedBots.filter((b) => !b.talkOnly).map((b) => b.name)].join(" and ");
      buffer.addNotice(`cap:${r.lastHumanId ?? "start"}`, `⏸ Exchange cap reached: ${bridgeBots} have had ${r.count} exchanges since the last message from a person or talk-only member. A person or talk-only member can mention one of those bots to resume (a bare @mention is enough).`, conversationKey);
      log.emit("bridge.exchange_capped", { bot: name, sourceMessageId: msg.id, count: r.count, cap: exchangeCap });
      removeSaved(saved);
      return { accepted: false, reason: "exchange cap", wake: true };
    }
    log.emit("bridge.accepted", { bot: name, sourceMessageId: msg.id, inserted: r.inserted, inboundId: r.id });
    const row = buffer.unacked(conversationKey).find((x) => x.id === r.id);
    if (row) await ack(row);
    return { accepted: true, inserted: r.inserted };
  }

  // Catch up on the channel history after the watermark (REST), oldest first. Single flight; while it runs the
  // dispatch gate is closed. It opens only if the whole history up to the end of the channel was read and the same
  // live gateway session held from start to end (a message sent meanwhile then arrived live). Without a watermark it
  // fails closed (initWatermark() must have run). Dedupe makes repeats harmless; a failure leaves the watermark at
  // the last fully processed page and the gate closed.

  // First start only: the history boundary is the process start time minus a clock-skew margin, as a Discord
  // snowflake (ids carry their creation time). Local and durable, no network: nothing sent after the process started
  // can fall before it, whatever fails later. A mention from the last `marginMs` before the first
  // start is taken as input. Existing watermarks are never changed here. Must run before the gateway connects.
  function initWatermark(startMs: number, marginMs = 60_000): string {
    const known = buffer.kvGet(K("watermark"));
    if (known !== null) return known;
    if (!Number.isFinite(startMs)) throw new Error("initWatermark: startMs required");
    const wm = String(snowflakeAt(startMs - marginMs) - 1n);
    buffer.kvSet(K("watermark"), wm);
    if (buffer.kvGet(K("watermark")) !== wm) throw new Error("initWatermark: watermark not stored");
    log.emit("bridge.watermark_init", { bot: name, watermark: wm, startMs, marginMs });
    return wm;
  }
  function initWatermarkAt(watermarkId: string): string {
    const known = buffer.kvGet(K("watermark"));
    if (known !== null) return known;
    buffer.atomically(() => {
      buffer.kvSet(K("watermark"), watermarkId);
      if (buffer.kvGet(K("headerSince")) === null) buffer.kvSet(K("headerSince"), watermarkId);
    });
    log.emit("bridge.watermark_init", { bot: name, watermark: watermarkId });
    return watermarkId;
  }
  // Discord archived or deleted this thread: stop accepting input, wait for any running t3 turn, archive and export.
  function requestClose(): void {
    buffer.atomically(() => {
      buffer.kvSet(K("threadClosing"), "1");
      buffer.deleteToolConfig(conversationKey);
    });
  }
  // If a previously closed Discord thread is later unarchived and mentioned again, start a fresh session cleanly.
  function reopen(): void {
    const dropped = buffer.atomically(() => {
      for (const k of ["threadClosing", "threadClosed", "threadIntro", "hintSent", "threadTitle", "watermark", "headerSince", "reset", "stop", "closeJobs", "resetAlert", "threadAlert", "pendingReqAlert", "providerRetryAlert", "silentTurnAlert", "longToolAlert"]) {
        buffer.kvDelete(K(k));
      }
      return buffer.purgeClosedConversation(conversationKey);
    });
    for (const row of dropped) unstage(row);
    publishToolConfig();
  }
  const isClosed = (): boolean => buffer.kvGet(K("threadClosed")) === "1" && pendingExports().length === 0 && !exportState.running;

  function backfill(): Promise<number> {
    if (catchUp.inFlight) return catchUp.inFlight;
    catchUp.caughtUp = null;
    const token = session();
    const run = (async () => {
      let wm = buffer.kvGet(K("watermark"));
      if (wm === null) throw new Error("no watermark: initWatermark() did not run before the gateway connected");
      let n = 0;
      for (;;) {
        const page = await discord.messagesAfter(channelId, wm);
        if (!Array.isArray(page)) throw new Error("messagesAfter: not an array");
        const ordered = [...page].sort(byId);
        for (const m of ordered) if ((await accept(m)).accepted) n++;
        if (ordered.length) { wm = ordered.at(-1)!.id; buffer.kvSet(K("watermark"), wm); }
        if (ordered.length < PAGE) break;
      }
      catchUp.lastAt = now();
      if (token !== null && token === session()) catchUp.caughtUp = token;
      if (!nameResolved) await maybeResolveChannelName();
      log.emit("bridge.backfilled", { bot: name, accepted: n, watermark: wm, caughtUp: catchUp.caughtUp !== null });
      return n;
    })();
    catchUp.inFlight = run.finally(() => { catchUp.inFlight = null; });
    return catchUp.inFlight;
  }

  // Gem's single t3 thread. Launch has no retry key, so the title carries a nonce recorded BEFORE launching; after a
  // crash the thread is found by that title instead of launching a second one. Fail closed: a lookup that cannot be
  // trusted (a listed item without a string title/threadId, or more than one exact match) and a launch answer without
  // a threadId escalate durably (kv `<key>:threadEscalated`) and nothing is launched or sent until a person clears it.
  const newThreadTitle = () => `${currentThreadLabel ?? name} (bridge ${now().toString(36)})`;
  async function ensureThread(): Promise<string> {
    const known = buffer.kvGet(K("threadId"));
    if (known) return known;
    let title = buffer.kvGet(K("threadTitle"));
    if (!title) { title = newThreadTitle(); buffer.kvSet(K("threadTitle"), title); }
    const threadId = await findOrLaunchThread(title);
    buffer.kvSet(K("threadId"), threadId);
    return threadId;
  }

  async function findOrLaunchThread(title: string): Promise<string> {
    const blocked = buffer.kvGet(K("threadEscalated"));
    if (blocked) throw new Error(`thread escalated: ${blocked}`);
    const escalate = (why: string) => {
      buffer.kvSet(K("threadEscalated"), why);
      log.emit("bridge.thread_escalated", { bot: name, why });
      return new Error(`thread escalated: ${why}`);
    };
    const listed = await t3.findThreads({ projectId, title });
    if (listed.some((t) => typeof t?.title !== "string" || typeof t?.threadId !== "string" || !t.threadId)) throw escalate("thread list item without a string title/threadId; lookup cannot rule out an earlier launch");
    const found = listed.filter((t) => t.title === title);
    if (found.length > 1) throw escalate(`${found.length} threads titled ${title}; refusing to pick one`);
    let threadId: unknown = found[0]?.threadId;
    if (!threadId) {
      threadId = (await t3.launch({ projectId, title, modelSelection }))?.threadId;
      if (typeof threadId !== "string" || !threadId) throw escalate("launch answered without a threadId");
    }
    log.emit("bridge.thread", { bot: name, threadId, adopted: Boolean(found[0]) });
    return threadId as string;
  }

  async function sendBatch(threadId: string, b: BatchRow): Promise<void> {
    log.emit("t3.send", { bot: name, batchId: b.id, mode: "queue", clientRequestId: b.client_request_id });
    try {
      const r = await t3.send({ threadId, message: b.text, mode: "queue", clientRequestId: b.client_request_id });
      buffer.recordSend(b.id, { ok: true, messageId: r.messageId, runId: r.runId, delivery: r.delivery });
      log.emit("t3.sent", { bot: name, batchId: b.id, delivery: r.delivery, runId: r.runId });
    } catch (e) {
      buffer.recordSend(b.id, { ok: false, error: errText(e) });
      log.emit("t3.send_failed", { bot: name, batchId: b.id, error: errText(e) });
    }
  }

  // Mentions: none, except allowed crew bots named as <@id> in a post (bot-to-bot hand-offs).
  const mentionsIn = (content: string) => [...bots.keys()].filter((id) => content.includes(`<@${id}>`) || content.includes(`<@!${id}>`));

  // ---- the outbox ----
  // Every message this bot posts goes through one durable queue (buffer `outbox`) and one worker, drainOutbox(), the
  // only code here that calls createMessage. Producers (replies, relays, stuck alerts and their follow-ups, thread
  // alerts, watchdog notices; the agent's Discord tool through the DB, lib/tools.ts) only enqueue, idempotently per key. The worker takes the head only:
  //   pending -> read the channel boundary (the newest message now), store `posting` + boundary, POST, then store the
  //              message id and the domain record (reply/relay part, alert, notice, thread alert) in one transaction;
  //   posting -> a POST may have happened: this bot's post with the same content strictly after the boundary (and, for
  //              a reply, referencing the same message), not recorded as any other post, is taken as it; none ->
  //              back to pending (a fresh boundary before the next POST); search unfinished -> stop.
  // Nothing behind an unsettled head is posted, so a crash can leave at most the head unrecorded. Invariant: the bot token has one writer, this bridge; another writer posting the same text with the token
  // while this bridge is down is indistinguishable and would be taken for the head.
  const lastPostedId = (): string | null => buffer.lastOutboxPost(conversationKey) ?? buffer.kvGet(K("watermark"));
  const resolveReplyTo = (h: OutboxRow): string | null => {
    if (!h.reply_to?.startsWith("outbox:")) return h.reply_to;
    const ref = buffer.outboxById(Number(h.reply_to.slice("outbox:".length)));
    return ref?.state === "posted" ? ref.channel_message_id : null;
  };
  function onPosted(h: OutboxRow, messageId: string): void {
    const [kind, a, b] = h.key.split(":");
    const meta = JSON.parse(h.meta) as { parts?: number };
    if (kind === "reply") buffer.recordReplyPart(Number(a), Number(b), meta.parts!, messageId);
    else if (kind === "relay") buffer.recordRelayPart(Number(a), Number(b), meta.parts!, messageId);
    else if (kind === "alert") buffer.markAlertPosted(Number(a), Number(b), messageId);
    else if (kind === "clear") buffer.markAlertCleared(Number(a), Number(b), messageId);
    else if (kind === "notice") buffer.markNoticePosted(Number(a), messageId);
    else if (kind === "talert" || kind === "tclear") {
      const st = threadAlertState();
      if (kind === "talert" && st.seq === Number(a) && st.msg === "") saveThreadAlert({ ...st, msg: messageId });
      if (kind === "tclear" && st.clear?.seq === Number(a)) { const { clear: _done, ...rest } = st; saveThreadAlert(rest); }
    }
  }
  // log event names as before the outbox (reply_posted/reply_found, relay_posted, stuck_alert, stuck_cleared, notice_posted)
  const postedEvent = (h: OutboxRow, found: boolean): string => {
    const kind = h.key.split(":")[0];
    if (kind === "reply") return found ? "bridge.reply_found" : "bridge.reply_posted";
    if (kind === "relay") return found ? "bridge.relay_found" : "bridge.relay_posted";
    if (kind === "alert" || kind === "talert" || kind === "longtoolstuck") return "bridge.stuck_alert_posted";
    if (kind === "clear" || kind === "tclear" || kind === "longtoolclear") return "bridge.stuck_cleared";
    if (kind === "tool") return found ? "bridge.tool_found" : "bridge.tool_posted";
    if (kind === "silent") return found ? "bridge.silent_note_found" : "bridge.silent_note_posted";
    return "bridge.notice_posted";
  };
  // Tool entries are checked again right before they go out: the channel they were made for must be this
  // bridge's channel and their target a message of the channel log; otherwise they are dropped, never posted.
  const toolMeta = (h: OutboxRow) => JSON.parse(h.meta) as { channel?: string; thread?: number; files?: StagedFile[] };
  // an entry with a `files` key is a post with files, whatever that key holds: a malformed one is dropped, never posted as plain text
  const hasFilesKey = (h: OutboxRow) => h.key.startsWith("tool:") && Object.hasOwn(toolMeta(h), "files");
  const toolFiles = (h: OutboxRow): StagedFile[] => { const f = h.key.startsWith("tool:") ? toolMeta(h).files : undefined; return Array.isArray(f) ? f : []; };
  // the staged copies of an entry that is posted or dropped are not needed any more
  const unstage = (h: OutboxRow) => { const f = toolFiles(h); if (f.length) { try { removeStaged({ files: f, stagingDir: attachmentsDir }); } catch (e) { log.emit("bridge.unstage_failed", { bot: name, key: h.key, error: errText(e) }); } } };
  // where an entry goes: the channel, or a thread this bot's tool created there (tool sends only)
  const targetOf = (h: OutboxRow): string => { const m = toolMeta(h); return h.key.startsWith("tool:") && m.thread === 1 && m.channel ? m.channel : channelId; };
  function toolRejected(h: OutboxRow): string | null {
    const meta = toolMeta(h);
    if (threadContext && h.key.startsWith("thread:")) return "cannot start a thread inside a thread";
    const inThread = h.key.startsWith("tool:") && meta.thread === 1;
    if (inThread ? !meta.channel || !buffer.isToolThread(conversationKey, meta.channel) : meta.channel !== channelId) return "channel not allowed";
    if (inThread && h.reply_to !== null) return "no reply targets in a thread";
    if (h.reply_to !== null && buffer.channelMessage(h.reply_to)?.channel_id !== channelId) return "target is not a message of the channel";
    if (h.key.startsWith("tool:") && ((!h.content.trim() && !hasFilesKey(h)) || h.content.length > PART)) return "content empty or too long";
    return null;
  }
  // Checks gate only the first attempt (R2): a tool entry is checked and possibly dropped
  // only while `pending`. Once it is `posting` its effect may exist; recovery settles it, and only when recovery shows
  // nothing happened does it go back to `pending` (and through the checks again).
  function rejectTool(h: OutboxRow, why: string): void {
    const cur = buffer.outboxById(h.id);
    if (cur?.state !== "pending") throw new Error(`rejectTool: ${h.key} is ${cur?.state ?? "missing"}, not pending; an attempted entry is settled by recovery, never dropped`);
    buffer.outboxDrop(h.id);
    unstage(h);
    log.emit("bridge.tool_rejected", { bot: name, key: h.key, why });
  }
  const errStatus = (e: unknown) => e as { status?: number; code?: number } | null;
  // A tool reaction. `posting` is stored before the PUT; the PUT is idempotent, so recovery repeats it. A deleted
  // target (404) means no reaction can exist: back to pending, where the check drops it.
  async function applyReaction(h: OutboxRow): Promise<void> {
    if (h.state === "pending") {
      const why = toolRejected(h);
      if (why) return rejectTool(h, why);
      buffer.outboxPosting(h.id, h.reply_to!);
    }
    try {
      await discord.react(channelId, h.reply_to!, h.content);
    } catch (e) {
      if (errStatus(e)?.status === 404) { buffer.outboxPending(h.id); return rejectTool(h, "target deleted"); }
      throw e;
    }
    buffer.outboxApplied(h.id);
    log.emit("bridge.tool_reacted", { bot: name, key: h.key, messageId: h.reply_to, ...(h.state === "posting" ? { recovered: true } : {}) });
  }
  // A tool thread from a channel message (its id is the message id). `posting` is stored before the create; after a
  // crash the thread is looked up by its starter message first (whatever the channel log still holds), and only if it
  // does not exist is it a fresh first attempt. Already existing counts as created.
  async function applyThread(h: OutboxRow): Promise<void> {
    if (h.state === "posting") {
      try {
        await discord.getChannel(h.reply_to!);
        buffer.outboxApplied(h.id);
        log.emit("bridge.tool_thread", { bot: name, key: h.key, threadId: h.reply_to, recovered: true });
        return;
      } catch (e) {
        if (errStatus(e)?.status !== 404) throw e;
        buffer.outboxPending(h.id); // nothing happened
      }
    }
    const why = toolRejected(h);
    if (why) return rejectTool(h, why);
    buffer.outboxPosting(h.id, h.reply_to!);
    try {
      await discord.startThread(channelId, h.reply_to!, h.content);
    } catch (e) {
      if (errStatus(e)?.code === 160004) { /* a thread already exists for this message */ }
      else if (errStatus(e)?.status === 404) { buffer.outboxPending(h.id); return rejectTool(h, "target deleted"); }
      else throw e;
    }
    buffer.outboxApplied(h.id);
    log.emit("bridge.tool_thread", { bot: name, key: h.key, threadId: h.reply_to });
  }
  // A tool edit of one of this bot's own posts (its target: a message id, or `outbox:<id>` of a post queued before it,
  // which is out by now). Checked again while pending: the place, the text, and that the target is a post of this
  // conversation there that names every crew bot the new text names. `posting` stores the target id before the PATCH;
  // the PATCH sets the same text again, so recovery repeats it. A deleted target (404): back to pending, then dropped.
  // Edits of one message queued faster than they go out collapse: a pending edit that a newer valid edit of the same
  // message follows is done without a PATCH (its text would be replaced at once), so only the latest text is sent.
  const editPlace = (h: OutboxRow) => { const m = toolMeta(h); return m.thread === 1 ? m.channel ?? "" : channelId; };
  function editCheck(h: OutboxRow): { why: string } | { messageId: string } {
    const meta = toolMeta(h), place = editPlace(h);
    const id = resolveReplyTo(h);
    const post = id === null ? undefined : buffer.outboxByMessage(conversationKey, id);
    const at = post ? (JSON.parse(post.meta) as { thread?: number; channel?: string }) : null;
    const why = (meta.thread === 1 ? !buffer.isToolThread(conversationKey, place) : meta.channel !== channelId) ? "channel not allowed"
      : !h.content.trim() || h.content.length > PART ? "content empty or too long"
      : !post || (meta.thread === 1 ? at!.thread !== 1 || at!.channel !== place : at!.thread === 1) ? "target is not a post of this bot there"
      : mentionsIn(h.content).some((u) => !mentionsIn(post.content).includes(u)) ? "an edit cannot add mentions" : null;
    return why ? { why } : { messageId: id! };
  }
  // Returns false when the drain should stop for this step (a refusal under REFUSE_LIMIT).
  async function applyEdit(h: OutboxRow): Promise<boolean> {
    const place = editPlace(h);
    let messageId = h.boundary ?? "";
    if (h.state === "pending") {
      const c = editCheck(h);
      if ("why" in c) { rejectTool(h, c.why); return true; }
      messageId = c.messageId;
    } else if (place !== channelId && !buffer.isToolThread(conversationKey, place)) {
      buffer.outboxPending(h.id);
      rejectTool(h, "channel not allowed");
      return true;
    }
    // also for an attempted one (`posting`, e.g. throttled): the newer text replaces it anyway, so it is not repeated
    const newer = buffer.pendingEditsAfter(conversationKey, h.id).find((n) => { const d = editCheck(n); return "messageId" in d && d.messageId === messageId && editPlace(n) === place; });
    if (newer) {
      buffer.outboxApplied(h.id);
      log.emit("bridge.tool_edit_superseded", { bot: name, key: h.key, by: newer.key, messageId });
      return true;
    }
    if (h.state === "pending") buffer.outboxPosting(h.id, messageId);
    try {
      await discord.editMessage(place, messageId, { content: h.content, allowed_mentions: { parse: [] } });
    } catch (e) {
      const status = errStatus(e)?.status;
      if (status === 404) { buffer.outboxPending(h.id); rejectTool(h, "target deleted"); return true; }
      if (status === undefined || !REFUSED.has(status)) throw e; // 5xx, network, timeout: repeated (or superseded) next step
      return countRefusal(h, status) >= REFUSE_LIMIT; // Discord refused it: counted, and dropped at the limit so the queue moves on
    }
    buffer.atomically(() => { buffer.outboxEditConfirmed(h.id, messageId); if (state.botUserId) buffer.editChannelMessage(messageId, state.botUserId, h.content); });
    log.emit("bridge.tool_edited", { bot: name, key: h.key, messageId, ...(h.state === "posting" ? { recovered: true } : {}) });
    return true;
  }
  let verifiedPendingReqSeq: number | null = null;
  let verifiedProviderRetrySeq: number | null = null;
  let verifiedSilentTurnSeq: number | null = null;
  let verifiedLongToolSeq: number | null = null;
  async function staleAlert(h: OutboxRow): Promise<boolean> {
    const [kind, a, b] = h.key.split(":");
    if (kind === "alert") {
      const batch = buffer.batch(Number(a));
      if (batch && batch.episode === Number(b)) return false;
      buffer.atomically(() => { if (buffer.outboxDrop(h.id)) buffer.markAlertWithdrawn(Number(a), Number(b)); });
      log.emit("bridge.stuck_alert_withdrawn", { bot: name, key: h.key });
      return true;
    }
    if (kind === "talert") {
      const st = threadAlertState();
      if (buffer.kvGet(K("threadEscalated")) && st.seq === Number(a)) return false;
      buffer.atomically(() => { if (buffer.outboxDrop(h.id) && st.seq === Number(a) && st.msg === "") saveThreadAlert({ seq: st.seq + 1, msg: null, ...(st.clear ? { clear: st.clear } : {}) }); });
      log.emit("bridge.stuck_alert_withdrawn", { bot: name, key: h.key, thread: true });
      return true;
    }
    if (kind === "preq") {
      const seq = Number(a);
      const st = pendingReqState();
      if (!st.active || st.active.seq !== seq) {
        buffer.outboxDrop(h.id);
        log.emit("bridge.pending_request_alert_withdrawn", { bot: name, key: h.key });
        return true;
      }
      if (verifiedPendingReqSeq === seq) return false;
      const bound = buffer.kvGet(K("threadId"));
      let projection: Projection | null = null;
      if (bound) {
        try { projection = await t3.projection(bound); } catch (e) { log.emit("bridge.projection_unavailable", { bot: name, error: errText(e) }); }
      }
      if (bound && !projection) {
        // Projection temporarily unreachable: drop the unverified alert and reset `alerted` so ordinary outbox
        // traffic still drains; reconcilePendingRequest will re-alert if the request is still blocking once readable.
        buffer.atomically(() => {
          if (buffer.outboxDrop(h.id) && st.active?.seq === seq) {
            const nextSeq = st.seq + 1;
            savePendingReqState({ ...st, seq: nextSeq, active: { ...st.active, seq: nextSeq, alerted: false } });
          }
        });
        log.emit("bridge.pending_request_alert_withdrawn", { bot: name, key: h.key, reason: "projection unavailable" });
        return true;
      }
      const found = bound ? findBlockingRequest(projection, st.active.runId) : null;
      if (found && found.requestId === st.active.requestId && found.runId === st.active.runId) {
        verifiedPendingReqSeq = seq;
        return false;
      }
      const open = buffer.openBatches(conversationKey)[0] ?? null;
      const prev = st.active;
      buffer.atomically(() => {
        if (!buffer.outboxDrop(h.id)) return;
        let batchPause = st.batchPause && open && st.batchPause.batchId === open.id && st.batchPause.episode === open.episode ? st.batchPause : null;
        if (prev.batchId !== null && prev.batchEpisode !== null && open && prev.batchId === open.id && prev.batchEpisode === open.episode) {
          batchPause = { batchId: prev.batchId, episode: prev.batchEpisode, ms: (batchPause?.ms ?? 0) + Math.max(0, now() - Math.max(prev.since, open.status_since)) };
        }
        savePendingReqState({ seq: st.seq, active: null, batchPause });
      });
      log.emit("bridge.pending_request_alert_withdrawn", { bot: name, key: h.key, kind: prev.kind, requestId: prev.requestId, runId: prev.runId });
      return true;
    }
    if (kind === "pretry") {
      const seq = Number(a);
      const st = providerRetryState();
      if (!st.active || st.active.seq !== seq) {
        buffer.outboxDrop(h.id);
        log.emit("bridge.provider_retry_withdrawn", { bot: name, key: h.key });
        return true;
      }
      if (verifiedProviderRetrySeq === seq) return false;
      const bound = buffer.kvGet(K("threadId"));
      let projection: Projection | null = null;
      if (bound) {
        try { projection = await t3.projection(bound); } catch (e) { log.emit("bridge.projection_unavailable", { bot: name, error: errText(e) }); }
      }
      if (bound && !projection) {
        buffer.atomically(() => {
          if (buffer.outboxDrop(h.id) && st.active?.seq === seq) saveProviderRetryState({ seq: st.seq, active: null });
        });
        log.emit("bridge.provider_retry_withdrawn", { bot: name, key: h.key, reason: "projection unavailable" });
        return true;
      }
      const open = buffer.openBatches(conversationKey)[0] ?? null;
      const liveRun = bound && open?.status === "sent"
        ? projection?.runs?.find((r) => r?.id === st.active!.runId && !TERMINAL.has(r.status) && r.status !== "queued") ?? null
        : null;
      const found = liveRun ? findProviderRetryState(projection, liveRun.id, st.active.itemId ?? null) : null;
      if (liveRun && found?.status === "retrying" && found.episodeKey === st.active.episodeKey) {
        verifiedProviderRetrySeq = seq;
        return false;
      }
      const prev = st.active;
      buffer.atomically(() => {
        if (buffer.outboxDrop(h.id) && st.active?.seq === seq) saveProviderRetryState({ seq: st.seq, active: null });
      });
      log.emit("bridge.provider_retry_withdrawn", { bot: name, key: h.key, runId: prev.runId });
      return true;
    }
    if (kind === "silentturn") {
      const seq = Number(a);
      const st = silentTurnState();
      if (!st.active || st.active.seq !== seq) {
        buffer.outboxDrop(h.id);
        log.emit("bridge.silent_turn_withdrawn", { bot: name, key: h.key });
        return true;
      }
      if (verifiedSilentTurnSeq === seq) return false;
      const bound = buffer.kvGet(K("threadId"));
      let projection: Projection | null = null;
      if (bound) {
        try { projection = await t3.projection(bound); } catch (e) { log.emit("bridge.projection_unavailable", { bot: name, error: errText(e) }); }
      }
      if (bound && !projection) {
        buffer.atomically(() => {
          if (buffer.outboxDrop(h.id) && st.active?.seq === seq) saveSilentTurnState({ seq: st.seq, active: null });
        });
        log.emit("bridge.silent_turn_withdrawn", { bot: name, key: h.key, reason: "projection unavailable" });
        return true;
      }
      const open = buffer.openBatches(conversationKey)[0] ?? null;
      const found = bound && open?.status === "sent"
        ? findSilentTurn(projection, st.active.runId, now(), { limitMs: silentTurnAlertMs, fallbackStartMs: open.status_since })
        : null;
      if (found && found.runId === st.active.runId && found.lastActivityMs === st.active.lastActivityMs) {
        verifiedSilentTurnSeq = seq;
        return false;
      }
      const prev = st.active;
      buffer.atomically(() => {
        if (buffer.outboxDrop(h.id) && st.active?.seq === seq) saveSilentTurnState({ seq: st.seq, active: null });
      });
      log.emit("bridge.silent_turn_withdrawn", { bot: name, key: h.key, runId: prev.runId });
      return true;
    }
    if (kind === "longtool" || kind === "longtoolstuck") {
      const seq = Number(a);
      const isStuck = kind === "longtoolstuck";
      const st = longToolState();
      const matchesSeq = isStuck ? st.active?.stuckSeq === seq : st.active?.infoSeq === seq;
      if (!st.active || !matchesSeq) {
        buffer.outboxDrop(h.id);
        log.emit("bridge.long_tool_withdrawn", { bot: name, key: h.key });
        return true;
      }
      if (verifiedLongToolSeq === seq) return false;
      const bound = buffer.kvGet(K("threadId"));
      let projection: Projection | null = null;
      if (bound) {
        try { projection = await t3.projection(bound); } catch (e) { log.emit("bridge.projection_unavailable", { bot: name, error: errText(e) }); }
      }
      const open = buffer.openBatches(conversationKey)[0] ?? null;
      const found = bound && projection && open?.status === "sent"
        ? findOpenToolItem(projection, st.active.runId, now(), { fallbackStartMs: open.status_since })
        : null;
      const limit = isStuck ? longToolStuckMs : longToolInfoMs;
      if (found && found.runId === st.active.runId && found.itemKey === st.active.itemKey && found.ageMs >= limit) {
        verifiedLongToolSeq = seq;
        return false;
      }
      const prev = st.active;
      buffer.atomically(() => {
        if (!buffer.outboxDrop(h.id)) return;
        const cur = longToolState();
        if (!cur.active) return;
        if (isStuck && cur.active.stuckSeq === seq) {
          saveLongToolState({
            seq: cur.seq,
            active: cur.active.infoSeq !== null ? { ...cur.active, stage: "info", stuckSeq: null } : null,
          });
        } else if (!isStuck && cur.active.infoSeq === seq) {
          saveLongToolState({ seq: cur.seq, active: cur.active.stage === "info" ? null : { ...cur.active, infoSeq: null } });
        }
      });
      log.emit("bridge.long_tool_withdrawn", { bot: name, key: h.key, runId: prev.runId, ...(bound && !projection ? { reason: "projection unavailable" } : {}) });
      return true;
    }
    return false;
  }
  // A bridge-owned silent-feedback reaction (#82): PUT is idempotent, so recovery repeats it; 404 drops it,
  // and repeated 4xx refusals drop it after REFUSE_LIMIT without stalling the outbox.
  async function applySilentReaction(h: OutboxRow): Promise<boolean> {
    if (h.state === "pending") buffer.outboxPosting(h.id, h.reply_to!);
    try {
      await discord.react(channelId, h.reply_to!, h.content);
    } catch (e) {
      const status = errStatus(e)?.status;
      if (status === 404) { buffer.outboxPending(h.id); rejectTool(h, "target deleted"); return true; }
      if (status === undefined || !REFUSED.has(status)) throw e;
      return countRefusal(h, status) >= REFUSE_LIMIT;
    }
    buffer.outboxApplied(h.id);
    log.emit("bridge.silent_reacted", { bot: name, key: h.key, messageId: h.reply_to, ...(h.state === "posting" ? { recovered: true } : {}) });
    return true;
  }
  async function drainOutbox(): Promise<boolean> {
    for (;;) {
      const h = buffer.outboxHead(conversationKey);
      if (!h) return true;
      if (h.key.startsWith("react:")) { await applyReaction(h); continue; }
      if (h.key.startsWith("sreact:")) { if (await applySilentReaction(h)) continue; return false; }
      if (h.key.startsWith("thread:")) { await applyThread(h); continue; }
      if (h.key.startsWith("edit:")) { if (await applyEdit(h)) continue; return false; }
      const replyTo = resolveReplyTo(h);
      const target = targetOf(h);
      if (h.state === "posting") {
        // Never stall the parent outbox in channel-history recovery for a revoked/closed thread target.
        if (target !== channelId && !buffer.isToolThread(conversationKey, target)) {
          buffer.atomically(() => {
            buffer.outboxPending(h.id);
            buffer.kvDelete(K(`outboxSearch:${h.id}`));
            buffer.kvDelete(K(`outboxEnd:${h.id}`));
          });
          rejectTool(h, "channel not allowed");
          continue;
        }
        const r = await searchOwnPost(K(`outboxSearch:${h.id}`), h.boundary!, h.content, replyTo, target, toolFiles(h).map((f) => f.name));
        if (r.status === "unknown") { log.emit("bridge.outbox_search_incomplete", { bot: name, key: h.key }); return false; }
        if (r.status === "found") {
          buffer.outboxPosted(h.id, r.message.id, () => onPosted(h, r.message.id));
          unstage(h);
          log.emit(postedEvent(h, true), { bot: name, key: h.key, channelMessageId: r.message.id, recovered: true });
          continue;
        }
        buffer.outboxPending(h.id);
        buffer.kvDelete(K(`outboxSearch:${h.id}`));
        buffer.kvDelete(K(`outboxEnd:${h.id}`));
        continue;
      }
      const tool = h.key.startsWith("tool:");
      // Reject disallowed tool targets (e.g. a closed/denied thread) before touching Discord or stalling the parent outbox.
      if (tool) { const why = toolRejected(h); if (why) { rejectTool(h, why); continue; } }
      const boundary = await channelEnd(K(`outboxEnd:${h.id}`), target === channelId ? lastPostedId() : buffer.lastOutboxPost(conversationKey, target) ?? target, target);
      if (boundary === null) return false;
      // A pending alert is checked again right before its POST, after the boundary read: if its
      // episode, escalation, or blocking pending request ended while it waited (or across a restart), it is withdrawn
      // never posted.
      if (await staleAlert(h)) continue;
      if (tool) { const why = toolRejected(h); if (why) { rejectTool(h, why); continue; } }
      // the files of a tool post, validated again against the staging directory right before they go out
      let upload: { name: string; data: Uint8Array }[] = [];
      if (hasFilesKey(h)) { try { upload = readStaged({ files: toolMeta(h).files, stagingDir: attachmentsDir }); } catch (e) { rejectTool(h, `attachment: ${errText(e)}`); continue; } }
      buffer.outboxPosting(h.id, boundary);
      const silent = h.key.startsWith("silent:");
      // a tool post may ping only the crew bots it names that are still allowed now; silent notes never ping anyone
      const users = silent ? [] : (JSON.parse(h.users) as string[]).filter((u) => !tool || mentionsIn(h.content).includes(u));
      let m: DiscordMessage;
      try {
        m = await discord.createMessage(target, { content: h.content, nonce: h.nonce, enforce_nonce: true,
          allowed_mentions: { parse: [] as string[], ...(users.length ? { users } : {}), ...(tool || silent ? { replied_user: false } : {}) },
          ...(replyTo ? { message_reference: { message_id: replyTo, channel_id: target, fail_if_not_exists: false } } : {}), ...(upload.length ? { files: upload } : {}) });
      } catch (e) {
        const status = errStatus(e)?.status;
        if (status === undefined || !REFUSED.has(status)) throw e; // 5xx, network, timeout: a post may exist; recovery decides
        if (countRefusal(h, status) < REFUSE_LIMIT) return false; // the next step tries again; nothing behind it goes out meanwhile
        unstage(h);
        continue;
      }
      buffer.outboxPosted(h.id, m.id, () => onPosted(h, m.id));
      unstage(h);
      log.emit(postedEvent(h, false), { bot: name, key: h.key, channelMessageId: m.id });
    }
  }

  // Discord refused the request: nothing was created (or changed). Back to pending with the refusal counted, and after
  // REFUSE_LIMIT refusals dropped, all in one transaction: a restart can neither lose a refusal nor post again.
  function countRefusal(h: OutboxRow, status: number): number {
    const n = buffer.atomically(() => {
      buffer.outboxPending(h.id);
      buffer.kvDelete(K(`outboxEnd:${h.id}`));
      const count = Number(buffer.kvGet(K(`outboxRefused:${h.id}`)) ?? 0) + 1;
      buffer.kvSet(K(`outboxRefused:${h.id}`), String(count));
      if (count >= REFUSE_LIMIT) dropRefused(h);
      return count;
    });
    log.emit("bridge.outbox_refused", { bot: name, key: h.key, status, attempts: n });
    if (n >= REFUSE_LIMIT) log.emit("bridge.outbox_dropped", { bot: name, key: h.key });
    return n;
  }
  // A post Discord refused REFUSE_LIMIT times (a missing permission, a file the channel does not allow, a message it
  // rejects) is dropped so the queue moves on. What waited for it is closed (a reply counts as answered with nothing
  // posted, a relay as empty), and one notice says so in the channel, without ids or the error. A refused notice or alert
  // gets no notice of its own, so a channel that refuses everything cannot loop.
  // Runs inside the caller's transaction; the staged copies are removed after it (a file system step).
  function dropRefused(h: OutboxRow): void {
    const [kind, a, b] = h.key.split(":");
    const parts = (JSON.parse(h.meta) as { parts?: number }).parts ?? 1;
    buffer.atomically(() => {
      buffer.outboxDrop(h.id);
      // only this part is settled, as skipped: the reply or relay is done once all its parts are (the others still post)
      if (kind === "reply") buffer.recordReplyPart(Number(a), Number(b), parts, `refused:${h.id}`);
      else if (kind === "relay") buffer.recordRelayPart(Number(a), Number(b), parts, `refused:${h.id}`);
      if (!["notice", "alert", "clear", "talert", "tclear", "refused", "ralert", "rclear", "silent", "sreact", "preq", "pclear", "pretry", "pretryclear", "silentturn", "silentclear", "longtool", "longtoolstuck", "longtoolclear"].includes(kind)) {
        buffer.enqueue(conversationKey, { key: `refused:${h.id}`, nonce: `f${h.id}`,
          content: kind === "edit" ? `⚠️ ${name} could not update one of its messages here: Discord refused the edit. It was skipped so later messages can go out.`
            : `⚠️ ${name} could not post one message here: Discord refused it (for example a missing permission or a file type that isn't allowed). It was skipped so later messages can go out.` });
      }
      buffer.kvDelete(K(`outboxRefused:${h.id}`));
      // counted for /status too, so a skip stays visible when the channel refuses the notice as well
      buffer.kvSet(K("skippedPosts"), String(Number(buffer.kvGet(K("skippedPosts")) ?? 0) + 1));
    });
  }

  // The newest message id in the channel, read forward from `from` (or the watermark), resumable in `progressKey`;
  // null when the page budget ran out before the end.
  async function channelEnd(progressKey: string, from: string | null, ch = channelId): Promise<string | null> {
    let after = buffer.kvGet(progressKey) ?? from;
    if (after === null) throw new Error("channelEnd: no watermark (initWatermark() must run first)");
    for (let page = 0; page < searchPagesPerStep; page++) {
      const msgs = await discord.messagesAfter(ch, after);
      if (!Array.isArray(msgs)) throw new Error("messagesAfter: not an array");
      const ordered = [...msgs].sort(byId);
      if (ordered.length) after = ordered.at(-1)!.id;
      if (ordered.length < PAGE) return after;
      buffer.kvSet(progressKey, after);
    }
    log.emit("bridge.outbox_boundary_incomplete", { bot: name, after });
    return null;
  }

  const sameNames = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join("\0") === [...b].sort().join("\0");
  // This bot's post with exactly `text` (and, if given, replying to `replyTo`) after `startAfter`, not recorded as
  // another post; resumable across steps (progress in kv); a full page budget without an answer is "unknown".
  async function searchOwnPost(progressKey: string, startAfter: string, text: string, replyTo: string | null, ch = channelId, fileNames: string[] = []): Promise<Found> {
    let after = buffer.kvGet(progressKey) ?? startAfter;
    for (let page = 0; page < searchPagesPerStep; page++) {
      const msgs = await discord.messagesAfter(ch, after);
      if (!Array.isArray(msgs)) throw new Error("messagesAfter: not an array");
      const ordered = [...msgs].sort(byId);
      const hit = ordered.find((m) => m.author?.id === state.botUserId && String(m.content ?? "").trim() === text.trim() &&
        (replyTo === null || m.message_reference?.message_id === replyTo) && (!fileNames.length || sameNames(attachmentNames(m.attachments), fileNames)) && !buffer.isRecordedPost(m.id));
      if (hit) return { status: "found", message: hit };
      if (ordered.length < PAGE) return { status: "absent" };
      after = ordered.at(-1)!.id;
      buffer.kvSet(progressKey, after);
    }
    return { status: "unknown" };
  }

  // Whether `runId` itself produced a non-dropped Discord posting tool call (send, edit, react, thread) in any of this
  // bot's allowed channels. Driven by the run's own t3 activity items and cross-checked against the bridge outbox so
  // cross-channel posts suppress silence while unrelated concurrent runs or failed/dropped calls do not (#82).
  const DISCORD_POST_TOOL = /(?:^|__|\.|\/)discord_(send|edit|react|thread)$/;
  const botScope = (() => { const dot = conversationKey.indexOf("."); return { botPrefix: dot > 0 ? conversationKey.slice(0, dot + 1) : null, conversationKey }; })();
  const tryParseJson = (v: unknown): Record<string, unknown> | null => {
    if (typeof v !== "string") return null;
    try { const p = JSON.parse(v); return p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : null; } catch { return null; }
  };
  const extractToolOutput = (output: unknown): Record<string, unknown> | null => {
    if (typeof output === "string") return tryParseJson(output);
    if (!output || typeof output !== "object" || Array.isArray(output)) return null;
    const o = output as Record<string, unknown>;
    if (typeof o.content === "string") return tryParseJson(o.content) ?? o;
    if (Array.isArray(o.content)) {
      for (const part of o.content) {
        if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
          const parsed = tryParseJson((part as { text: string }).text);
          if (parsed) return parsed;
        }
      }
    }
    return o;
  };
  function runPostedViaTool(runId: string, read: ThreadRead): boolean {
    for (const item of read.items ?? []) {
      if (item.runId !== runId) continue;
      if (item.type !== "dynamic_tool" && item.type !== "mcp_tool_call") continue;
      if (item.status === "failed" || item.status === "cancelled" || item.status === "error") continue;
      const text = typeof item.text === "string" ? item.text : "";
      const obj = tryParseJson(text);
      const rawName = (typeof obj?.toolName === "string" ? obj.toolName
        : typeof obj?.name === "string" ? obj.name
        : typeof obj?.tool === "string" ? obj.tool
        : /"toolName"\s*:\s*"([^"]+)"/.exec(text)?.[1]) ?? "";
      const match = DISCORD_POST_TOOL.exec(rawName);
      if (!match) continue;
      const op = match[1];
      if (obj?.isError === true || (obj?.output && typeof obj.output === "object" && (obj.output as { isError?: unknown }).isError === true)) continue;
      const outObj = obj ? extractToolOutput(obj.output) : null;
      if (outObj?.replay === true || outObj?.status === "rejected by the bridge") continue;
      const ref = typeof outObj?.ref === "string" ? outObj.ref : null;
      const outStatus = typeof outObj?.status === "string" ? outObj.status : null;
      if (ref) {
        const dbState = buffer.outboxStateByRef(botScope, ref);
        if (dbState === "dropped") continue;
        if (dbState !== null) return true;
        if (outStatus === "queued" || outStatus === "posted" || outStatus === "done") return true;
        continue;
      }
      // If untruncated output was present without a ref, the call did not queue a post (e.g. an error text).
      if (obj !== null && obj.output !== undefined && item.textTruncated !== true) continue;
      // Missing or truncated output: scope the fallback lookup to the call's target channel and (op, idempotency_key).
      // If the target cannot be determined either, stay silent (avoid a misleading "chose not to reply" note).
      const inputObj = obj?.input && typeof obj.input === "object" && !Array.isArray(obj.input) ? (obj.input as Record<string, unknown>) : null;
      const targetChannel = (typeof inputObj?.channel === "string" ? inputObj.channel : null)
        ?? (obj === null ? /"channel"\s*:\s*"([^"]+)"/.exec(text)?.[1] ?? null : null);
      const idemKey = (typeof inputObj?.idempotency_key === "string" ? inputObj.idempotency_key : null)
        ?? (obj === null ? /"idempotency_key"\s*:\s*"([^"]+)"/.exec(text)?.[1] ?? null : null);
      if (!targetChannel || !idemKey) return true;
      const dbState = buffer.outboxStateByTargetRequest(botScope, targetChannel, op, idemKey);
      if (dbState === "dropped" || dbState === null) continue;
      return true;
    }
    return false;
  }

  // Target message id for deliberate-silence feedback (#82), or null if it does not apply.
  function silentFeedbackTarget(b: BatchRow, runId: string, read: ThreadRead): string | null {
    if (silentFeedback === "off") return null;
    const rows = buffer.inboundOf(b.id);
    if (rows.some((r) => isWrapupText(r.text))) return null;
    const hit = rows.find((r) => r.source === "discord" && r.author_kind === "human" && buffer.kvGet(K(`directMention:${r.source_message_id}`)) === "1");
    if (!hit) return null;
    if (runPostedViaTool(runId, read)) return null;
    return hit.source_message_id;
  }
  function cleanupBatchMeta(b: BatchRow): void {
    for (const r of buffer.inboundOf(b.id)) buffer.kvDelete(K(`directMention:${r.source_message_id}`));
  }

  // A delivered batch's reply, queued part by part (part 0 replies to the batch's first message). False if the
  // reply cannot be read in full yet.
  function queueReply(b: BatchRow, read: ThreadRead): boolean {
    // The batch's run: as acknowledged, else the run of its stored user message (never "whatever ran last").
    const runId = batchRunId(b, read);
    if (!runId) { log.emit("bridge.reply_no_run", { bot: name, batchId: b.id }); return false; }
    const last = (read.items ?? []).filter((i) => i.runId === runId && i.type === "assistant_message").at(-1);
    if (last && (last.textTruncated !== false || (last.nextTextOffset ?? null) !== null)) { log.emit("bridge.reply_incomplete", { bot: name, batchId: b.id }); return false; }
    const final = withoutLocalImages(last?.text);
    // A final of exactly NO_REPLY: complete, nothing posted unless deliberate-silence feedback applies (#82).
    if (isNoReply(final) && !buffer.postedParts(b.id).length && !buffer.outboxEntry(conversationKey, `reply:${b.id}:0`)) {
      const target = silentFeedbackTarget(b, runId, read);
      buffer.atomically(() => {
        buffer.markReplyNone(b.id);
        if (target && silentFeedback === "note") {
          buffer.enqueue(conversationKey, { key: `silent:${b.id}`, content: SILENT_NOTE_TEXT, nonce: `q${b.id}`, replyTo: target, users: [], meta: { silent: 1 } });
        } else if (target && silentFeedback === "reaction") {
          buffer.enqueue(conversationKey, { key: `sreact:${b.id}`, content: SILENT_REACTION_EMOJI, nonce: `qr${b.id}`, replyTo: target, users: [], meta: { silent: 1 } });
        }
        cleanupBatchMeta(b);
      });
      log.emit(target ? "bridge.reply_silent_feedback" : "bridge.reply_none", { bot: name, batchId: b.id, ...(target ? { mode: silentFeedback } : {}) });
      return true;
    }
    const existing0 = buffer.outboxEntry(conversationKey, `reply:${b.id}:0`);
    const posted = buffer.postedParts(b.id);
    const legacySplit = (existing0 !== undefined || posted.length > 0)
      && (existing0 ? (JSON.parse(existing0.meta) as { split?: number }).split !== 2 : true);
    const clean = withoutNoReply(final);
    const parts = legacySplit ? splitFixed(clean) : splitReply(clean);
    const first = buffer.inboundOf(b.id)[0];
    if (!first) throw new Error(`batch ${b.id} has no inbound rows`);
    const done = new Set(posted.map((p) => p.part));
    buffer.atomically(() => {
      for (let i = 0; i < parts.length; i++) {
        if (done.has(i) || buffer.outboxEntry(conversationKey, `reply:${b.id}:${i}`)) continue;
        buffer.enqueue(conversationKey, { key: `reply:${b.id}:${i}`, content: parts[i], nonce: `b${b.id}p${i}`,
          replyTo: i === 0 && first.source === "discord" ? first.source_message_id : null, users: mentionsIn(parts[i]),
          meta: { parts: parts.length, ...(legacySplit ? {} : { split: 2 }) } });
      }
      cleanupBatchMeta(b);
    });
    return true;
  }

  // A /new that is stuck in its handoff, archive or confirm stage
  // raises one stuck alert after RESET_STUCK_MS (kv `resetAlert` = the reset's id) and a follow-up, as a reply to it, once
  // that reset is gone. drain and wrapup wait for the agent's own turn, which the batch alerts already watch.
  function resetAlertPass(): void {
    const rs = resetState(), alerted = buffer.kvGet(K("resetAlert"));
    if (rs && (rs.stage === "archive" || rs.stage === "confirm" || rs.stage === "handoff") && alerted !== rs.id && now() - (rs.stageSince ?? now()) >= RESET_STUCK_MS) {
      const reason = rs.stage === "handoff" ? "waiting for the standing-job handoff and old session to settle"
        : rs.stage === "archive" ? "the old session could not be archived" : "the fresh session could not be started";
      buffer.atomically(() => {
        buffer.enqueue(conversationKey, { key: `ralert:${rs.id}`, nonce: `w${rs.id}`, content: `⚠️ Stuck, needs help: ${name}'s /new could not finish (${reason}). It keeps trying.` });
        buffer.kvSet(K("resetAlert"), rs.id);
      });
      log.emit("bridge.reset_stuck", { bot: name, stage: rs.stage });
    }
    if (alerted && rs?.id !== alerted) {
      buffer.atomically(() => {
        buffer.enqueue(conversationKey, { key: `rclear:${alerted}`, nonce: `v${alerted}`, content: `✅ The stuck /new above went through.`, replyTo: refTo(buffer.outboxEntry(conversationKey, `ralert:${alerted}`)) });
        buffer.kvDelete(K("resetAlert"));
      });
    }
  }

  // Stuck alerts: visible "stuck, needs help" in the channel instead of going quiet. One alert per batch and
  // status episode (stuck.ts limits), a follow-up note once that episode is over (a reply to the alert when it went
  // out), both with a nonce; no mentions, no ids or paths in the text. A thread escalation (no trustworthy t3 thread)
  // alerts once as well, and clears when a person removes it. Runs first in every step, before anything that needs
  // t3, so a t3 outage still surfaces. Everything is queued in the outbox; an alert recorded but never attempted when
  // its episode ends is withdrawn and only the follow-up goes out.
  type ThreadAlert = { seq: number; msg: string | null; clear?: { seq: number; ref: string | null } };
  const threadAlertState = (): ThreadAlert => JSON.parse(buffer.kvGet(K("threadAlert")) ?? '{"seq":0,"msg":null}') as ThreadAlert;
  const saveThreadAlert = (v: ThreadAlert) => buffer.kvSet(K("threadAlert"), JSON.stringify(v));
  type PendingReqActive = {
    seq: number; requestId: string; runId: string; kind: BlockingRequestKind; since: number;
    alerted: boolean; hasBatch: boolean; batchId: number | null; batchEpisode: number | null;
  };
  type PendingReqAlertState = {
    seq: number;
    active: PendingReqActive | null;
    batchPause: { batchId: number; episode: number; ms: number } | null;
  };
  const pendingReqState = (): PendingReqAlertState =>
    JSON.parse(buffer.kvGet(K("pendingReqAlert")) ?? '{"seq":0,"active":null,"batchPause":null}') as PendingReqAlertState;
  const savePendingReqState = (v: PendingReqAlertState) => buffer.kvSet(K("pendingReqAlert"), JSON.stringify(v));
  // Track genuinely blocking t3 approval/input requests correlated to a live run (#108). Alerts once after
  // `pendingRequestAlertMs`, deduplicates across restarts, withdraws unsent alerts if cleared early, and posts one
  // reply follow-up once resolved or when the run ends. Returns true if an active blocking request is currently open.
  function reconcilePendingRequest({ projection, read, targetRunId, batch }: {
    projection: Projection | null; read: ThreadRead; targetRunId: string | null; batch: BatchRow | null;
  }): { active: boolean; queued: boolean } {
    const st = pendingReqState();
    const runStatusOf = (runId: string): string | null =>
      projection?.runs?.find((r) => r.id === runId)?.status
      ?? (read.recentRuns ?? []).find((r) => r.runId === runId)?.status
      ?? null;
    let queued = false;
    // Drop stale batchPause once its batch/episode is no longer open.
    const open = buffer.openBatches(conversationKey)[0] ?? null;
    const basePause = st.batchPause && open && st.batchPause.batchId === open.id && st.batchPause.episode === open.episode
      ? st.batchPause : null;

    if (!projection || !Array.isArray(projection.runs)) {
      // Transient projection outage: fail conservatively, except clear if `read` already proves the alerted run ended.
      const act = st.active;
      const rs = act ? runStatusOf(act.runId) : null;
      if (act && rs && TERMINAL.has(rs)) {
        buffer.atomically(() => {
          const alertEntry = buffer.outboxEntry(conversationKey, `preq:${act.seq}`);
          if (act.alerted) {
            if (alertEntry?.state === "pending" && buffer.outboxDrop(alertEntry.id)) {
              log.emit("bridge.pending_request_alert_withdrawn", { bot: name, kind: act.kind, requestId: act.requestId, runId: act.runId });
            } else {
              buffer.enqueue(conversationKey, {
                key: `pclear:${act.seq}`, nonce: `pc${act.seq}`,
                content: pendingRequestClearText(act.kind, rs, name),
                replyTo: refTo(alertEntry),
              });
              queued = true;
              log.emit("bridge.pending_request_cleared", { bot: name, kind: act.kind, requestId: act.requestId, runId: act.runId, runStatus: rs });
            }
          }
          savePendingReqState({ seq: st.seq, active: null, batchPause: basePause });
        });
        return { active: false, queued };
      }
      return { active: st.active !== null, queued: false };
    }

    const found = findBlockingRequest(projection, targetRunId);
    let active = st.active;
    let batchPause = basePause;
    let changed = batchPause !== st.batchPause;

    const sameActive = Boolean(active && found && active.requestId === found.requestId && active.runId === found.runId);
    buffer.atomically(() => {
      if (active && !sameActive) {
        const prev = active;
        if (prev.batchId !== null && prev.batchEpisode !== null && open && prev.batchId === open.id && prev.batchEpisode === open.episode) {
          const added = Math.max(0, now() - Math.max(prev.since, open.status_since));
          batchPause = { batchId: prev.batchId, episode: prev.batchEpisode, ms: (batchPause?.ms ?? 0) + added };
        }
        if (prev.alerted) {
          const alertEntry = buffer.outboxEntry(conversationKey, `preq:${prev.seq}`);
          if (alertEntry?.state === "pending" && buffer.outboxDrop(alertEntry.id)) {
            log.emit("bridge.pending_request_alert_withdrawn", { bot: name, kind: prev.kind, requestId: prev.requestId, runId: prev.runId });
          } else {
            const rs = runStatusOf(prev.runId);
            buffer.enqueue(conversationKey, {
              key: `pclear:${prev.seq}`, nonce: `pc${prev.seq}`,
              content: pendingRequestClearText(prev.kind, rs, name),
              replyTo: refTo(alertEntry),
            });
            queued = true;
            log.emit("bridge.pending_request_cleared", { bot: name, kind: prev.kind, requestId: prev.requestId, runId: prev.runId, runStatus: rs });
          }
        }
        active = null;
        changed = true;
      }

      if (found) {
        if (!active) {
          const since = found.createdAtMs !== null && found.createdAtMs <= now() ? found.createdAtMs : now();
          st.seq += 1;
          active = {
            seq: st.seq, requestId: found.requestId, runId: found.runId, kind: found.kind, since,
            alerted: false, hasBatch: batch !== null, batchId: batch?.id ?? null, batchEpisode: batch?.episode ?? null,
          };
          changed = true;
        } else if (batch && (active.batchId !== batch.id || active.batchEpisode !== batch.episode || !active.hasBatch)) {
          active = { ...active, hasBatch: true, batchId: batch.id, batchEpisode: batch.episode };
          changed = true;
        }
        const ageMs = Math.max(0, now() - active.since);
        if (!active.alerted && ageMs >= pendingRequestAlertMs) {
          active = { ...active, alerted: true };
          verifiedPendingReqSeq = active.seq;
          buffer.enqueue(conversationKey, {
            key: `preq:${active.seq}`, nonce: `pa${active.seq}`,
            content: pendingRequestAlertText(found, ageMs, name, { t3AppLabel, hasBatch: active.hasBatch }),
          });
          queued = true;
          changed = true;
          log.emit("bridge.pending_request_alert", { bot: name, kind: found.kind, requestId: found.requestId, runId: found.runId, ageMs });
        }
      }

      if (changed) savePendingReqState({ seq: st.seq, active, batchPause });
    });

    return { active: active !== null, queued };
  }
  type ProviderRetryActive = {
    seq: number; runId: string; episodeKey: string; itemId?: string | null;
    reason?: string | null; attempt?: number | null; latestAttempt?: number | null; maxAttempts?: number | null; retryCount?: number;
  };
  type ProviderRetryAlertState = { seq: number; active: ProviderRetryActive | null };
  const providerRetryState = (): ProviderRetryAlertState =>
    JSON.parse(buffer.kvGet(K("providerRetryAlert")) ?? '{"seq":0,"active":null}') as ProviderRetryAlertState;
  const saveProviderRetryState = (v: ProviderRetryAlertState) => buffer.kvSet(K("providerRetryAlert"), JSON.stringify(v));

  type SilentTurnActive = { seq: number; runId: string; lastActivityMs: number };
  type SilentTurnAlertState = { seq: number; active: SilentTurnActive | null };
  const silentTurnState = (): SilentTurnAlertState =>
    JSON.parse(buffer.kvGet(K("silentTurnAlert")) ?? '{"seq":0,"active":null}') as SilentTurnAlertState;
  const saveSilentTurnState = (v: SilentTurnAlertState) => buffer.kvSet(K("silentTurnAlert"), JSON.stringify(v));

  type LongToolActive = {
    seq: number; runId: string; batchId: number | null; batchEpisode: number | null;
    itemKey: string; type: string; startedAtMs: number;
    stage: "info" | "stuck"; infoSeq: number | null; stuckSeq: number | null;
  };
  type LongToolAlertState = { seq: number; active: LongToolActive | null };
  const longToolState = (): LongToolAlertState =>
    JSON.parse(buffer.kvGet(K("longToolAlert")) ?? '{"seq":0,"active":null}') as LongToolAlertState;
  const saveLongToolState = (v: LongToolAlertState) => buffer.kvSet(K("longToolAlert"), JSON.stringify(v));

  const escalatedBatchForRun = (escalatedBatch: BatchRow | null | undefined, runId: string, read: ThreadRead): BatchRow | null => {
    if (!escalatedBatch || escalatedBatch.status !== "escalated") return null;
    if (escalatedBatch.alerted_episode === escalatedBatch.episode) return null;
    const bRun = batchRunId(escalatedBatch, read);
    return bRun === runId ? escalatedBatch : null;
  };

  // Surface t3 "Provider retry" / "Provider recovered" items in the channel once per episode (#115, #117).
  // Failure endings use ❌ with mapped reason + attempt count, and combine with the escalated batch alert into one
  // message carrying the run's tool-call count so a person sees immediately whether anything ran.
  function reconcileProviderRetry({ projection, read, targetRunId, batch, escalatedBatch = null }: {
    projection: Projection | null; read: ThreadRead; targetRunId: string | null; batch: BatchRow | null; escalatedBatch?: BatchRow | null;
  }): { active: boolean; queued: boolean; clearedRunId: string | null } {
    const st = providerRetryState();
    const runStatusOf = (runId: string): string | null =>
      projection?.runs?.find((r) => r.id === runId)?.status
      ?? (read.recentRuns ?? []).find((r) => r.runId === runId)?.status
      ?? null;
    let queued = false;
    let clearedRunId: string | null = null;
    const emitRetryEnd = (
      prev: ProviderRetryActive,
      outcome: "recovered" | "ended",
      rs: string | null,
      reason: string | null,
      attempts: number | null,
    ) => {
      const alertEntry = buffer.outboxEntry(conversationKey, `pretry:${prev.seq}`);
      const withdrawn = alertEntry?.state === "pending" && buffer.outboxDrop(alertEntry.id);
      if (withdrawn) log.emit("bridge.provider_retry_withdrawn", { bot: name, runId: prev.runId });
      const replyTo = withdrawn ? null : refTo(alertEntry);
      const esc = outcome === "ended" && rs && TERMINAL.has(rs) && rs !== "completed"
        ? escalatedBatchForRun(escalatedBatch, prev.runId, read)
        : null;
      if (esc) {
        const toolCalls = countRunToolCalls(projection, read, prev.runId);
        const content = providerRetryClearText("ended", rs, name, { reason, attempts, escalated: true, toolCalls });
        buffer.recordAlert(esc.id, esc.episode, "escalated");
        buffer.enqueue(conversationKey, {
          key: `alert:${esc.id}:${esc.episode}`,
          nonce: `a${esc.id}e${esc.episode}`,
          content,
          replyTo,
        });
        queued = true;
        clearedRunId = prev.runId;
        log.emit("bridge.provider_retry_cleared", { bot: name, runId: prev.runId, outcome: "ended", runStatus: rs, escalated: true, toolCalls });
        log.emit("bridge.stuck_alert", { bot: name, batchId: esc.id, episode: esc.episode, status: "escalated", ageMs: 0 });
        return;
      }
      if (!withdrawn) {
        buffer.enqueue(conversationKey, {
          key: `pretryclear:${prev.seq}`, nonce: `prc${prev.seq}`,
          content: providerRetryClearText(outcome, rs, name, { reason, attempts }),
          replyTo,
        });
        queued = true;
        clearedRunId = prev.runId;
        log.emit("bridge.provider_retry_cleared", { bot: name, runId: prev.runId, outcome, runStatus: rs });
      }
    };

    if (!projection || !Array.isArray(projection.runs)) {
      const act = st.active;
      const rs = act ? runStatusOf(act.runId) : null;
      if (act && rs && TERMINAL.has(rs)) {
        buffer.atomically(() => {
          const attempts = act.latestAttempt ?? act.retryCount ?? act.attempt ?? null;
          emitRetryEnd(act, "ended", rs, act.reason ?? null, attempts);
          saveProviderRetryState({ seq: st.seq, active: null });
        });
        return { active: false, queued, clearedRunId };
      }
      return { active: st.active !== null, queued: false, clearedRunId: null };
    }

    let active = st.active;
    let seq = st.seq;
    let changed = false;
    const liveRun = targetRunId && batch && batch.status === "sent"
      ? projection.runs.find((r) => r?.id === targetRunId && !TERMINAL.has(r.status) && r.status !== "queued") ?? null
      : null;
    const found = liveRun ? findProviderRetryState(projection, liveRun.id) : null;

    buffer.atomically(() => {
      if (active) {
        const prev = active;
        const prevState = findProviderRetryState(projection, prev.runId, prev.itemId ?? null);
        const rs = runStatusOf(prev.runId);
        // Keep the episode open while the run is still live and either still retrying on the same episode or its
        // retry item just flipped to terminal "failed" moments before the run itself flips to terminal.
        const stillSameEpisode = Boolean(
          liveRun && liveRun.id === prev.runId
          && prevState && (prevState.status === "retrying" || prevState.status === "failed")
          && prevState.episodeKey === prev.episodeKey
          && (!rs || !TERMINAL.has(rs)),
        );
        if (stillSameEpisode && prevState) {
          const nextReason = prevState.reason ?? prev.reason ?? null;
          const nextLatest = prevState.latestAttempt ?? prev.latestAttempt ?? null;
          const nextMax = prevState.maxAttempts ?? prev.maxAttempts ?? null;
          const nextCount = Math.max(prevState.retryCount, prev.retryCount ?? 1);
          if (nextReason !== (prev.reason ?? null) || nextLatest !== (prev.latestAttempt ?? null) || nextMax !== (prev.maxAttempts ?? null) || nextCount !== (prev.retryCount ?? 1)) {
            active = { ...prev, reason: nextReason, latestAttempt: nextLatest, maxAttempts: nextMax, retryCount: nextCount };
            changed = true;
          }
        } else if (!stillSameEpisode) {
          const outcome: "recovered" | "ended" = rs && TERMINAL.has(rs) && rs !== "completed"
            ? "ended"
            : prevState?.status === "recovered" || (prevState?.status === "retrying" && prevState.episodeKey !== prev.episodeKey)
              ? "recovered" : "ended";
          const sameEpisodeTerminal = prevState && prevState.episodeKey === prev.episodeKey;
          const reason = (sameEpisodeTerminal ? prevState.reason : null) ?? prev.reason ?? prevState?.reason ?? null;
          const attempts = (sameEpisodeTerminal ? prevState.latestAttempt : null) ?? prev.latestAttempt ?? (sameEpisodeTerminal ? prevState.retryCount : null) ?? prev.retryCount ?? prev.attempt ?? null;
          emitRetryEnd(prev, outcome, rs, reason, attempts);
          active = null;
          changed = true;
        }
      }
      if (!active && liveRun && found?.status === "retrying") {
        seq += 1;
        active = {
          seq, runId: liveRun.id, episodeKey: found.episodeKey, itemId: found.itemId,
          reason: found.reason, attempt: found.attempt, latestAttempt: found.latestAttempt, maxAttempts: found.maxAttempts, retryCount: found.retryCount,
        };
        verifiedProviderRetrySeq = seq;
        buffer.enqueue(conversationKey, {
          key: `pretry:${seq}`, nonce: `pr${seq}`,
          content: providerRetryAlertText(found, name),
        });
        queued = true;
        changed = true;
        log.emit("bridge.provider_retry_alert", { bot: name, runId: liveRun.id, reason: found.reason, attempt: found.attempt, maxAttempts: found.maxAttempts });
      }
      if (changed) saveProviderRetryState({ seq, active });
    });
    return { active: active !== null, queued, clearedRunId };
  }

  // Alert once when a live sent turn is silent for >= silentTurnAlertMs with no open item and no blocking request (#115, #117).
  function reconcileSilentTurn({ projection, read, targetRunId, batch, escalatedBatch = null, retryActive = false, suppressedRunId = null }: {
    projection: Projection | null; read: ThreadRead; targetRunId: string | null; batch: BatchRow | null;
    escalatedBatch?: BatchRow | null; retryActive?: boolean; suppressedRunId?: string | null;
  }): { active: boolean; queued: boolean } {
    const st = silentTurnState();
    const runStatusOf = (runId: string): string | null =>
      projection?.runs?.find((r) => r.id === runId)?.status
      ?? (read.recentRuns ?? []).find((r) => r.runId === runId)?.status
      ?? null;
    let queued = false;
    const emitSilentEnd = (prev: SilentTurnActive, rs: string | null) => {
      const alertEntry = buffer.outboxEntry(conversationKey, `silentturn:${prev.seq}`);
      const withdrawn = alertEntry?.state === "pending" && buffer.outboxDrop(alertEntry.id);
      if (withdrawn) log.emit("bridge.silent_turn_withdrawn", { bot: name, runId: prev.runId });
      if (suppressedRunId && suppressedRunId === prev.runId) {
        log.emit("bridge.silent_turn_cleared", { bot: name, runId: prev.runId, runStatus: rs, supersededByRetry: true });
        return;
      }
      const replyTo = withdrawn ? null : refTo(alertEntry);
      const esc = rs && TERMINAL.has(rs) && rs !== "completed"
        ? escalatedBatchForRun(escalatedBatch, prev.runId, read)
        : null;
      if (esc) {
        const toolCalls = countRunToolCalls(projection, read, prev.runId);
        const content = silentTurnClearText(rs, name, { escalated: true, toolCalls });
        buffer.recordAlert(esc.id, esc.episode, "escalated");
        buffer.enqueue(conversationKey, {
          key: `alert:${esc.id}:${esc.episode}`,
          nonce: `a${esc.id}e${esc.episode}`,
          content,
          replyTo,
        });
        queued = true;
        log.emit("bridge.silent_turn_cleared", { bot: name, runId: prev.runId, runStatus: rs, escalated: true, toolCalls });
        log.emit("bridge.stuck_alert", { bot: name, batchId: esc.id, episode: esc.episode, status: "escalated", ageMs: 0 });
        return;
      }
      if (!withdrawn) {
        buffer.enqueue(conversationKey, {
          key: `silentclear:${prev.seq}`, nonce: `stc${prev.seq}`,
          content: silentTurnClearText(rs, name),
          replyTo,
        });
        queued = true;
        log.emit("bridge.silent_turn_cleared", { bot: name, runId: prev.runId, runStatus: rs });
      }
    };

    if (!projection || !Array.isArray(projection.runs)) {
      const act = st.active;
      const rs = act ? runStatusOf(act.runId) : null;
      if (act && rs && TERMINAL.has(rs)) {
        buffer.atomically(() => {
          emitSilentEnd(act, rs);
          saveSilentTurnState({ seq: st.seq, active: null });
        });
        return { active: false, queued };
      }
      return { active: st.active !== null, queued: false };
    }

    let active = st.active;
    let seq = st.seq;
    let changed = false;
    const found = batch && batch.status === "sent" && targetRunId
      ? findSilentTurn(projection, targetRunId, now(), { limitMs: silentTurnAlertMs, fallbackStartMs: batch.status_since })
      : null;

    // Look up Codex's local log strictly once, only when a new silence alert is actually about to fire.
    let newAlertText: string | null = null;
    let newReason: string | null = null;
    let newRetryAtMs: number | null = null;
    const willFire = Boolean(found && !retryActive && (!active || active.runId !== found.runId || active.lastActivityMs !== found.lastActivityMs));
    if (willFire && found) {
      const codex = isCodexProvider(projection, found.runId, modelSelection);
      const nativeThreadId = codex ? extractNativeThreadId(projection, found.runId) : null;
      let info: CodexRetryInfo | null = null;
      if (codex && codexLogPath && nativeThreadId) {
        try {
          info = lookupCodexRetry({
            logPath: codexLogPath,
            nativeThreadId,
            windowStartMs: found.lastActivityMs,
            windowEndMs: now(),
          });
        } catch {
          info = null;
        }
      }
      newReason = info?.reason ?? null;
      newRetryAtMs = info?.retryAtMs ?? null;
      newAlertText = silentTurnAlertText(found, name, { reason: newReason, retryAtMs: newRetryAtMs, codexChecked: codex });
    }

    buffer.atomically(() => {
      if (active) {
        const prev = active;
        const stillSameSilence = Boolean(found && found.runId === prev.runId && found.lastActivityMs === prev.lastActivityMs);
        if (!stillSameSilence) {
          emitSilentEnd(prev, runStatusOf(prev.runId));
          active = null;
          changed = true;
        }
      }
      if (!active && !retryActive && found && newAlertText) {
        seq += 1;
        active = { seq, runId: found.runId, lastActivityMs: found.lastActivityMs };
        verifiedSilentTurnSeq = seq;
        buffer.enqueue(conversationKey, {
          key: `silentturn:${seq}`, nonce: `st${seq}`,
          content: newAlertText,
        });
        queued = true;
        changed = true;
        log.emit("bridge.silent_turn_alert", { bot: name, runId: found.runId, silentMs: found.silentMs, reason: newReason, retryAtMs: newRetryAtMs });
      }
      if (changed) saveSilentTurnState({ seq, active });
    });
    return { active: active !== null, queued };
  }

  // Track long-running open tool/process items on live sent turns (#119):
  //   - at longToolInfoMs (default 30 min): post one informational ⏳ notice (no "Stuck, needs help"),
  //   - at longToolStuckMs (default 2 h, configurable): escalate to a real ⚠️ Stuck, needs help alert,
  //   - when the open tool or turn ends: withdraw any unsent queued notice, or post one ✅ reply clear.
  // Also reports whether the live run has an open tool or recent real progress so the generic 30-min `sent`
  // alert stays quiet on healthy long-running work while still firing unchanged when there is no live run.
  function reconcileLongTool({ projection, read, targetRunId, batch }: {
    projection: Projection | null; read: ThreadRead; targetRunId: string | null; batch: BatchRow | null;
  }): { active: boolean; queued: boolean; suppressSent: boolean } {
    const st = longToolState();
    const runStatusOf = (runId: string): string | null =>
      projection?.runs?.find((r) => r.id === runId)?.status
      ?? (read.recentRuns ?? []).find((r) => r.runId === runId)?.status
      ?? null;
    let queued = false;
    const emitLongToolEnd = (prev: LongToolActive, rs: string | null) => {
      const stuckEntry = prev.stuckSeq !== null ? buffer.outboxEntry(conversationKey, `longtoolstuck:${prev.stuckSeq}`) : undefined;
      const infoEntry = prev.infoSeq !== null ? buffer.outboxEntry(conversationKey, `longtool:${prev.infoSeq}`) : undefined;
      const stuckDropped = stuckEntry?.state === "pending" && buffer.outboxDrop(stuckEntry.id);
      const infoDropped = infoEntry?.state === "pending" && buffer.outboxDrop(infoEntry.id);
      if (stuckDropped || infoDropped) log.emit("bridge.long_tool_withdrawn", { bot: name, runId: prev.runId, type: prev.type });
      const stuckVisible = Boolean(stuckEntry && !stuckDropped && stuckEntry.state !== "dropped");
      const infoVisible = Boolean(infoEntry && !infoDropped && infoEntry.state !== "dropped");
      if (!stuckVisible && !infoVisible) return;
      const postedEntry = stuckVisible ? stuckEntry : infoEntry;
      const postedStage: "info" | "stuck" = stuckVisible ? "stuck" : "info";
      buffer.enqueue(conversationKey, {
        key: `longtoolclear:${prev.seq}`, nonce: `ltc${prev.seq}`,
        content: longToolClearText(postedStage, prev.type, rs, name),
        replyTo: refTo(postedEntry),
      });
      queued = true;
      log.emit("bridge.long_tool_cleared", { bot: name, runId: prev.runId, stage: postedStage, type: prev.type, runStatus: rs });
    };

    if (!projection || !Array.isArray(projection.runs)) {
      const act = st.active;
      const rs = act ? runStatusOf(act.runId) : null;
      if (act && rs && TERMINAL.has(rs)) {
        buffer.atomically(() => {
          emitLongToolEnd(act, rs);
          saveLongToolState({ seq: st.seq, active: null });
        });
        return { active: false, queued, suppressSent: false };
      }
      return {
        active: st.active !== null,
        queued: false,
        suppressSent: Boolean(st.active && batch && st.active.batchId === batch.id),
      };
    }

    const sentLimit = stuckLimits.sent ?? DEFAULT_LIMITS_MS.sent ?? 30 * 60_000;
    const found = batch && batch.status === "sent" && targetRunId
      ? findOpenToolItem(projection, targetRunId, now(), { fallbackStartMs: batch.status_since })
      : null;
    const recentProgress = Boolean(
      batch && batch.status === "sent" && targetRunId
      && (found !== null || hasRecentLiveProgress(projection, targetRunId, now(), sentLimit)),
    );

    let active = st.active;
    let seq = st.seq;
    let changed = false;
    buffer.atomically(() => {
      if (active) {
        const prev = active;
        const sameItem = Boolean(found && found.runId === prev.runId && found.itemKey === prev.itemKey);
        if (!sameItem) {
          emitLongToolEnd(prev, runStatusOf(prev.runId));
          active = null;
          changed = true;
        } else if (prev.stage === "info" && found && found.ageMs >= longToolStuckMs) {
          const infoEntry = prev.infoSeq !== null ? buffer.outboxEntry(conversationKey, `longtool:${prev.infoSeq}`) : undefined;
          const infoDropped = infoEntry?.state === "pending" && buffer.outboxDrop(infoEntry.id);
          if (infoDropped) log.emit("bridge.long_tool_withdrawn", { bot: name, runId: prev.runId, type: prev.type });
          const replyTo = infoDropped ? null : refTo(infoEntry);
          seq += 1;
          active = {
            ...prev,
            stage: "stuck",
            infoSeq: infoDropped ? null : prev.infoSeq,
            stuckSeq: seq,
            batchId: batch ? batch.id : prev.batchId,
            batchEpisode: batch ? batch.episode : prev.batchEpisode,
          };
          verifiedLongToolSeq = seq;
          buffer.enqueue(conversationKey, {
            key: `longtoolstuck:${seq}`, nonce: `lts${seq}`,
            content: longToolStuckText(found, name),
            replyTo,
          });
          queued = true;
          changed = true;
          log.emit("bridge.long_tool_stuck", { bot: name, runId: found.runId, type: found.type, ageMs: found.ageMs });
        }
      }
      if (!active && found && batch) {
        if (found.ageMs >= longToolStuckMs) {
          seq += 1;
          active = {
            seq, runId: found.runId, batchId: batch.id, batchEpisode: batch.episode,
            itemKey: found.itemKey, type: found.type, startedAtMs: found.startedAtMs,
            stage: "stuck", infoSeq: null, stuckSeq: seq,
          };
          verifiedLongToolSeq = seq;
          buffer.enqueue(conversationKey, {
            key: `longtoolstuck:${seq}`, nonce: `lts${seq}`,
            content: longToolStuckText(found, name),
          });
          queued = true;
          changed = true;
          log.emit("bridge.long_tool_stuck", { bot: name, runId: found.runId, type: found.type, ageMs: found.ageMs });
        } else if (found.ageMs >= longToolInfoMs) {
          seq += 1;
          active = {
            seq, runId: found.runId, batchId: batch.id, batchEpisode: batch.episode,
            itemKey: found.itemKey, type: found.type, startedAtMs: found.startedAtMs,
            stage: "info", infoSeq: seq, stuckSeq: null,
          };
          verifiedLongToolSeq = seq;
          buffer.enqueue(conversationKey, {
            key: `longtool:${seq}`, nonce: `lt${seq}`,
            content: longToolInfoText(found, name),
          });
          queued = true;
          changed = true;
          log.emit("bridge.long_tool_info", { bot: name, runId: found.runId, type: found.type, ageMs: found.ageMs });
        }
      }
      if (changed) saveLongToolState({ seq, active });
    });
    return { active: active !== null, queued, suppressSent: recentProgress || active !== null };
  }

  const refTo = (e: OutboxRow | undefined): string | null => (e && e.state !== "dropped" ? (e.channel_message_id ?? `outbox:${e.id}`) : null);
  function stuckAlertOptions({ extraSuppressSentBatchIds }: { extraSuppressSentBatchIds?: ReadonlySet<number> } = {}) {
    const pr = pendingReqState();
    const lt = longToolState();
    const suppressSentForBatchIds = new Set<number>();
    if (pr.active?.alerted && pr.active.batchId !== null) suppressSentForBatchIds.add(pr.active.batchId);
    if (lt.active && lt.active.batchId !== null) suppressSentForBatchIds.add(lt.active.batchId);
    if (extraSuppressSentBatchIds) for (const id of extraSuppressSentBatchIds) suppressSentForBatchIds.add(id);
    const pausedMsForBatch = (b: { id: number; episode: number; status_since: number }): number => {
      let ms = pr.batchPause && pr.batchPause.batchId === b.id && pr.batchPause.episode === b.episode ? pr.batchPause.ms : 0;
      if (pr.active && pr.active.batchId === b.id && pr.active.batchEpisode === b.episode) ms += Math.max(0, now() - Math.max(pr.active.since, b.status_since));
      return ms;
    };
    return { suppressSentForBatchIds, pausedMsForBatch };
  }
  function sentAlertsPass({ extraSuppressSentBatchIds }: { extraSuppressSentBatchIds?: ReadonlySet<number> } = {}): boolean {
    const stuckOpts = stuckAlertOptions({ extraSuppressSentBatchIds });
    let queued = false;
    const sentBatches = buffer.openBatches(conversationKey).filter((b) => b.status === "sent");
    for (const a of stuckAlerts(sentBatches, now(), stuckLimits, name, stuckOpts)) {
      buffer.recordAlert(a.batchId, a.episode, a.status);
      buffer.enqueue(conversationKey, { key: `alert:${a.batchId}:${a.episode}`, content: a.text, nonce: `a${a.batchId}e${a.episode}` });
      log.emit("bridge.stuck_alert", { bot: name, batchId: a.batchId, episode: a.episode, status: a.status, ageMs: a.ageMs });
      queued = true;
    }
    return queued;
  }
  function alertsPass({ deferSent = false, extraSuppressSentBatchIds }: { deferSent?: boolean; extraSuppressSentBatchIds?: ReadonlySet<number> } = {}): void {
    resetAlertPass();
    const stuckOpts = stuckAlertOptions({ extraSuppressSentBatchIds });
    for (const r of buffer.unclearedAlerts(conversationKey)) {
      const current = r.batch_episode === r.episode;
      const queued = buffer.outboxEntry(conversationKey, `alert:${r.batch_id}:${r.episode}`);
      if (current) {
        if (r.channel_message_id === null && !queued) { // recorded, not queued yet (crash between the two)
          const a = stuckAlerts([{ ...(buffer.batch(r.batch_id) as BatchRow), alerted_episode: null }], now(), stuckLimits, name, stuckOpts)[0];
          buffer.enqueue(conversationKey, { key: `alert:${r.batch_id}:${r.episode}`, content: a?.text ?? `⚠️ Stuck, needs help: ${name}'s input is not delivered.`, nonce: `a${r.batch_id}e${r.episode}` });
        }
        continue; // still the alerted episode
      }
      // never attempted (still queued behind an unsettled head): withdrawn, and no follow-up for an alert nobody saw
      if (r.channel_message_id === null && (queued?.state === "pending" ? buffer.outboxDrop(queued.id) : queued?.state === "dropped")) {
        buffer.markAlertWithdrawn(r.batch_id, r.episode);
        log.emit("bridge.stuck_alert_withdrawn", { bot: name, batchId: r.batch_id, episode: r.episode });
        continue;
      }
      const alert = buffer.outboxEntry(conversationKey, `alert:${r.batch_id}:${r.episode}`);
      buffer.enqueue(conversationKey, { key: `clear:${r.batch_id}:${r.episode}`, content: clearText(r.batch_settled_at !== null ? "settled" : r.batch_status, name),
        nonce: `c${r.batch_id}e${r.episode}`, replyTo: r.channel_message_id ?? refTo(alert) });
    }
    const activeRetryRunId = providerRetryState().active?.runId ?? null;
    const activeSilentRunId = silentTurnState().active?.runId ?? null;
    const hasBoundThread = Boolean(buffer.kvGet(K("threadId")));
    const alertBatches = deferSent
      ? buffer.openBatches(conversationKey).filter((b) => b.status !== "sent")
      : buffer.openBatches(conversationKey);
    for (const a of stuckAlerts(alertBatches, now(), stuckLimits, name, stuckOpts)) {
      if (a.status === "escalated" && hasBoundThread && (activeRetryRunId || activeSilentRunId)) {
        const b = buffer.batch(a.batchId);
        if (b?.t3_run_id && (b.t3_run_id === activeRetryRunId || b.t3_run_id === activeSilentRunId)) continue;
      }
      buffer.recordAlert(a.batchId, a.episode, a.status);
      buffer.enqueue(conversationKey, { key: `alert:${a.batchId}:${a.episode}`, content: a.text, nonce: `a${a.batchId}e${a.episode}` });
      log.emit("bridge.stuck_alert", { bot: name, batchId: a.batchId, episode: a.episode, status: a.status, ageMs: a.ageMs });
    }
    // Watchdog notices: written by the watchdog process into this DB, posted here once (nonce per notice).
    for (const n of buffer.pendingNotices(conversationKey)) buffer.enqueue(conversationKey, { key: `notice:${n.id}`, content: n.text, nonce: `n${n.id}` });
    // Thread alert: kv `threadAlert` = { seq, msg, clear? }: msg null = no alert, "" = alert queued, id = posted;
    // clear { seq, ref } = the follow-up for episode `seq` (stored together with seq+1 when the escalation ends).
    const escalated = buffer.kvGet(K("threadEscalated"));
    const st = threadAlertState();
    const talert = (seq: number) => buffer.outboxEntry(conversationKey, `talert:${seq}`);
    if (st.clear) buffer.enqueue(conversationKey, { key: `tclear:${st.clear.seq}`, content: `✅ The stuck alert above is over: ${name}'s t3 thread was checked.`,
      nonce: `u${st.clear.seq}`, replyTo: st.clear.ref ?? refTo(talert(st.clear.seq)) });
    if (escalated && (st.msg === null || st.msg === "")) {
      if (st.msg === null) saveThreadAlert({ ...st, msg: "" });
      buffer.enqueue(conversationKey, { key: `talert:${st.seq}`, content: `⚠️ Stuck, needs help: ${name} could not identify its t3 thread safely and takes no input until a person checks it.`, nonce: `t${st.seq}` });
    } else if (!escalated && st.msg !== null) {
      const t = talert(st.seq);
      if (st.msg === "" && t?.state === "pending" && buffer.outboxDrop(t.id)) { // never went out: no follow-up
        saveThreadAlert({ seq: st.seq + 1, msg: null });
        log.emit("bridge.stuck_alert_withdrawn", { bot: name, thread: true });
        return;
      }
      const ref = st.msg || refTo(talert(st.seq));
      saveThreadAlert({ seq: st.seq + 1, msg: null, clear: { seq: st.seq, ref } });
      buffer.enqueue(conversationKey, { key: `tclear:${st.seq}`, content: `✅ The stuck alert above is over: ${name}'s t3 thread was checked.`, nonce: `u${st.seq}`, replyTo: ref });
    }
  }

  // Replies of delivered batches and relayed completions, queued in t3 run order; stops at the first one
  // that cannot be queued yet, so nothing overtakes it in the outbox.
  function queuePending(threadId: string, read: ThreadRead): void {
    const ordinals = new Map((read.recentRuns ?? []).map((r) => [r.runId, r.ordinal]));
    const items: { ordinal: number; queue: () => boolean }[] = buffer.unpostedDelivered(conversationKey).map((b) => ({
      ordinal: ordinals.get(batchRunId(b, read) ?? "") ?? -Infinity, queue: () => queueReply(b, read) }));
    for (const r of relayCandidates(threadId, read)) items.push({ ordinal: r.ordinal, queue: () => queueRelay(threadId, r, read) });
    items.sort((a, b) => a.ordinal - b.ordinal); // stable: unknown-run batch replies first, in batch order
    for (const o of items) if (!o.queue()) return;
  }

  // ---- completion relay ----
  // A run counts as started by a batch if it is a batch's acknowledged run or its input is a user message with this
  // bot's bridge clientRequestId (`thread-send:bridge-<key>-...`). Every other COMPLETED run in the bot's thread with
  // an input item (Monitor/background wakes arrive as `notification`, scheduled tasks as `user_message` with their own
  // id) gets its final assistant text posted to the channel, once. Runs that were already finished when the relay
  // first saw the thread are history and are not posted (baseline per thread, stored).
  const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted", "rolled_back"]);
  const relayNoted = new Set<string>();
  const relaySkipped = new Set<string>();
  const rememberRelaySkipped = (runId: string) => {
    if (relaySkipped.size >= 500) relaySkipped.delete(relaySkipped.values().next().value!);
    relaySkipped.add(runId);
  };
  const batchRunId = (b: BatchRow, read: ThreadRead): string | undefined => b.t3_run_id ?? (read.items ?? []).find((i) => i.type === "user_message" &&
    (b.t3_message_id ? i.messageId === b.t3_message_id : messageIdMatchesRequest(i.messageId, b.client_request_id)))?.runId;
  function ensureRelayBaseline(threadId: string, runs: ReadRun[]): number {
    const fromKey = K(`relayFrom:${threadId}`);
    let from = buffer.kvGet(fromKey);
    if (from === null) {
      const firstOpen = runs.find((r) => !TERMINAL.has(r.status));
      from = String(firstOpen ? firstOpen.ordinal - 1 : runs.at(-1)?.ordinal ?? 0);
      buffer.kvSet(fromKey, from);
      log.emit("bridge.relay_baseline", { bot: name, after: Number(from) });
    }
    return Number(from);
  }
  // Cheap pre-check from head-only recentRuns (#113): true only if a completed non-batch run could need relaying.
  function mayHaveRelayCandidate(threadId: string, read: ThreadRead): boolean {
    const runs = [...(read.recentRuns ?? [])].sort((a, b) => a.ordinal - b.ordinal);
    const from = ensureRelayBaseline(threadId, runs);
    const batchRuns = new Set(buffer.batchRunIds(conversationKey));
    for (const r of runs) {
      if (r.ordinal <= from) continue;
      if (!TERMINAL.has(r.status)) break;
      if (r.status !== "completed" || batchRuns.has(r.runId) || relaySkipped.has(r.runId)) continue;
      if (buffer.relayOf(conversationKey, r.runId)?.posted_at != null) continue;
      return true;
    }
    return false;
  }
  function relayCandidates(threadId: string, read: ThreadRead): { runId: string; ordinal: number; origin: string }[] {
    const runs = [...(read.recentRuns ?? [])].sort((a, b) => a.ordinal - b.ordinal);
    const from = ensureRelayBaseline(threadId, runs);
    const ordinals = new Map(runs.map((r) => [r.runId, r.ordinal]));
    // a batch still on its way (sent, held, escalated, ...) whose run is unknown or earlier holds every later relay
    let holdAt = Infinity;
    for (const b of buffer.openBatches(conversationKey)) {
      if (!["sent", "send-failed", "held", "escalated"].includes(b.status)) continue;
      const runId = batchRunId(b, read);
      holdAt = Math.min(holdAt, runId !== undefined && ordinals.has(runId) ? ordinals.get(runId)! : -Infinity);
    }
    const batchRuns = new Set(buffer.batchRunIds(conversationKey));
    const ourSend = `:thread-send:bridge-${conversationKey}-`;
    const out: { runId: string; ordinal: number; origin: string }[] = [];
    for (const r of runs) {
      if (r.ordinal <= from || r.ordinal >= holdAt) continue;
      if (!TERMINAL.has(r.status)) break; // later runs wait for this one
      if (buffer.relayOf(conversationKey, r.runId)?.posted_at != null) continue;
      if (r.status !== "completed" || batchRuns.has(r.runId)) continue;
      const input = (read.items ?? []).find((i) => i.runId === r.runId && (i.type === "user_message" || i.type === "notification"));
      if (input?.type === "user_message" && typeof input.messageId === "string" && input.messageId.includes(ourSend)) { rememberRelaySkipped(r.runId); continue; }
      if (!input) {
        if (!relayNoted.has(r.runId)) { relayNoted.add(r.runId); log.emit("bridge.relay_no_input", { bot: name, ordinal: r.ordinal }); }
        continue;
      }
      out.push({ runId: r.runId, ordinal: r.ordinal, origin: input.type });
    }
    return out;
  }

  function queueRelay(threadId: string, c: { runId: string; ordinal: number; origin: string }, read: ThreadRead): boolean {
    const last = (read.items ?? []).filter((i) => i.runId === c.runId && i.type === "assistant_message").at(-1);
    if (last && (last.textTruncated !== false || (last.nextTextOffset ?? null) !== null)) { log.emit("bridge.relay_incomplete", { bot: name, ordinal: c.ordinal }); return false; }
    const row = buffer.relayOf(conversationKey, c.runId) ?? buffer.addRelay({ conversationKey, threadId, runId: c.runId, ordinal: c.ordinal, origin: c.origin });
    const final = withoutLocalImages(last?.text);
    const text = withoutNoReply(final).trim();
    if (!text && !buffer.outboxEntry(conversationKey, `relay:${row.id}:0`)) {
      buffer.markRelayEmpty(row.id);
      log.emit("bridge.relay_empty", { bot: name, relayId: row.id, ordinal: c.ordinal, ...(isNoReply(final) ? { noReply: true } : {}) });
      return true;
    }
    const existing0 = buffer.outboxEntry(conversationKey, `relay:${row.id}:0`);
    const posted = buffer.relayPostedParts(row.id);
    const legacySplit = (existing0 !== undefined || posted.length > 0)
      && (existing0 ? (JSON.parse(existing0.meta) as { split?: number }).split !== 2 : true);
    const parts = legacySplit ? splitFixed(text) : splitReply(text);
    const done = new Set(posted);
    buffer.atomically(() => {
      for (let i = 0; i < parts.length; i++) {
        if (done.has(i) || buffer.outboxEntry(conversationKey, `relay:${row.id}:${i}`)) continue;
        buffer.enqueue(conversationKey, { key: `relay:${row.id}:${i}`, content: parts[i], nonce: `r${row.id}p${i}`,
          users: mentionsIn(parts[i]), meta: { parts: parts.length, ...(legacySplit ? {} : { split: 2 }) } });
      }
    });
    return true;
  }

  // Unread header: what was said in the channel since this bot's last batch, or since the log starts for the
  // first one (allowlisted people and crew bots only, not this bot, not the messages in the batch), at most `headerMaxMessages` lines, each line cut with a visible marker (HEADER_LINE_MAX, or HEADER_ADDRESSED_LINE_MAX for messages that mention this bot), at most
  // `headerMaxChars` in total (the oldest line that does not mention this bot dropped first, then the oldest). Runs inside createBatch's transaction; advances the marker.
  // mentions of this bot and of the crew bots as @Name (other mentions stay as they are)
  const named = (text: string) => text.replace(/<@!?(\d+)>/g, (all, id: string) => (id === state.botUserId ? `@${name}` : bots.has(id) ? `@${bots.get(id)}` : all));
  const crewFingerprint = JSON.stringify(
    [...bots.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
  );
  function unreadHeader(threadId: string, rows: InboundRow[], until?: BatchLimit): string {
    const since = buffer.kvGet(K("headerSince"));
    headerFrom = since;
    // Bounded read: at most `headerMaxMessages` lines can be shown, and lines are dropped oldest unaddressed first, then
    // oldest addressed (below), so only the newest `headerMaxMessages` of each kind can ever be shown; the rest is counted.
    const win = buffer.channelWindow(since, { selfId: state.botUserId, excludeIds: rows.map((r) => r.source_message_id), addressedId: state.botUserId, limit: headerMaxMessages, channelId, until, authors: [...allowed].filter((a): a is string => typeof a === "string").concat([...bots.keys()]) });
    const newest = [...(win.newestId ? [win.newestId] : []), ...rows.map((r) => r.source_message_id)].sort((a, b) => byId({ id: a }, { id: b })).at(-1);
    if (newest) buffer.kvSet(K("headerSince"), newest);
    // Emit the full channel/thread tool hint and single-line crew list once per t3 thread (and whenever the crew list
    // changes across restarts); emit a terse single-line channel/thread tag on subsequent batches (#120).
    const fresh = buffer.kvGet(K("fresh")) ? `${freshSessionText(channelNotesDir())}\n` : "";
    if (fresh) buffer.kvDelete(K("fresh")); // inside createBatch's transaction: the first batch of the fresh thread carries it
    let threadIntro = "";
    if (threadContext && !buffer.kvGet(K("threadIntro"))) {
      buffer.kvSet(K("threadIntro"), "1");
      const introLines = [`[Discord thread "${threadContext.threadName}" in #${threadContext.parentName}.]`];
      if (threadContext.starter?.content) {
        introLines.push(`[Starter message from ${threadContext.starter.author}: ${cutLine(named(threadContext.starter.content).replace(/\s+/g, " ").trim(), HEADER_ADDRESSED_LINE_MAX)}]`);
      }
      threadIntro = introLines.join("\n") + "\n";
    }
    let prevHint: { threadId?: string; crew?: string } | null = null;
    const prevHintRaw = buffer.kvGet(K("hintSent"));
    if (prevHintRaw) { try { prevHint = JSON.parse(prevHintRaw) as { threadId?: string; crew?: string }; } catch {} }
    const needFullHint = !prevHint || prevHint.threadId !== threadId || prevHint.crew !== crewFingerprint;
    if (needFullHint) buffer.kvSet(K("hintSent"), JSON.stringify({ threadId, crew: crewFingerprint }));
    const hint = needFullHint
      ? [
          threadContext
            ? `[Discord thread: "${threadContext.threadName}" in #${threadContext.parentName} (id ${channelId}); pass this id as \`channel\` to the Discord tools.]`
            : `[Discord channel: #${currentChannelName ?? channelId} (id ${channelId}); pass this id as \`channel\` to the Discord tools.]`,
          ...(bots.size ? [`[Crew: ${[...bots].map(([id, n]) => `${n} <@${id}>`).join(", ")}]`] : []),
        ]
      : [
          threadContext
            ? `[#${threadContext.parentName} / "${threadContext.threadName}" | ${channelId}]`
            : `[#${currentChannelName ?? channelId} | ${channelId}]`,
        ];
    const toEntry = (addressed: boolean) => (m: { id: string; author_name: string; content: string }) => {
      const prefix = `${m.author_name}: `;
      const body = named(m.content).replace(/\s+/g, " ").trim();
      const baseMax = addressed ? HEADER_ADDRESSED_LINE_MAX : HEADER_LINE_MAX;
      // Pass 1 selection uses the exact pre-#95 raw cut length so a 1-char safeCut backup on a straddling emoji
      // never changes which messages Pass 1 keeps or evicts (safeCut length is always <= raw length).
      const pass1Len = prefix.length + (body.length > baseMax ? baseMax + `… [+${body.length - baseMax} chars cut]`.length : body.length);
      return { id: m.id, addressed, prefix, body, pass1Len, line: prefix + cutLine(body, baseMax) };
    };
    const entries = [...win.addressed.map((m) => ({ m, e: toEntry(true)(m) })), ...win.unaddressed.map((m) => ({ m, e: toEntry(false)(m) }))]
      .sort((a, b) => byId(a.m, b.m)).map((x) => x.e);
    const total = win.total;
    // Pass 1: both bounds (count, then size) drop the oldest line that does not mention this bot first, the oldest
    // line only when every line left mentions it: an addressed handoff outlives any number of later unaddressed lines.
    while (entries.length && (entries.length > headerMaxMessages || entries.reduce((s, e) => s + e.pass1Len, 0) + entries.length - 1 > headerMaxChars)) {
      const i = entries.findIndex((e) => !e.addressed);
      entries.splice(i >= 0 ? i : 0, 1);
    }
    headerShown = new Set(entries.map((e) => e.id));
    // Crossed-message context (#87): reserve the own-posts block from leftover budget BEFORE Pass 2 expansion (#95),
    // so expanding unaddressed lines never starves the crossed-message block.
    let ownLines: string[] = [];
    let ownCut = false;
    if (state.botUserId) {
      const discordIds = rows.filter((r) => r.source === "discord" && /^\d+$/.test(r.source_message_id)).map((r) => r.source_message_id);
      if (discordIds.length) {
        const oldestBatchId = discordIds.reduce((min, id) => (BigInt(id) < BigInt(min) ? id : min));
        const usedChars = entries.length ? entries.map((e) => e.line).join("\n").length : 0;
        const remainingChars = headerMaxChars - usedChars - (entries.length ? 1 : 0);
        if (remainingChars > 0) {
          const ownEntries = buffer.ownPostsAfter(oldestBatchId, { conversationKey, selfId: state.botUserId, selfName: name, channelId, limit: OWN_POSTS_MAX })
            .map((m) => {
              const body = named(m.content).replace(/\s+/g, " ").trim();
              return { cut: body.length > HEADER_LINE_MAX, line: `${m.author_name}: ${cutLine(body, HEADER_LINE_MAX)}` };
            });
          while (ownEntries.length && ownEntries.map((e) => e.line).join("\n").length > remainingChars) ownEntries.shift();
          ownLines = ownEntries.map((e) => e.line);
          ownCut = ownEntries.some((e) => e.cut);
        }
      }
    }
    // Pass 2 (#95): spend any budget still unused inside headerMaxChars to expand cut unaddressed lines newest-first
    // (up to HEADER_ADDRESSED_LINE_MAX). The set of messages shown never changes, and total chars never exceed headerMaxChars.
    if (entries.length) {
      const usedByEntries = entries.map((e) => e.line).join("\n").length;
      const usedByOwn = ownLines.length ? ownLines.join("\n").length : 0;
      let remaining = headerMaxChars - usedByEntries - (ownLines.length ? 1 + usedByOwn : 0);
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        if (e.addressed || e.body.length <= HEADER_LINE_MAX) continue;
        const cap = Math.min(e.body.length, HEADER_ADDRESSED_LINE_MAX);
        const full = e.prefix + cutLine(e.body, cap);
        const fullDelta = full.length - e.line.length;
        if (fullDelta <= remaining) {
          e.line = full;
          remaining -= fullDelta;
          continue;
        }
        if (remaining <= 0) continue;
        const targetLen = e.line.length + remaining;
        for (let m = Math.min(cap - 1, HEADER_LINE_MAX + remaining + 4); m > HEADER_LINE_MAX; m--) {
          const cand = e.prefix + cutLine(e.body, m);
          if (cand.length <= targetLen) {
            if (cand.length > e.line.length) {
              remaining -= cand.length - e.line.length;
              e.line = cand;
            }
            break;
          }
        }
      }
    }
    const lines = entries.map((e) => e.line);
    const ownBlock = ownLines.length ? ["[Your own posts sent after the queued message(s) below:]", ...ownLines] : [];
    const left = total - lines.length;
    const hasCut = entries.some((e) => e.line !== e.prefix + e.body) || left > 0 || ownCut;
    const readCue = hasCut ? ["[Some earlier messages were cut or left out; use `discord_read` for full text.]"] : [];
    if (!lines.length && !ownBlock.length && !readCue.length) return fresh + threadIntro + hint.join("\n") + "\n";
    if (!lines.length) return fresh + threadIntro + [...hint, ...ownBlock, ...readCue, "[New messages for you:]"].join("\n") + "\n";
    return fresh + threadIntro + [`[Channel since your last turn, ${lines.length} message${lines.length === 1 ? "" : "s"}, oldest first${left ? `; ${left} left out` : ""}:]`, ...lines, ...readCue, ...hint, ...ownBlock, "[New messages for you:]"].join("\n") + "\n";
  }

  async function closeStep(): Promise<StepResult> {
    if (buffer.kvGet(K("threadClosed")) === "1") {
      exportArchived();
      return { phase: pendingExports().length || exportState.running ? "closing" : "idle" };
    }
    const bound = buffer.kvGet(K("threadId"));
    if (!bound) {
      const dropped = buffer.atomically(() => {
        for (const k of ["watermark", "headerSince", "hintSent", "threadTitle", "reset", "stop", "closeJobs", "resetAlert", "threadAlert", "pendingReqAlert", "providerRetryAlert", "silentTurnAlert", "longToolAlert"]) buffer.kvDelete(K(k));
        for (const r of buffer.kvWithPrefix(APPROVAL_CONFIRM_PREFIX)) buffer.kvDelete(r.key);
        buffer.kvSet(K("threadClosed"), "1");
        return buffer.purgeClosedConversation(conversationKey);
      });
      for (const row of dropped) unstage(row);
      log.emit("bridge.thread_closed", { bot: name, discordThreadId: channelId, threadId: null });
      return { phase: "idle" };
    }
    const open = buffer.openBatches(conversationKey);
    let read = stopState() || open.length ? await t3.read(bound) : await readHead(bound);
    const stop = await stopStep(bound, read);
    if (stop.read) read = stop.read;
    if (stop.done) return { phase: "closing" };
    if (open.length) {
      const b = open[0];
      let projection: Projection | null = null, queue: QueueList | null = null;
      try { projection = await t3.projection(bound); } catch (e) { log.emit("bridge.projection_unavailable", { bot: name, error: errText(e) }); }
      try { queue = await t3.queue(bound); } catch (e) { log.emit("bridge.queue_unavailable", { bot: name, error: errText(e) }); }
      if (b.status === "resolved" || b.status === "cancelled") {
        const st = settlement(b, { projection, queue });
        if (st.settled) buffer.markSettled(b.id);
        return { phase: "closing" };
      }
      const v = reconcileBatch(b, { read, projection, queue });
      if (v.action === "send") {
        // Never send a new turn into a thread Discord already archived/deleted.
        buffer.atomically(() => {
          buffer.cancelStopped(b.id, { by: "bridge", note: "Discord thread closed before send" });
          buffer.markSettled(b.id);
        });
      } else if (v.action === "adopt") {
        buffer.recordSend(b.id, { ok: true, messageId: v.adopt!.messageId, runId: v.adopt!.runId, delivery: "adopted" });
        return { phase: "closing" };
      } else if (v.action === "done" && v.state === "delivered" && b.status !== "delivered") {
        buffer.setStatus(b.id, "delivered");
      } else if (v.action === "escalate") {
        buffer.atomically(() => {
          buffer.cancelStopped(b.id, { by: "bridge", note: `Discord thread closed (${v.state})` });
          buffer.markSettled(b.id);
        });
      } else {
        return { phase: "closing" };
      }
    }
    if (isBusy(read)) return { phase: "closing" };
    // Standing scheduled jobs (enabled and paused) bound to this thread's t3 session must not be lost or silently
    // redirected when the thread closes: fail closed if inventory fails, hold archive, persist a redacted warning for
    // parent `/status`, and post one redacted notice in the parent channel until a person moves or deletes them.
    const boundJobs = (await t3.listStandingJobs()).filter((j) => j.boundThreadId === bound);
    if (boundJobs.length > 0) {
      const activeJobs = boundJobs.filter((j) => j.enabled).length;
      const pausedJobs = boundJobs.length - activeJobs;
      const parentKey = threadContext ? `${conversationKey.slice(0, conversationKey.indexOf("."))}.${threadContext.parentId}` : null;
      const label = threadContext?.isPrivate ? "a private thread" : `thread "${threadContext?.threadName ?? channelId}"`;
      const prev = buffer.kvGet(K("closeJobs"));
      buffer.atomically(() => {
        buffer.kvSet(K("closeJobs"), JSON.stringify({ count: boundJobs.length, active: activeJobs, paused: pausedJobs }));
        if (parentKey && threadContext) {
          buffer.addNotice(`thread-jobs:${channelId}:${bound}`,
            `⚠️ ${name}: ${label} closed with ${boundJobs.length} scheduled job${boundJobs.length === 1 ? "" : "s"} (${activeJobs} active, ${pausedJobs} paused). Holding session archive until a person moves or deletes ${boundJobs.length === 1 ? "it" : "them"}.`,
            parentKey);
        }
      });
      if (!prev) log.emit("bridge.thread_close_held_jobs", { bot: name, discordThreadId: channelId, threadId: bound, count: boundJobs.length, active: activeJobs, paused: pausedJobs });
      return { phase: "closing" };
    }
    try {
      await t3.archive(bound);
    } catch (e) {
      const archived = await readHead(bound).then((r) => r.thread?.archived === true, () => false);
      if (!archived) throw e;
      log.emit("bridge.archive_already", { bot: name, threadId: bound });
    }
    const title = buffer.kvGet(K("threadTitle"));
    const dropped = buffer.atomically(() => {
      const list = JSON.parse(buffer.kvGet(K("archived")) ?? "[]") as { threadId: string; title: string | null; resetMessageId: string }[];
      if (!list.some((a) => a.threadId === bound)) list.push({ threadId: bound, title: title ?? null, resetMessageId: "thread-close" });
      buffer.kvSet(K("archived"), JSON.stringify(list));
      buffer.kvDelete(K("threadId"));
      for (const k of ["watermark", "headerSince", "hintSent", "threadTitle", "reset", "stop", "closeJobs", "resetAlert", "threadAlert", "pendingReqAlert", "providerRetryAlert", "silentTurnAlert", "longToolAlert"]) buffer.kvDelete(K(k));
      for (const r of buffer.kvWithPrefix(APPROVAL_CONFIRM_PREFIX)) buffer.kvDelete(r.key);
      buffer.kvSet(K("threadClosed"), "1");
      return buffer.purgeClosedConversation(conversationKey);
    });
    for (const row of dropped) unstage(row);
    log.emit("bridge.thread_closed", { bot: name, discordThreadId: channelId, threadId: bound, title: title ?? null });
    exportArchived();
    return { phase: pendingExports().length || exportState.running ? "closing" : "idle" };
  }

  // One pass: catch up if needed, post finished replies, settle the oldest open batch, then (only if nothing is open,
  // the thread is idle and the catch-up gate is open) send the next coalesced batch. Returns a summary for log/tests.
  async function step(): Promise<StepResult> {
    if (buffer.kvGet(K("threadClosing")) === "1") return closeStep();
    verifiedPendingReqSeq = null;
    verifiedProviderRetrySeq = null;
    verifiedSilentTurnSeq = null;
    verifiedLongToolSeq = null;
    // The outbox head first: whatever an earlier step left unsettled is settled before this bot writes anything else.
    // While the head stays unsettled no message goes out, but everything else goes on.
    let draining = await drainOutbox();
    const drain = async () => { if (draining) draining = await drainOutbox(); };
    for (const row of buffer.unacked(conversationKey)) await ack(row);
    // Defer new `sent` stuck alerts until after this step inspects t3's projection so a live open tool item never
    // triggers a stale 30-min "Stuck, needs help" alert on a single-step jump (#119). If t3 is unreachable or the
    // step returns early before reconciling the open batch, flush the deferred `sent` check before exiting.
    let sentDeferred = Boolean(buffer.kvGet(K("threadId")) && buffer.openBatches(conversationKey).some((b) => b.status === "sent"));
    const flushDeferredSent = async (extraSuppressSentBatchIds?: ReadonlySet<number>) => {
      if (!sentDeferred) return;
      sentDeferred = false;
      if (sentAlertsPass({ extraSuppressSentBatchIds })) {
        try { await drain(); } catch (e) { draining = false; log.emit("bridge.alert_error", { bot: name, error: errText(e) }); }
      }
    };
    alertsPass({ deferSent: sentDeferred });
    try { await drain(); } catch (e) { draining = false; log.emit("bridge.alert_error", { bot: name, error: errText(e) }); }
    if (!catchUp.inFlight && session() !== null && (!gateOpen() || now() - catchUp.lastAt >= backfillEveryMs)) {
      try { await backfill(); } catch (e) { log.emit("bridge.backfill_error", { bot: name, error: errText(e) }); }
    }
    try {
    const threadId = await ensureThread();
    const initialOpen = buffer.openBatches(conversationKey);
    const escalatedOnly = initialOpen.length > 0 && initialOpen[0].status === "escalated";
    const needItems = Boolean(
      stopState()
      || resetState()
      || buffer.unpostedDelivered(conversationKey).length
      || (initialOpen.length > 0 && !escalatedOnly),
    );
    let read: ThreadRead;
    let shouldQueuePending = needItems;
    if (needItems) {
      read = await t3.read(threadId);
    } else {
      const head = await readHead(threadId);
      if (mayHaveRelayCandidate(threadId, head)) {
        read = await t3.read(threadId);
        shouldQueuePending = true;
      } else {
        read = head;
      }
    }
    const stop = await stopStep(threadId, read);
    if (stop.read) read = stop.read;
    if (stop.done) {
      if (pendingReqState().active) reconcilePendingRequest({ projection: null, read, targetRunId: null, batch: null });
      const rr = providerRetryState().active ? reconcileProviderRetry({ projection: null, read, targetRunId: null, batch: null }) : { active: false, queued: false, clearedRunId: null };
      if (silentTurnState().active) reconcileSilentTurn({ projection: null, read, targetRunId: null, batch: null, retryActive: rr.active, suppressedRunId: rr.clearedRunId });
      if (longToolState().active) reconcileLongTool({ projection: null, read, targetRunId: null, batch: null });
      await flushDeferredSent();
      await drain();
      return stop.done;
    }
    if (shouldQueuePending) {
      queuePending(threadId, read);
      await drain();
    }
    const reset = await resetStep(threadId, read);
    if (reset.done) {
      await flushDeferredSent();
      return reset.done;
    }
    exportArchived(); // in the background: never holds up the fresh session

    const open = buffer.openBatches(conversationKey);
    if (open.length) {
      const b = open[0];
      if (b.status === "escalated") {
        const v = reconcileBatch(b, { read });
        if (lastVerdict.get(b.id) !== `${v.state}/${v.action}`) { lastVerdict.set(b.id, `${v.state}/${v.action}`); log.emit("bridge.reconcile", { bot: name, ...v }); }
        const busy = isBusy(read);
        let prActive = false;
        let retryActive = false;
        let silentActive = false;
        let longToolActive = false;
        if (busy || pendingReqState().active !== null || providerRetryState().active !== null || silentTurnState().active !== null || longToolState().active !== null) {
          let projection: Projection | null = null;
          try { projection = await t3.projection(threadId); } catch (e) { log.emit("bridge.projection_unavailable", { bot: name, error: errText(e) }); }
          const pr = reconcilePendingRequest({ projection, read, targetRunId: null, batch: null });
          const rr = reconcileProviderRetry({ projection, read, targetRunId: null, batch: null, escalatedBatch: b });
          const sr = reconcileSilentTurn({ projection, read, targetRunId: null, batch: null, escalatedBatch: b, retryActive: rr.active, suppressedRunId: rr.clearedRunId });
          const lt = reconcileLongTool({ projection, read, targetRunId: null, batch: null });
          prActive = pr.active;
          retryActive = rr.active;
          silentActive = sr.active;
          longToolActive = lt.active;
          if (pr.queued || rr.queued || sr.queued || lt.queued) await drain();
        }
        await flushDeferredSent();
        // Waiting on a human resolution, not t3 progress: report idle once alerts/outbox are drained and nothing is
        // actively running, so the step loop stays on the idle cadence instead of polling every 3 s (#113).
        const waitingOnHumanOnly = gateOpen() && !busy && !prActive && !retryActive && !silentActive && !longToolActive && !buffer.outboxHead(conversationKey) && !buffer.unpostedDelivered(conversationKey).length && !resetState() && !stopState();
        return { phase: waitingOnHumanOnly ? "idle" : "open", ...v };
      }
      let projection: Projection | null = null, queue: QueueList | null = null;
      try { projection = await t3.projection(threadId); } catch (e) { log.emit("bridge.projection_unavailable", { bot: name, error: errText(e) }); }
      try { queue = await t3.queue(threadId); } catch (e) { log.emit("bridge.queue_unavailable", { bot: name, error: errText(e) }); }
      if (b.status === "resolved" || b.status === "cancelled") {
        // ended by a decision; newer input waits until t3 is verified to hold nothing pending for it
        const pr = reconcilePendingRequest({ projection, read, targetRunId: batchRunId(b, read) ?? null, batch: null });
        const rr = reconcileProviderRetry({ projection, read, targetRunId: null, batch: null });
        const sr = reconcileSilentTurn({ projection, read, targetRunId: null, batch: null, retryActive: rr.active, suppressedRunId: rr.clearedRunId });
        const lt = reconcileLongTool({ projection, read, targetRunId: null, batch: null });
        if (pr.queued || rr.queued || sr.queued || lt.queued) await drain();
        await flushDeferredSent();
        const st = settlement(b, { projection, queue });
        if (st.settled) { buffer.markSettled(b.id); log.emit("bridge.settled", { bot: name, batchId: b.id, why: st.why }); }
        else if (lastVerdict.get(b.id) !== `unsettled/${st.why}`) { lastVerdict.set(b.id, `unsettled/${st.why}`); log.emit("bridge.unsettled", { bot: name, batchId: b.id, why: st.why }); }
        return { phase: "open", batchId: b.id, state: b.status, action: "wait", why: st.why };
      }
      const v = reconcileBatch(b, { read, projection, queue });
      if (lastVerdict.get(b.id) !== `${v.state}/${v.action}`) { lastVerdict.set(b.id, `${v.state}/${v.action}`); log.emit("bridge.reconcile", { bot: name, ...v }); }
      if (v.action === "send") await sendBatch(threadId, b);
      else if (v.action === "adopt") buffer.recordSend(b.id, { ok: true, messageId: v.adopt!.messageId, runId: v.adopt!.runId, delivery: "adopted" });
      else if (v.action === "done" && v.state === "delivered" && b.status !== "delivered") {
        buffer.setStatus(b.id, "delivered");
        queuePending(threadId, read);
        await drain();
      } else if (v.action === "resume-needed" && b.status !== "held") buffer.setStatus(b.id, "held");
      else if (b.status === "held" && (v.state === "queued" || v.state === "running")) buffer.setStatus(b.id, "sent"); // released (watchdog queue.resume)
      else if (v.action === "escalate") buffer.setStatus(b.id, "escalated", { error: `${v.state}: ${v.why ?? ""}` });
      const liveBatch = buffer.batch(b.id) ?? b;
      const targetRunId = v.state === "queued" ? null : (batchRunId(liveBatch, read) ?? null);
      const sentBatch = liveBatch.status === "sent" ? liveBatch : null;
      const escalatedBatch = liveBatch.status === "escalated" ? liveBatch : null;
      const pr = reconcilePendingRequest({ projection, read, targetRunId, batch: sentBatch });
      const rr = reconcileProviderRetry({ projection, read, targetRunId, batch: sentBatch, escalatedBatch });
      const sr = reconcileSilentTurn({ projection, read, targetRunId, batch: sentBatch, escalatedBatch, retryActive: rr.active, suppressedRunId: rr.clearedRunId });
      const lt = reconcileLongTool({ projection, read, targetRunId, batch: sentBatch });
      const extraSuppress = lt.suppressSent && sentBatch ? new Set([sentBatch.id]) : undefined;
      if (pr.queued || rr.queued || sr.queued || lt.queued) await drain();
      await flushDeferredSent(extraSuppress);
      if ((v.state === "running" || v.state === "queued") && !pr.active) await typing();
      return { phase: "open", ...v };
    }
    const busy = isBusy(read);
    if (busy || pendingReqState().active !== null || providerRetryState().active !== null || silentTurnState().active !== null || longToolState().active !== null) {
      let projection: Projection | null = null;
      try { projection = await t3.projection(threadId); } catch (e) { log.emit("bridge.projection_unavailable", { bot: name, error: errText(e) }); }
      const pr = reconcilePendingRequest({ projection, read, targetRunId: null, batch: null });
      const rr = reconcileProviderRetry({ projection, read, targetRunId: null, batch: null });
      const sr = reconcileSilentTurn({ projection, read, targetRunId: null, batch: null, retryActive: rr.active, suppressedRunId: rr.clearedRunId });
      const lt = reconcileLongTool({ projection, read, targetRunId: null, batch: null });
      if (pr.queued || rr.queued || sr.queued || lt.queued) await drain();
    }
    await flushDeferredSent();
    if (!gateOpen()) return { phase: "catching-up" };
    if (busy || !buffer.buffered(conversationKey, reset.limit).length) return { phase: busy ? "busy" : "idle" };
    let inBatch = new Set<string>();
    const b = buffer.createBatch(conversationKey, (rows) => { inBatch = new Set(rows.map((r) => r.source_message_id)); return unreadHeader(threadId, rows, reset.limit); }, reset.limit, (r) => withReplyContext(r, inBatch))!;
    await sendBatch(threadId, b);
    await typing();
    return { phase: "sent", batchId: b.id };
    } catch (e) {
      await flushDeferredSent().catch(() => {});
      throw e;
    }
  }

  return { accept, onMessageUpdate, onMessageDelete, backfill, initWatermark, initWatermarkAt, step, ensureThread, requestNew, requestStop, inspectApproval, isWrongApprovalUser, confirmApproval, cancelApproval, requestClose, reopen, isClosed, status, setBotUserId: (id: string) => { state.botUserId = id; publishToolConfig(); }, setChannelName, state };
}
