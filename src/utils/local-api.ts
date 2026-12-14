import type { Project, Task } from "../api/types";
import type { TimerState } from "../store/reducer";

/** Port of the local API server in the Tauri shell (`src-tauri/src/local_api.rs`). */
export const LOCAL_API_PORT = 19848;
export const LOCAL_API_URL = `http://127.0.0.1:${LOCAL_API_PORT}`;

/** Shape the Rust side expects (`local_api::TimerSnapshot`). */
export interface TimerSnapshot {
  running: boolean;
  description: string;
  customerName: string | null;
  projectName: string | null;
  taskName: string | null;
  startTime: string | null;
  /** Local wall-clock start time ("09:12"), for text shown to Claude */
  startTimeLocal: string | null;
  startedAtMs: number | null;
}

export function buildTimerSnapshot(
  timer: TimerState,
  projects: Project[],
  tasks: Task[]
): TimerSnapshot {
  const running = timer.isRunning && timer.startTime !== null;
  const start = running ? new Date(timer.startTime!) : null;
  const validStart = start !== null && Number.isFinite(start.getTime()) ? start : null;
  const project = projects.find((p) => p.id === timer.projectId);
  return {
    running,
    description: timer.description,
    customerName: project?.customerName ?? null,
    projectName: project?.name ?? null,
    taskName: tasks.find((t) => t.id === timer.taskId)?.name ?? null,
    startTime: running ? timer.startTime : null,
    startTimeLocal: validStart
      ? `${String(validStart.getHours()).padStart(2, "0")}:${String(validStart.getMinutes()).padStart(2, "0")}`
      : null,
    startedAtMs: validStart ? validStart.getTime() : null,
  };
}

/** One-time Claude Code setup: MCP server registration. */
export const CLAUDE_MCP_COMMAND = `claude mcp add --transport http --scope user qte-time-tracker ${LOCAL_API_URL}/mcp`;

/**
 * One-time Claude Code setup: hook that tells Claude about the running timer.
 * It posts the hook input (for the session id) so the app can throttle it to
 * once per 30 minutes per session; most prompts get no added context.
 */
export const CLAUDE_HOOK_SETTINGS = JSON.stringify(
  {
    hooks: {
      UserPromptSubmit: [
        {
          hooks: [
            {
              type: "command",
              command: `curl -sf --max-time 1 -H 'Content-Type: application/json' --data-binary @- ${LOCAL_API_URL}/v1/claude/context || true`,
            },
          ],
        },
      ],
    },
  },
  null,
  2
);
