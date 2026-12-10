// /new: archive the bot's session and start a fresh one: node --test tests/newcommand.test.ts
// Through the fakes: who may issue it, the cut between earlier and later messages, the wrap-up turn, archive, the
// fresh thread, one confirmation, and crash/redelivery safety at each step.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { type Buffer } from "../lib/buffer.ts";
import { makeBot, wrapupText, freshSessionText, sanitizeChannelSlug, channelNotesDirFor, SILENT_NOTE_TEXT } from "../lib/bot.ts";
import { handoffInput } from "../lib/schedule-handoff.ts";
import { conversationKeyFor } from "../lib/bots.ts";
import { memoryLog } from "../lib/log.ts";
import { gatewayDispatch, stepAll } from "../lib/startup.ts";
import { fakeT3, fakeDiscord, HUMAN_ID, STRANGER_ID } from "./fakes.ts";
import { openTempBuffer, tempDir } from "./tmp.ts";

const CH = "shell-network";
const NOTES_DIR = "memory/channels/shell-network";
const WRAP_TEXT = wrapupText(NOTES_DIR);
const FRESH_TEXT = freshSessionText(NOTES_DIR);
const BOT = "333333333333333333", HERMES = "444444444444444444";
const KEY = conversationKeyFor("gem", CH);

function world(modelSelection: { instanceId: string; model: string; options?: Record<string, string | boolean> } = { instanceId: "crewGemClaude", model: "m" }) {
  const path = join(tempDir("new-"), "buffer.db");
  let clock = 1_792_500_000_000;
  const now = () => clock;
  const t3 = fakeT3();
  const discord = fakeDiscord({ channelId: CH, botUserId: BOT, now });
  const log = memoryLog();
  const w = {
    path, t3, discord, log, advance: (ms: number) => { clock += ms; }, buffer: null as unknown as Buffer, bot: null as unknown as ReturnType<typeof makeBot>,
    start() {
      w.buffer = openTempBuffer(path, { now });
      t3.crash.buffer = w.buffer;
      discord.crash.buffer = w.buffer;
      w.bot = makeBot({ name: "Gem", conversationKey: KEY, channelId: CH, botUserId: BOT, allowedAuthors: [HUMAN_ID], projectId: "proj-gem", modelSelection,
        buffer: w.buffer, t3, discord, log, now, session: () => "s1", allowedBots: [{ id: HERMES, name: "Hermes" }] });
      return w;
    },
    restart() { try { w.buffer.close(); } catch {} return w.start(); },
    thread: () => w.buffer.kvGet(`${KEY}:threadId`) as string,
    steps: async (n = 3) => { for (let i = 0; i < n; i++) { await w.bot.step(); clock += 1000; } },
    say: (text: string, opts?: Parameters<typeof discord.userSays>[1]) => w.bot.accept(discord.userSays(text, opts)),
    // a `/new` needs no mention
    cmd: async (text = "/new") => { const m = discord.userSays(text, { mention: false }); return { m, r: await w.bot.accept(m) }; },
    finish: (threadId: string, text: string | null) => t3.complete(threadId, t3.threads.get(threadId)!.runs.at(-1)!.runId, text),
    archives: () => t3.calls.filter((c) => c.tool === "archive").map((c) => c.threadId),
    sentTo: (threadId: string) => t3.sends().filter((s) => s.threadId === threadId).map((s) => s.message!),
    confirmations: () => discord.botPosts().filter((m) => m.content.startsWith("🆕")),
  };
  w.start();
  w.bot.initWatermark(clock - 60_000);
  return w;
}
type World = ReturnType<typeof world>;

// Drives a session to the point where the old thread's wrap-up turn is running: one earlier message, the /new, one later.
async function toWrapup(w: World) {
  await w.say("first job");
  await w.steps(1);
  const t1 = w.thread();
  await w.say("before the cut");
  const { m: cmd } = await w.cmd();
  await w.say("after the cut");
  w.finish(t1, "done first");
  await w.steps(3); // reply posted, "before the cut" sent
  w.finish(t1, "done before");
  await w.steps(3); // reply posted, the wrap-up batch sent
  return { t1, cmd };
}

