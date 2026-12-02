// Shared types of the bridge. Type-only module (erased by Node's type stripping).

// ---- event log ----
export type LogFields = Record<string, unknown>;
export interface Log {
  emit(event: string, fields?: LogFields): void;
}

// ---- durable buffer rows (lib/buffer.ts) ----
export type InboundState = "buffered" | "batched";
export type BatchStatus = "prepared" | "sent" | "send-failed" | "delivered" | "held" | "escalated" | "resolved" | "cancelled";

export interface InboundRow {
  id: number;
  source: string;
  source_message_id: string;
  conversation_key: string;
  author: string;
  text: string;
  received_at: number;
  accepted_at: number;
  state: InboundState;
  batch_id: number | null;
  acked_at: number | null;
  author_kind: "human" | "bot";
}

export interface BatchRow {
  id: number;
  conversation_key: string;
  client_request_id: string;
  text: string;
  created_at: number;
  status: BatchStatus;
  episode: number;
  status_since: number;
  attempts: number;
  last_attempt_at: number | null;
  t3_message_id: string | null;
  t3_run_id: string | null;
  t3_delivery: string | null;
  last_error: string | null;
  updated_at: number;
  alerted_episode: number | null;
  alerted_at: number | null;
  resolved_by: string | null;
  resolution_note: string | null;
  settled_at: number | null;
}

export interface NoticeRow { id: number; key: string; conversation_key: string | null; text: string; created_at: number; channel_message_id: string | null; posted_at: number | null }
export interface ActionRow { id: number; kind: string; finding_key: string; thread_id: string | null; command_id: string | null; at: number; result: string | null }

export interface ReplyRow {
  batch_id: number;
  part: number;
  parts: number;
  channel_message_id: string;
  posted_at: number;
}

export interface AlertRow {
  batch_id: number;
  episode: number;
  status: BatchStatus;
  channel_message_id: string | null;
  posted_at: number;
  cleared_at: number | null;
  clear_message_id: string | null;
}

export interface OutboxRow {
  id: number;
  conversation_key: string;
  key: string;
  content: string;
  nonce: string;
  reply_to: string | null;
  users: string;
  meta: string;
  state: "pending" | "posting" | "posted" | "dropped";
  boundary: string | null;
  channel_message_id: string | null;
  created_at: number;
  posted_at: number | null;
}

export interface RelayRow {
  id: number;
  conversation_key: string;
  thread_id: string;
  run_id: string;
  ordinal: number;
  origin: string;
  parts: number | null;
  created_at: number;
  posted_at: number | null;
}

export interface AcceptInput {
  authorKind?: "human" | "bot";
  channelId?: string;   // Discord channel of the message ('' in single-channel tests)
  source: string;
  sourceMessageId: string;
  conversationKey: string;
  author: string;
  text: string;
  receivedAt: number;
}

export type SendResult =
  | { ok: true; messageId?: string | null; runId?: string | null; delivery?: string | null }
  | { ok: false; error?: unknown };

// ---- t3 evidence (MCP read / WS projection / MCP queue list) ----
export type RunStatus = "preparing" | "queued" | "starting" | "running" | "waiting" | "completed" | "failed" | "cancelled" | "interrupted" | "rolled_back" | (string & {});

