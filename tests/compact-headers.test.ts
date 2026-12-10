// Compact per-turn bridge headers (#120): node --test tests/compact-headers.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { type Buffer } from "../lib/buffer.ts";
import { makeBot, type ThreadContext } from "../lib/bot.ts";
import { conversationKeyFor } from "../lib/bots.ts";
import { memoryLog } from "../lib/log.ts";
import { fakeDiscord, fakeT3, HUMAN_ID } from "./fakes.ts";
import { openTempBuffer, tempDir } from "./tmp.ts";

const CH = "100000000000000120";
const GEM = "333333333333333333";
const HERMES = "444444444444444444";
const CODEX = "555555555555555555";
const ADVISOR = "666666666666666666";

function world({
  channelName = "shell-network",
  allowedBots = [{ id: HERMES, name: "Hermes" }, { id: CODEX, name: "Codex" }] as { id: string; name: string; talkOnly?: boolean }[],
  threadContext,
}: {
  channelName?: string;
  allowedBots?: { id: string; name: string; talkOnly?: boolean }[];
  threadContext?: ThreadContext;
} = {}) {
  const path = join(tempDir("compact-hdr-"), "buffer.db");
  const key = conversationKeyFor("gem", CH);
  let clock = 1_792_800_000_000;
  const now = () => clock;
  const t3 = fakeT3();
  const discord = fakeDiscord({ channelId: CH, botUserId: GEM, now });
  const log = memoryLog();
  let currentCrew = allowedBots;
  const w = {
    key, t3, discord, log,
    buffer: null as unknown as Buffer,
    bot: null as unknown as ReturnType<typeof makeBot>,
    start(crew = currentCrew) {
      currentCrew = crew;
      w.buffer = openTempBuffer(path, { now });
      w.bot = makeBot({
        name: "Gem", conversationKey: key, channelId: CH, channelName,
        botUserId: GEM, allowedAuthors: [HUMAN_ID], allowedBots: crew,
        projectId: "proj-gem", modelSelection: { instanceId: "g", model: "m" },
        ...(threadContext ? { threadContext } : {}),
        buffer: w.buffer, t3, discord, log, now, session: () => "s1",
      });
      return w;
    },
    restart(crew = currentCrew) { try { w.buffer.close(); } catch {} return w.start(crew); },
    async turn(text: string, reply = "ok"): Promise<string> {
      const before = t3.sends().length;
      await w.bot.accept(discord.userSays(text, { channel: CH }));
      await w.bot.step();
      assert.equal(t3.sends().length, before + 1, "expected one t3 send");
      const sent = t3.sends().at(-1)!.message!;
      const tid = w.buffer.kvGet(`${key}:threadId`)!;
      const run = t3.threads.get(tid)!.runs.at(-1)!;
      t3.complete(tid, run.runId, reply);
      await w.bot.step();
      clock += 1_000;
      return sent;
    },
  };
  w.start();
  w.bot.initWatermark(clock - 60_000);
  return w;
}

test("COMPACT HEADERS (#120): first batch emits full channel hint + single-line Crew; follow-up and restart on same thread use terse tag; crew change re-emits once", async () => {
  const w = world();

  // 1. First batch: full channel hint + compact single-line [Crew: ...]
  const s1 = await w.turn("first turn");
  assert.ok(s1.startsWith(`[Discord channel: #shell-network (id ${CH}); pass this id as \`channel\` to the Discord tools.]\n[Crew: Hermes <@${HERMES}>, Codex <@${CODEX}>]\n`));
  assert.ok(!s1.includes("[To address "), "legacy multi-line address hints are gone");

  // 2. Follow-up batch on same thread: terse single-line tag only
  const s2 = await w.turn("second turn");
  assert.ok(s2.startsWith(`[#shell-network | ${CH}]\n`), `expected terse tag, got: ${s2}`);
  assert.ok(!s2.includes("pass this id as"), "verbose tool hint omitted on follow-up");
  assert.ok(!s2.includes("[Crew:"), "crew list omitted on follow-up");

  // 3. Bridge restart on same thread (even with re-ordered crew): stays on terse tag
  w.restart([{ id: CODEX, name: "Codex" }, { id: HERMES, name: "Hermes" }]);
  const s3 = await w.turn("after restart");
  assert.ok(s3.startsWith(`[#shell-network | ${CH}]\n`));
  assert.ok(!s3.includes("pass this id as"));
  assert.ok(!s3.includes("[Crew:"));

  // 4. Crew list changes across restart (member added): re-emits full hint + updated crew once, then returns to terse tag
  w.restart([{ id: HERMES, name: "Hermes" }, { id: CODEX, name: "Codex" }, { id: ADVISOR, name: "Advisor", talkOnly: true }]);
  const s4 = await w.turn("after crew add");
  assert.ok(s4.startsWith(`[Discord channel: #shell-network (id ${CH}); pass this id as \`channel\` to the Discord tools.]\n[Crew: Hermes <@${HERMES}>, Codex <@${CODEX}>, Advisor <@${ADVISOR}>]\n`));

  const s5 = await w.turn("after crew add follow-up");
  assert.ok(s5.startsWith(`[#shell-network | ${CH}]\n`));
  assert.ok(!s5.includes("[Crew:"));

  // 5. Crew member renamed across restart: re-emits full hint once
  w.restart([{ id: HERMES, name: "Hermes2" }, { id: CODEX, name: "Codex" }, { id: ADVISOR, name: "Advisor", talkOnly: true }]);
  const s6 = await w.turn("after crew rename");
  assert.ok(s6.includes(`[Crew: Hermes2 <@${HERMES}>, Codex <@${CODEX}>, Advisor <@${ADVISOR}>]`));
});