test("NEW IGNORED: a stranger, a crew bot, and text that is not exactly /new start nothing", async () => {
  const w = world();
  assert.equal((await w.bot.accept(w.discord.userSays("/new", { mention: false, author: "stranger", authorId: STRANGER_ID }))).accepted, false);
  assert.equal((await w.bot.accept(w.discord.userSays("/new", { mention: false, bot: true, authorId: HERMES, author: "Hermes" }))).accepted, false);
  assert.equal((await w.cmd("/new please")).r.accepted, false);
  assert.equal((await w.cmd("/newer")).r.accepted, false);
  assert.equal((await w.cmd("start /new")).r.accepted, false);
  await w.steps(3);
  assert.equal(w.buffer.kvGet(`${KEY}:reset`), null);
  assert.deepEqual(w.archives(), []);
});

test("NEW: earlier messages finish in the old thread, then one wrap-up turn, archive, a fresh thread, one confirmation; later messages go to the fresh thread", async () => {
  const w = world();
  const { t1, cmd } = await toWrapup(w);
  const [first, before, wrap] = w.sentTo(t1);
  assert.match(first, /first job/);
  assert.match(before, /before the cut/);
  assert.doesNotMatch(before, /after the cut|\/new/, "nothing from the other side of the cut reaches the old thread, not even in the header");
  assert.ok(wrap.includes(WRAP_TEXT) && !wrap.includes("after the cut"), wrap);
  assert.deepEqual(w.archives(), [], "not archived while the wrap-up turn runs");
  assert.equal(w.confirmations().length, 0);

  w.finish(t1, "NO_REPLY");
  await w.steps(5);
  assert.deepEqual(w.archives(), [t1]);
  assert.equal(w.t3.threads.get(t1)!.archived, true);
  const t2 = w.thread();
  assert.notEqual(t2, t1);
  assert.equal(w.t3.threads.size, 2);
  assert.equal(w.sentTo(t1).length, 3, "nothing more went to the old thread");
  const [fresh] = w.sentTo(t2);
  assert.match(fresh, /after the cut/);
  assert.ok(fresh.includes(FRESH_TEXT), "the fresh thread is told to read its notes");
  const conf = w.confirmations();
  assert.equal(conf.length, 1);
  assert.equal(conf[0].message_reference?.message_id, cmd.id, "the confirmation replies to the /new");
  assert.match(conf[0].content, /archived/);
  assert.equal(w.buffer.kvGet(`${KEY}:reset`), null);
  assert.deepEqual(JSON.parse(w.buffer.kvGet(`${KEY}:archived`)!).map((a: { threadId: string }) => a.threadId), [t1], "the archived thread is kept locally");

  // the fresh session works on its own, and the notice is only in its first batch
  w.finish(t2, "ok");
  await w.steps(3);
  await w.say("next");
  await w.steps(2);
  assert.ok(!w.sentTo(t2)[1].includes(FRESH_TEXT));
  assert.equal(w.confirmations().length, 1);
});

test("NEW WAITS: while a turn runs nothing is archived or cut off", async () => {
  const w = world();
  await w.say("long job");
  await w.steps(1);
  const t1 = w.thread();
  await w.cmd();
  await w.steps(5);
  assert.deepEqual(w.archives(), []);
  assert.equal(w.sentTo(t1).length, 1, "the wrap-up is not queued behind a running turn by force");
  w.finish(t1, "done");
  await w.steps(3);
  assert.equal(w.sentTo(t1).length, 2);
  assert.ok(w.sentTo(t1)[1].includes(WRAP_TEXT));
});

