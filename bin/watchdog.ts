#!/usr/bin/env node
// Watchdog process: holds t3's `orchestration:operate` grant for queue recovery (a bridge holds an operate token only
// when explicitly configured with BRIDGE_OPERATE_TOKEN + BRIDGE_APPROVAL_USER_ID for /approve and /deny; see SECURITY.md).
// Runs next to the bridge, shares its buffer DB (bots' thread ids in, notices + action log out) and has no Discord or
// MCP credentials. Config from the environment; secrets from files only.
//   WATCHDOG_DB              the bridge's buffer DB (BRIDGE_DB)
//   WATCHDOG_LOG             event log path (JSONL)
//   WATCHDOG_OPERATE_TOKEN   path of the operate-scoped WS bearer session ({ "token": ... }); watchdog only
//   T1_PUSH_TOKEN            path of the read-only WS session (shell updates and projections)
//   T1_MCP_URL               t3 base URL (only its origin is used)
//   WATCHDOG_TICK_MS         optional, check interval (default 30000; idle fallback every 10 ticks)
import { readFileSync } from "node:fs";
import { openBuffer } from "../lib/buffer.ts";
import { errText, makeLog } from "../lib/log.ts";
import { operateClient } from "../lib/operate.ts";
import { preflight } from "../lib/preflight.ts";
import { shellWatch } from "../lib/shellwatch.ts";
import { makeWatchdog } from "../lib/watchdog-run.ts";
import { threadProjection } from "../lib/vendor/push.mjs";

const need = (k: string): string => { const v = process.env[k]; if (!v) { console.error(`missing ${k}`); process.exit(2); } return v; };
try {
  preflight({ secretFiles: [need("WATCHDOG_OPERATE_TOKEN"), need("T1_PUSH_TOKEN")] });
} catch (e) {
  console.error((e as Error).message);
  process.exit(2);
}
const store = openBuffer(need("WATCHDOG_DB"));
const log = makeLog(need("WATCHDOG_LOG"));
const readToken = need("T1_PUSH_TOKEN");
const origin = new URL(need("T1_MCP_URL")).origin;
const tickMs = Number(process.env.WATCHDOG_TICK_MS ?? 30_000);
const operate = operateClient({ origin, token: (JSON.parse(readFileSync(need("WATCHDOG_OPERATE_TOKEN"), "utf8")) as { token: string }).token, log });

const wd = makeWatchdog({
  readRuns: async (id) => (await threadProjection(log, id, { tokenPath: readToken })).runs,
  resumeQueue: (t, c) => operate.resumeQueue(t, c), store, log,
});
const watch = shellWatch({ origin, tokenPath: readToken, hasThread: wd.hasThread, onChange: wd.onChange, log });
watch.start();
log.emit("watchdog.start", { tickMs });
let stopped = false;
process.on("SIGTERM", () => { stopped = true; });
process.on("SIGINT", () => { stopped = true; });
while (!stopped) {
  try { await wd.tick(); } catch (e) { log.emit("watchdog.tick_error", { error: errText(e) }); }
  await new Promise((r) => setTimeout(r, tickMs));
}
watch.stop();
store.close();