export interface ReadItem {
  position?: number;
  itemId?: string;
  type: string;
  runId?: string;
  status?: string;
  messageId?: string;
  text?: string;
  textTruncated?: boolean;
  nextTextOffset?: number | null;
  [k: string]: unknown;
}
export interface ReadRun {
  runId: string;
  ordinal: number;
  status: RunStatus;
  requestedAt?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
}
export interface ThreadRead {
  thread?: { activeRunId?: string | null; archived?: boolean; itemCount?: number; runCount?: number; [k: string]: unknown };
  recentRuns?: ReadRun[];
  items?: ReadItem[];
  hasMore?: boolean;
  nextPosition?: number | null;
  earlierPosition?: number | null;
  [k: string]: unknown;
}
export interface ProjectionNativeRef {
  driver?: string | null;
  nativeId?: string | null;
  strength?: "strong" | "weak" | "none" | string | null;
  fingerprint?: string | null;
  ordinal?: number | null;
}
export interface ProjectionRun {
  id: string;
  status: RunStatus;
  ordinal?: number;
  queueHeld?: boolean;
  userMessageId?: string | null;
  providerInstanceId?: string;
  modelSelection?: { instanceId?: string; model?: string } | null;
  providerThreadId?: string | null; // T3 provider-thread record id (joins projection.providerThreads[].id)
  activeAttemptId?: string | null;  // T3 run-attempt record id (joins projection.attempts[].id)
  requestedAt?: string | null;
  startedAt?: string | null;
  workStartedAt?: string | null;
  completedAt?: string | null;
  updatedAt?: string | null;
}
export interface ProjectionAttempt {
  id: string;
  runId: string;
  attemptOrdinal?: number;
  nativeThreadId?: string | null;
  providerInstanceId?: string | null;
  providerThreadId?: string | null;
  providerTurnId?: string | null;
  status?: string;
  startedAt?: string | null;
  completedAt?: string | null;
}
export interface ProjectionProviderSession {
  id: string;
  driver?: string | null;
  providerInstanceId?: string | null;
  status?: string;
}
export interface ProjectionProviderThread {
  id: string;
  driver?: string | null;
  providerInstanceId?: string | null;
  providerSessionId?: string | null;
  nativeThreadRef?: ProjectionNativeRef | null;
  status?: string;
}
export interface ProjectionProviderTurn {
  id: string;
  providerThreadId?: string | null;
  runAttemptId?: string | null;
  ordinal?: number;
  nativeTurnRef?: ProjectionNativeRef | null;
  nativeThreadRef?: ProjectionNativeRef | null;
  status?: string;
}
export interface ProjectionNode {
  id: string;
  runId?: string | null;
  kind?: string;
  status?: string;
  runtimeRequestId?: string | null;
}
export type BlockingRequestKind =
  | "command"
  | "file-read"
  | "file-change"
  | "mcp-elicitation"
  | "permission"
  | "user_input";
export type ApprovalRequestKind = Exclude<BlockingRequestKind, "user_input">;
export type ApprovalDecision = "accept" | "decline";
export interface ProjectionRuntimeRequest {
  id: string;
  nodeId?: string | null;
  kind: string;
  status: string;
  responseCapability?: { type?: string; [k: string]: unknown } | null;
  createdAt?: string | null;
  blocking?: boolean;
  cwd?: string | null;
  workingDirectory?: string | null;
}
export interface ProjectionTurnItem {
  id?: string;
  type: string;
  title?: string | null;
  runId?: string | null;
  nodeId?: string | null;
  requestId?: string | null;
  requestKind?: string | null;
  prompt?: string | null;
  reason?: string | null;
  appName?: string | null;
  cwd?: string | null;
  workingDirectory?: string | null;
  status?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  failure?: { class?: string | null; message?: string | null; code?: string | null; retryable?: boolean | null } | null;
  retry?: { attempt?: number | null; maxAttempts?: number | null } | null;
  responseMode?: string | null;
  secretStatus?: string | null;
  linkStatus?: string | null;
  feedbackStatus?: string | null;
}
export interface Projection {
  thread?: {
    id?: string;
    worktreePath?: string | null;
    title?: string;
    providerInstanceId?: string | null;
    activeProviderThreadId?: string | null;
    [k: string]: unknown;
  };
  runs: ProjectionRun[];
  attempts?: ProjectionAttempt[];
  providerSessions?: ProjectionProviderSession[];
  providerThreads?: ProjectionProviderThread[];
  providerTurns?: ProjectionProviderTurn[];
  nodes?: ProjectionNode[];
  runtimeRequests?: ProjectionRuntimeRequest[];
  turnItems?: ProjectionTurnItem[];
  [k: string]: unknown;
}
export interface QueueItem {
  queuedRunId: string;
  text: string;
  truncated: boolean;
}
export interface QueueList {
  items: QueueItem[];
}
export interface Evidence {
  read: ThreadRead | null | undefined;
  projection?: Projection | null;
  queue?: QueueList | null;
}

// ---- reconcile verdicts (lib/reconcile.ts) ----
export type ReconcileAction = "send" | "adopt" | "wait" | "resume-needed" | "escalate" | "await-resolution" | "done";
export type ReconcileState =
  | "delivered" | "resolved" | "cancelled" | "escalated" | "unknown" | "duplicated" | "incomplete-evidence"
  | "stored-unrecorded" | "payload-unverified" | "unsent" | "storage-unverified" | "steered" | "not-stored" | "missing"
  | "run-mismatch" | "payload-mismatch" | "hold-unverified" | "held" | "queued" | "running"
  | `run-${string}`;