test("NEW REDELIVERY: the same /new again, a second /new while one is pending, and a replay after it finished change nothing", async () => {
  const w = world();
  const { m, r } = await w.cmd();
  assert.deepEqual(r, { accepted: true, inserted: true });
  assert.deepEqual(await w.bot.accept(m), { accepted: true, inserted: false });
  const second = await w.cmd();
  assert.equal(second.r.reason, "new pending");
  assert.equal((await w.bot.accept(m)).inserted, false, "the pending one is still accepted idempotently after the second arrived");
  await w.steps(2);
  const t1 = w.thread();
  assert.equal(w.sentTo(t1).length, 1, "one wrap-up batch");
  w.finish(t1, "NO_REPLY");
  await w.steps(5);
  assert.deepEqual(w.archives(), [t1]);
  assert.equal((await w.bot.accept(m)).reason, "new already handled");
  assert.equal((await w.bot.accept(second.m)).reason, "new already handled", "the ignored second /new is not replayed into a new reset");
  w.restart();
  assert.equal((await w.bot.accept(second.m)).reason, "new already handled", "also after a restart");
  await w.steps(3);
  assert.deepEqual(w.archives(), [t1]);
  assert.equal(w.t3.threads.size, 2);
  assert.equal(w.confirmations().length, 1);
  assert.equal(w.buffer.kvGet(`${KEY}:reset`), null);
  // a /new after both is a new reset
  assert.equal((await w.cmd()).r.accepted, true);
});

for (const point of ["archive", "launch"] as const) {
  test(`NEW CRASH after the ${point}: after the restart there is one archived thread, one fresh thread and one confirmation`, async () => {
    const w = world();
    const { t1 } = await toWrapup(w);
    w.finish(t1, "NO_REPLY");
    w.t3.crash[point] = "after";
    // the "crash" closes the buffer; after the archive call the bridge finds the thread archived and then hits the closed DB
    await assert.rejects(w.steps(6), /CRASH|database is not open/);
    w.restart();
    w.bot.initWatermark(1_792_500_000_000);
    await w.steps(8);
    assert.equal(w.t3.threads.get(t1)!.archived, true);
    assert.ok(w.archives().every((id) => id === t1), "only the old thread is ever archived");
    assert.equal(w.t3.threads.size, 2, "no second fresh thread");
    const t2 = w.thread();
    assert.notEqual(t2, t1);
    assert.equal(w.confirmations().length, 1);
    assert.equal(w.buffer.kvGet(`${KEY}:reset`), null);
    assert.equal(w.sentTo(t2).filter((s) => s.includes(FRESH_TEXT)).length, 1);
    assert.match(w.sentTo(t2)[0], /after the cut/);
    if (point === "archive") {
      assert.deepEqual(w.archives(), [t1, t1], "the repeated call got t3's real 'already archived' error; the thread reads as archived, so it counts as done");
      assert.ok(w.log.events.some((e) => e.event === "bridge.archive_already"));
    }
  });
}

test("NEW ARCHIVE FAILS: any other archive error leaves the binding and the reset in place and is retried; nothing is launched or confirmed meanwhile", async () => {
  const w = world();
  const { t1 } = await toWrapup(w);
  w.finish(t1, "NO_REPLY");
  w.t3.archiveError = "orchestration_error: t3 is busy";
  await assert.rejects(w.steps(4), /t3 is busy/);
  assert.equal(w.thread(), t1, "binding intact");
  assert.equal(JSON.parse(w.buffer.kvGet(`${KEY}:reset`)!).stage, "archive");
  assert.equal(w.t3.threads.size, 1);
  assert.equal(w.confirmations().length, 0);
  await w.steps(6);
  assert.deepEqual(w.archives(), [t1, t1]);
  assert.equal(w.t3.threads.size, 2);
  assert.equal(w.confirmations().length, 1);
});

test("NEW ARCHIVE ERROR is believed only when the thread reads as archived, not from its wording, and not when the read fails", async () => {
  const w = world();
  const { t1 } = await toWrapup(w);
  w.finish(t1, "NO_REPLY");
  // the words of the real error, but the thread is not archived
  w.t3.archiveError = "orchestration_error: Thread is already archived.";
  await assert.rejects(w.steps(4), /already archived/);
  assert.equal(w.thread(), t1);
  assert.equal(w.t3.threads.size, 1);
  // archived for real (as after a crash), but the read fails: the error stands, the binding stays
  await w.t3.archive(t1);
  const read = w.t3.read;
  w.t3.read = async () => { throw new Error("t3 unreachable"); };
  await assert.rejects(w.bot.step(), /t3 unreachable|already archived/);
  assert.equal(w.thread(), t1);
  assert.equal(w.confirmations().length, 0);
  w.t3.read = read;
  await w.steps(6); // the read works again: archived, so recovery continues
  assert.equal(w.t3.threads.size, 2);
  assert.notEqual(w.thread(), t1);
  assert.equal(w.confirmations().length, 1);
});

