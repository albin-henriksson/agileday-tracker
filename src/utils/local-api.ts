import type { Project, Task } from "../api/types";
import type { TimerState } from "../store/reducer";

/** Port of the local API server in the Tauri shell (`src-tauri/src/local_api.rs`). */
export const LOCAL_API_PORT = 19848;
export const LOCAL_API_URL = `http://127.0.0.1:${LOCAL_API_PORT}`;

/** Shape the Rust side expects (`local_api::TimerSnapshot`). */
export interface TimerSnapshot {
  running: boolean;
  description: string;
  projectName: string | null;
  taskName: string | null;
  startTime: string | null;
  startedAtMs: number | null;
}

export function buildTimerSnapshot(
  timer: TimerState,
  projects: Project[],
  tasks: Task[]
): TimerSnapshot {
  const running = timer.isRunning && timer.startTime !== null;
  const startedAtMs = running ? new Date(timer.startTime!).getTime() : NaN;
  return {
    running,
    description: timer.description,
    projectName: projects.find((p) => p.id === timer.projectId)?.name ?? null,
    taskName: tasks.find((t) => t.id === timer.taskId)?.name ?? null,
    startTime: running ? timer.startTime : null,
    startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : null,
  };
}

/** One-time Claude Code setup: MCP server registration. */
export const CLAUDE_MCP_COMMAND = `claude mcp add --transport http --scope user qte-time-tracker ${LOCAL_API_URL}/mcp`;

/** One-time Claude Code setup: hook that tells Claude about the running timer on every prompt. */
export const CLAUDE_HOOK_SETTINGS = JSON.stringify(
  {
    hooks: {
      UserPromptSubmit: [
        {
          hooks: [
            {
              type: "command",
              command: `curl -sf --max-time 1 ${LOCAL_API_URL}/v1/claude/context || true`,
            },
          ],
        },
      ],
    },
  },
  null,
  2
);