export interface Verdict {
  batchId: number;
  state: ReconcileState;
  action: ReconcileAction;
  why: string | null;
  adopt?: { messageId: string; runId: string };
}

// ---- Discord (subset of the API objects the bridge reads) ----
export interface DiscordMessage {
  id: string;
  channel_id: string;
  author?: { id: string; username?: string; bot?: boolean };
  content?: string;
  mentions?: { id: string }[];
  mention_roles?: string[];
  timestamp?: string;
  edited_timestamp?: string | null;
  message_reference?: { message_id?: string; channel_id?: string; type?: number }; // type 1: a forward, not a reply
  message_snapshots?: { message?: { content?: string; attachments?: { id?: string; filename?: string; content_type?: string; size?: number; url?: string }[] } }[];
  attachments?: { id?: string; filename?: string; content_type?: string; size?: number; url?: string }[];
}
export interface CreateMessagePayload {
  content: string;
  nonce?: string;
  enforce_nonce?: boolean;
  allowed_mentions?: { parse: string[]; users?: string[]; replied_user?: boolean };
  message_reference?: { message_id: string; channel_id: string; fail_if_not_exists: boolean };
  files?: { name: string; data: Uint8Array }[]; // uploads (multipart); `content` may be empty then
}
export interface DiscordChannel {
  id: string;
  type?: number;
  name?: string;
  parent_id?: string | null;
  guild_id?: string;
  thread_metadata?: { archived?: boolean; locked?: boolean };
}
export interface DiscordPort {
  createMessage(channelId: string, payload: CreateMessagePayload): Promise<DiscordMessage>;
  typing(channelId: string): Promise<unknown>;
  react(channelId: string, messageId: string, emoji: string): Promise<unknown>;
  editMessage(channelId: string, messageId: string, payload: { content: string; allowed_mentions: { parse: string[] } }): Promise<unknown>;
  messagesAfter(channelId: string, afterId: string, limit?: number): Promise<DiscordMessage[]>;
  startThread(channelId: string, messageId: string, name: string): Promise<{ id: string }>;
  getChannel(channelId: string): Promise<DiscordChannel>;
  getMessage?(channelId: string, messageId: string): Promise<DiscordMessage>;
}

// ---- t3 port used by the bot core (lib/t3.ts implements it) ----
export type ModelOptionValue = string | boolean;
export type ModelOptions = Record<string, ModelOptionValue>;
export interface ModelSelection {
  instanceId: string;
  model: string;
  options?: ModelOptions;
}
export interface ThreadListItem {
  threadId?: unknown;
  title?: unknown;
  [k: string]: unknown;
}
export interface InterruptResult {
  threadId?: string;
  runId?: string | null;
  status?: "interrupt_requested" | "no_active_run" | RunStatus;
}
export interface T3Port {
  listStandingJobs(): Promise<{ scheduledTaskId: string; boundThreadId: string | null; enabled: boolean }[]>;
  launch(args: { projectId: string; title: string; modelSelection: ModelSelection }): Promise<{ threadId?: unknown } | null | undefined>;
  findThreads(args: { projectId: string; title: string }): Promise<ThreadListItem[]>;
  read(threadId: string): Promise<ThreadRead>;
  // Head-only activity read (limit 1, small maxCharsPerItem): enough for thread.activeRunId, archived, and recentRuns (#113).
  readHead?(threadId: string): Promise<ThreadRead>;
  projection(threadId: string): Promise<Projection>;
  queue(threadId: string): Promise<QueueList>;
  send(args: { threadId: string; message: string; mode: "queue"; clientRequestId: string }): Promise<{ messageId?: string; runId?: string; delivery?: string }>;
  // /stop: interrupt the bound thread's recorded running turn (never `stop: true`, so queued input is not held)
  interrupt(args: { threadId: string; runId: string; clientRequestId: string }): Promise<InterruptResult>;
  // /approve and /deny (#110): single-use accept or decline of a live pending approval on the bound thread
  respondApproval?(args: { threadId: string; requestId: string; decision: ApprovalDecision; commandId: string }): Promise<{ sequence: number }>;
  // /new: archive the bot's own (bound) thread; archived threads stay readable by id (native search excludes them)
  archive(threadId: string): Promise<unknown>;
  // the export after /new: one page of an archived thread in the messages view (lib/t3-transcript.ts)
  readArchived(args: { threadId: string; view: "messages"; limit: number; runLimit: number; maxCharsPerItem: number; afterPosition?: number; itemId?: string; textOffset?: number }): Promise<unknown>;
}