test("NEW CRASH between the redelivered /new and its state: the redelivery completes whatever is missing", async () => {
  const w = world();
  const m = w.discord.userSays("/new", { mention: false });
  // state written, row not (the transaction makes this impossible live; the redelivery path must still hold)
  w.buffer.kvSet(`${KEY}:reset`, JSON.stringify({ id: m.id, stage: "drain" }));
  assert.deepEqual(await w.bot.accept(m), { accepted: true, inserted: true });
  await w.steps(2);
  assert.ok(w.sentTo(w.thread())[0].includes(WRAP_TEXT));
});

test("NEW PER CHANNEL: /new in one channel leaves the other channel's session alone", async () => {
  const A = "100000000000000001", B = "100000000000000002";
  const path = join(tempDir("new-ch-"), "buffer.db");
  let clock = 1_792_500_000_000;
  const now = () => clock;
  const discord = fakeDiscord({ channelId: A, botUserId: BOT, now });
  const t3 = fakeT3();
  const log = memoryLog();
  const buffer = openTempBuffer(path, { now });
  const bots = [A, B].map((channelId) => {
    const bot = makeBot({ name: "Gem", conversationKey: conversationKeyFor("gem", channelId), channelId, threadLabel: `Gem #${channelId}`, botUserId: BOT, allowedAuthors: [HUMAN_ID], projectId: "proj-gem",
      modelSelection: { instanceId: "crewGemClaude", model: "m" }, buffer, t3, discord, log, now, session: () => "s1" });
    bot.initWatermark(clock);
    return bot;
  });
  const dispatch = bots.map((bot, i) => gatewayDispatch({ bot, channelId: [A, B][i], nudge: () => {}, log }));
  const deliver = async (m: unknown) => { await Promise.all(dispatch.map((f) => f("MESSAGE_CREATE", m))); };
  const step = stepAll(bots, log, [A, B]);
  const thread = (ch: string) => buffer.kvGet(`${conversationKeyFor("gem", ch)}:threadId`)!;
  await deliver(discord.userSays("work in A", { channel: A }));
  await deliver(discord.userSays("work in B", { channel: B }));
  await step();
  const [ta, tb] = [thread(A), thread(B)];
  t3.complete(ta, t3.threads.get(ta)!.runs.at(-1)!.runId, "done A");
  t3.complete(tb, t3.threads.get(tb)!.runs.at(-1)!.runId, "done B");
  clock += 1000;
  await step();
  await step();
  await deliver(discord.userSays("/new", { channel: A, mention: false }));
  for (let i = 0; i < 3; i++) { clock += 1000; await step(); }
  t3.complete(ta, t3.threads.get(ta)!.runs.at(-1)!.runId, "NO_REPLY");
  for (let i = 0; i < 6; i++) { clock += 1000; await step(); }
  assert.deepEqual(t3.calls.filter((c) => c.tool === "archive").map((c) => c.threadId), [ta]);
  assert.equal(thread(B), tb, "channel B keeps its thread");
  assert.notEqual(thread(A), ta);
  assert.equal(t3.sends().filter((s) => s.threadId === tb).length, 1, "B got nothing from A's /new");
  assert.equal(buffer.kvGet(`${conversationKeyFor("gem", B)}:reset`), null);
});