test("COMPACT HEADERS (#120): empty crew omits [Crew:] line; Discord thread context uses full thread hint once then terse thread tag", async () => {
  // Empty crew on regular channel
  const wEmpty = world({ allowedBots: [] });
  const e1 = await wEmpty.turn("solo first");
  assert.ok(e1.startsWith(`[Discord channel: #shell-network (id ${CH}); pass this id as \`channel\` to the Discord tools.]\n[discord:`));
  assert.ok(!e1.includes("[Crew:"), "empty crew omits [Crew:] line");
  const e2 = await wEmpty.turn("solo second");
  assert.ok(e2.startsWith(`[#shell-network | ${CH}]\n[discord:`));

  // Discord thread context
  const wTh = world({
    channelName: "fix-headers",
    threadContext: { parentId: "999", parentName: "shell-network", threadName: "fix-headers", isPrivate: false },
  });
  const t1 = await wTh.turn("thread first");
  assert.ok(t1.includes(`[Discord thread: "fix-headers" in #shell-network (id ${CH}); pass this id as \`channel\` to the Discord tools.]\n[Crew: Hermes <@${HERMES}>, Codex <@${CODEX}>]\n`));
  const t2 = await wTh.turn("thread second");
  assert.ok(t2.startsWith(`[#shell-network / "fix-headers" | ${CH}]\n`));
  assert.ok(!t2.includes("pass this id as"));
  assert.ok(!t2.includes("[Crew:"));
});

test("COMPACT HEADERS (#120): /new (normal and schedule-handoff replacement thread) re-emits full hint once on fresh thread then returns to terse tag", async () => {
  const w = world();
  await w.turn("before /new");
  const t1 = w.buffer.kvGet(`${w.key}:threadId`)!;

  // Normal /new
  await w.bot.accept(w.discord.userSays("/new", { channel: CH, mention: false }));
  await w.bot.step(); // queues wrap-up on t1 (same thread -> terse tag)
  const wrapMsg = w.t3.sends().at(-1)!.message!;
  assert.ok(wrapMsg.startsWith(`[#shell-network | ${CH}]\n`), "wrap-up on old thread uses terse tag");
  w.t3.complete(t1, w.t3.threads.get(t1)!.runs.at(-1)!.runId, "NO_REPLY");
  for (let i = 0; i < 6; i++) await w.bot.step();
  const t2 = w.buffer.kvGet(`${w.key}:threadId`)!;
  assert.notEqual(t2, t1);

  const afterNew1 = await w.turn("first on fresh thread");
  assert.ok(afterNew1.includes(`[Discord channel: #shell-network (id ${CH}); pass this id as \`channel\` to the Discord tools.]\n[Crew: Hermes <@${HERMES}>, Codex <@${CODEX}>]\n`));
  const afterNew2 = await w.turn("second on fresh thread");
  assert.ok(afterNew2.startsWith(`[#shell-network | ${CH}]\n`));
  assert.ok(!afterNew2.includes("[Crew:"));

  // /new with standing job -> schedule-handoff replacement thread
  w.t3.standingJobs = [{ scheduledTaskId: "job-1", boundThreadId: t2, enabled: true }];
  await w.bot.accept(w.discord.userSays("/new", { channel: CH, mention: false }));
  await w.bot.step(); // wrap-up on t2
  w.t3.complete(t2, w.t3.threads.get(t2)!.runs.at(-1)!.runId, "NO_REPLY");
  await w.bot.step(); // launches replacement thread & sends handoff input
  await w.bot.step();
  const t3Id = [...w.t3.threads.keys()].find((id) => id !== t1 && id !== t2)!;
  assert.ok(t3Id, "replacement thread launched");
  // Simulate agent rebinding job to replacement thread and completing handoff run
  w.t3.standingJobs = [{ scheduledTaskId: "job-1", boundThreadId: t3Id, enabled: true }];
  w.t3.complete(t3Id, w.t3.threads.get(t3Id)!.runs.at(-1)!.runId, "NO_REPLY");
  for (let i = 0; i < 6; i++) await w.bot.step();
  assert.equal(w.buffer.kvGet(`${w.key}:threadId`), t3Id, "switched to replacement thread");

  const afterHandoff1 = await w.turn("first on handoff thread");
  assert.ok(afterHandoff1.includes(`[Discord channel: #shell-network (id ${CH}); pass this id as \`channel\` to the Discord tools.]\n[Crew: Hermes <@${HERMES}>, Codex <@${CODEX}>]\n`));
  const afterHandoff2 = await w.turn("second on handoff thread");
  assert.ok(afterHandoff2.startsWith(`[#shell-network | ${CH}]\n`));
  assert.ok(!afterHandoff2.includes("[Crew:"));
});
