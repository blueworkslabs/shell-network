// The replacement may receive only this bridge-owned input until it becomes the bound thread.
export interface StandingJob {
  scheduledTaskId: string;
  enabled: boolean;
}

export interface ScheduleHandoff {
  resetId: string;
  oldThread: string;
  newTitle: string;
  replacement?: string;
  notesDir?: string;
  jobs: StandingJob[];
  followup?: { number: number; jobs: StandingJob[] };
}

const SAFE_NOTES_DIR = /^memory\/channels\/[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$|^memory\/channels\/[a-z0-9]$/;

export function handoffInput(conversationKey: string, handoff: ScheduleHandoff) {
  const notesDir = typeof handoff.notesDir === "string" && SAFE_NOTES_DIR.test(handoff.notesDir) ? handoff.notesDir : null;
  const freshLine = notesDir
    ? `[Fresh session: if needed, read the latest 1–2 notes in \`${notesDir}/\` for continuity. The previous session is still draining.]`
    : "[Fresh session: if needed, read the latest 1–2 notes in this channel's daily notes folder for continuity. The previous session is still draining.]";
  return {
    clientRequestId: `bridge-${conversationKey}-schedule-handoff-${handoff.resetId}${handoff.followup ? `-${handoff.followup.number}` : ""}`,
    message: [
      handoff.followup
        ? "[Additional standing jobs were found while the previous session was draining.]"
        : freshLine,
      "Move each standing job below to this thread with schedule_task({ scheduledTaskId, bindToCurrentThread: true }).",
      "Pass only those two arguments. Preserve the schedule and enabled state. Do not run, recreate, or delete any job.",
      JSON.stringify((handoff.followup?.jobs ?? handoff.jobs).map((job) => job.scheduledTaskId)),
      "When finished, reply with exactly NO_REPLY.",
    ].join("\n"),
  };
}