test("standing jobs survive /new across a crash during replacement launch and handoff", async () => {
  const w = world();
  const { t1 } = await toWrapup(w);
  const recurring = { scheduledTaskId: "recurring-job", boundThreadId: t1, enabled: true, nextRunAt: "2030-01-01T09:00:00Z" };
  const paused = { scheduledTaskId: "paused-job", boundThreadId: t1, enabled: false, nextRunAt: null };
  w.t3.standingJobs.push(recurring, paused, { scheduledTaskId: "other-job", boundThreadId: "other", enabled: true });
  w.finish(t1, "NO_REPLY");
  w.t3.crash.launch = "after";
  await assert.rejects(w.steps(5), /CRASH at launch/);
  w.restart();
  w.t3.crash.send = "after";
  await assert.rejects(w.steps(5), /CRASH at send/);
  w.restart();
  const t2 = [...w.t3.threads.keys()].find((id) => id !== t1)!;
  await w.steps(3);
  assert.equal(w.t3.threads.size, 2);
  const handoffs = w.t3.sends().filter((s) => s.threadId === t2);
  assert.equal(new Set(handoffs.map((s) => s.clientRequestId)).size, 1);
  assert.equal(w.t3.threads.get(t2)!.runs.length, 1);
  assert.match(handoffs[0].message!, /recurring-job.*paused-job/);
  assert.doesNotMatch(handoffs[0].message!, /other-job/);
  assert.deepEqual(w.archives(), []);

  // Verification checks enabled state and catches jobs added to the old thread after the snapshot.
  recurring.boundThreadId = t2;
  paused.boundThreadId = t2;
  paused.enabled = true;
  const late = { scheduledTaskId: "late-job", boundThreadId: t1, enabled: true };
  w.t3.standingJobs.push(late);
  w.finish(t2, "NO_REPLY");
  await w.steps(1); // discover and persist the next handoff
  w.t3.crash.send = "after";
  await assert.rejects(w.steps(1), /CRASH at send/);
  w.restart();
  await w.steps(2);
  const followups = w.t3.sends().filter((s) => s.threadId === t2 && s.clientRequestId !== handoffs[0].clientRequestId);
  assert.equal(followups.length, 2);
  assert.equal(followups[0].clientRequestId, followups[1].clientRequestId);
  assert.equal(followups[0].message, followups[1].message);
  assert.match(followups[0].message!, /late-job/);
  assert.doesNotMatch(followups[0].message!, /recurring-job|paused-job|other-job/);
  assert.equal(w.t3.threads.get(t2)!.runs.length, 2);
  assert.match(await w.bot.status(), /2 awaiting verification/);
  assert.deepEqual(w.archives(), []);
  paused.enabled = false;
  late.boundThreadId = t2;
  w.finish(t2, "NO_REPLY");

  // Work dispatched before rebind still completes and posts from the old thread.
  const due = w.t3.wake(t1, { type: "user_message", text: "standing work already dispatched" });
  await w.steps(2);
  assert.deepEqual(w.archives(), []);
  w.t3.complete(t1, due.runId, "old scheduled reply");
  const next = w.t3.wake(t2, { type: "user_message", text: "scheduled work in replacement" });
  w.t3.complete(t2, next.runId, "fresh scheduled reply");
  w.t3.crash.archive = "after";
  await assert.rejects(w.steps(5), /CRASH at archive|database is not open/);
  w.restart();
  await w.steps(5);
  assert.deepEqual(w.archives(), [t1]);
  assert.equal(w.thread(), t2);
  assert.equal(w.confirmations().length, 1);
  assert.equal(recurring.nextRunAt, "2030-01-01T09:00:00Z");
  assert.equal(paused.enabled, false);
  const posts = w.discord.botPosts().map((post) => post.content);
  assert.equal(posts.filter((content) => content === "old scheduled reply").length, 1);
  assert.equal(posts.filter((content) => content === "fresh scheduled reply").length, 1);
});

test("a skipped rebind keeps the reset pending and alerts once", async () => {
  const w = world();
  const { t1 } = await toWrapup(w);
  w.t3.standingJobs.push({ scheduledTaskId: "private-id", boundThreadId: t1, enabled: true });
  w.finish(t1, "NO_REPLY");
  await w.steps(3);
  const t2 = [...w.t3.threads.keys()].find((id) => id !== t1)!;
  w.finish(t2, "NO_REPLY");
  w.advance(10 * 60_000);
  await w.steps(5);
  const status = await w.bot.status();
  assert.match(status, /pending.*handoff/);
  assert.match(status, /1 awaiting verification/);
  assert.doesNotMatch(status, /private-id/);
  assert.deepEqual(w.archives(), []);
  assert.equal(w.confirmations().length, 0);
  assert.equal(w.discord.botPosts().filter((m) => m.content.includes("Stuck, needs help") && m.content.includes("standing-job")).length, 1);
});

test("NEW carries configured modelSelection.options into the fresh session (and omits them when unset)", async () => {
  const withOpts = { instanceId: "crewGemAntigravity", model: "gemini-4-neon", options: { thought_level: "high" } };
  const w = world(withOpts);
  const { t1 } = await toWrapup(w);
  assert.deepEqual(w.t3.threads.get(t1)!.modelSelection, withOpts);
  w.finish(t1, "NO_REPLY");
  await w.steps(5);
  const t2 = w.thread();
  assert.notEqual(t2, t1);
  assert.deepEqual(w.t3.threads.get(t2)!.modelSelection, withOpts);

  const plain = world();
  const { t1: p1 } = await toWrapup(plain);
  plain.finish(p1, "NO_REPLY");
  await plain.steps(5);
  const p2 = plain.thread();
  assert.deepEqual(plain.t3.threads.get(p2)!.modelSelection, { instanceId: "crewGemClaude", model: "m" });
  assert.equal("options" in plain.t3.threads.get(p2)!.modelSelection!, false);
});

test("PER-CHANNEL DAILY NOTES (#122): safe slug sanitization, guild/thread/DM scoping, schedule handoff, and wrap-up silence suppression", async () => {
  // 1. Safe slug sanitization: lowercase [a-z0-9_-], no path traversal or unsafe chars, clean fallback to channelId
  assert.equal(sanitizeChannelSlug("Shell-Network", "100"), "shell-network");
  assert.equal(sanitizeChannelSlug("Project_Alpha 2!!", "100"), "project_alpha-2");
  assert.equal(sanitizeChannelSlug("../../etc/passwd", "100"), "etc-passwd");
  assert.equal(sanitizeChannelSlug("..", "123456789"), "123456789");
  assert.equal(sanitizeChannelSlug("///   ", "123456789"), "123456789");
  assert.equal(sanitizeChannelSlug("🔥🚀", "123456789"), "123456789");
  assert.equal(sanitizeChannelSlug(undefined, "123456789"), "123456789");
  assert.equal(sanitizeChannelSlug("___---___", "123456789"), "123456789");
  assert.equal(sanitizeChannelSlug("a".repeat(80), "123").length, 64);
  for (const s of [
    sanitizeChannelSlug("../../etc/passwd", "100"),
    sanitizeChannelSlug("..", "100"),
    sanitizeChannelSlug("sessions", "100"),
    sanitizeChannelSlug("weird\\path/name", "100"),
  ]) {
    assert.match(s, /^[a-z0-9][a-z0-9_-]{0,63}$/);
    assert.ok(!s.includes("..") && !s.includes("/") && !s.includes("\\"));
  }

  // 2. Folder routing for guild channel, Discord thread (shares parent), and DM
  assert.equal(channelNotesDirFor({ channelId: "111", channelName: "Ops_Room" }), "memory/channels/ops_room");
  assert.equal(channelNotesDirFor({ channelId: "111" }), "memory/channels/111");
  assert.equal(
    channelNotesDirFor({ channelId: "222", channelName: "sub-thread", threadContext: { parentId: "111", parentName: "Ops_Room" } }),
    "memory/channels/ops_room",
  );
  assert.equal(channelNotesDirFor({ dm: true, channelId: "333", channelName: "dm" }), "memory/channels/dm");

  // 3. Schedule handoff includes scoped notesDir and rejects unsafe notesDir values
  const safeHandoff = handoffInput("gem.111", {
    resetId: "r1", oldThread: "t1", newTitle: "new", notesDir: "memory/channels/ops_room",
    jobs: [{ scheduledTaskId: "j1", enabled: true }],
  });
  assert.ok(safeHandoff.message.includes("memory/channels/ops_room/"));
  const unsafeHandoff = handoffInput("gem.111", {
    resetId: "r1", oldThread: "t1", newTitle: "new", notesDir: "memory/channels/../../etc",
    jobs: [{ scheduledTaskId: "j1", enabled: true }],
  });
  assert.ok(!unsafeHandoff.message.includes(".."), "unsafe notesDir falls back cleanly");

  // 4. End-to-end: Discord thread /new uses parent folder; DM /new uses memory/channels/dm/; wrap-up NO_REPLY does not trigger silent-feedback note
  const runScopedNew = async (opts: { ch: string; channelName?: string; dm?: boolean; threadContext?: { parentId: string; parentName: string; threadName: string; isPrivate?: boolean } }) => {
    const path = join(tempDir("new-scoped-"), "buffer.db");
    let clock = 1_792_500_000_000;
    const now = () => clock;
    const t3 = fakeT3();
    const discord = fakeDiscord({ channelId: opts.ch, botUserId: BOT, now });
    const log = memoryLog();
    const buffer = openTempBuffer(path, { now });
    const key = conversationKeyFor("gem", opts.ch);
    const bot = makeBot({
      name: "Gem", conversationKey: key, channelId: opts.ch, channelName: opts.channelName,
      dm: opts.dm, threadContext: opts.threadContext, silentFeedback: "note",
      botUserId: BOT, allowedAuthors: [HUMAN_ID], projectId: "proj-gem",
      modelSelection: { instanceId: "crewGem", model: "m" },
      buffer, t3, discord, log, now, session: () => "s1",
    });
    bot.initWatermark(clock - 60_000);
    await bot.accept(discord.userSays("work", { channel: opts.ch, mention: !opts.dm }));
    await bot.step();
    const t1 = buffer.kvGet(`${key}:threadId`)!;
    t3.complete(t1, t3.threads.get(t1)!.runs.at(-1)!.runId, "done");
    await bot.step();

    // Send /new with direct mention too (tests wrap-up suppression in silentFeedbackTarget)
    await bot.accept(discord.userSays("/new", { channel: opts.ch, mention: true }));
    await bot.step();
    const wrapMsg = t3.sends().filter((s) => s.threadId === t1).at(-1)!.message!;
    t3.complete(t1, t3.threads.get(t1)!.runs.at(-1)!.runId, "NO_REPLY");
    for (let i = 0; i < 6; i++) { await bot.step(); clock += 1_000; }
    const t2 = buffer.kvGet(`${key}:threadId`)!;
    await bot.accept(discord.userSays("after reset", { channel: opts.ch, mention: !opts.dm }));
    await bot.step();
    const freshMsg = t3.sends().filter((s) => s.threadId === t2)[0].message!;
    const silentNotes = discord.botPosts().filter((m) => m.content === SILENT_NOTE_TEXT);
    return { wrapMsg, freshMsg, silentNotes };
  };

  const thRes = await runScopedNew({
    ch: "200000000000000122", channelName: "bug-thread",
    threadContext: { parentId: "100000000000000122", parentName: "Project Alpha", threadName: "bug-thread", isPrivate: false },
  });
  assert.ok(thRes.wrapMsg.includes("memory/channels/project-alpha/YYYY-MM-DD.md"), thRes.wrapMsg);
  assert.ok(thRes.freshMsg.includes("memory/channels/project-alpha/"), thRes.freshMsg);
  assert.equal(thRes.silentNotes.length, 0, "parameterized wrap-up suppresses silent feedback");

  const dmRes = await runScopedNew({ ch: "300000000000000122", channelName: "dm", dm: true });
  assert.ok(dmRes.wrapMsg.includes("memory/channels/dm/YYYY-MM-DD.md"), dmRes.wrapMsg);
  assert.ok(dmRes.freshMsg.includes("memory/channels/dm/"), dmRes.freshMsg);
  assert.equal(dmRes.silentNotes.length, 0, "DM wrap-up suppresses silent feedback");

  // 5. Schedule handoff on /new sends scoped notesDir into replacement thread
  const wHandoff = world();
  const { t1 } = await toWrapup(wHandoff);
  wHandoff.t3.standingJobs.push({ scheduledTaskId: "job-122", boundThreadId: t1, enabled: true });
  wHandoff.finish(t1, "NO_REPLY");
  await wHandoff.steps(3);
  const t2 = [...wHandoff.t3.threads.keys()].find((id) => id !== t1)!;
  const handoffMsg = wHandoff.sentTo(t2)[0];
  assert.ok(handoffMsg.includes("memory/channels/shell-network/"), handoffMsg);
});
