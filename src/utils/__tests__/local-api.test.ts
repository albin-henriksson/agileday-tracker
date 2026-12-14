import { describe, it, expect } from "vitest";
import { buildTimerSnapshot } from "../local-api";
import type { TimerState } from "../../store/reducer";
import type { Project, Task } from "../../api/types";

const projects: Project[] = [{ id: "p1", name: "Acme", color: "#fff" }];
const tasks: Task[] = [
  { id: "t1", projectId: "p1", name: "Development", billable: true, active: true },
];

function timer(overrides: Partial<TimerState> = {}): TimerState {
  return {
    isRunning: true,
    description: "Fix login",
    projectId: "p1",
    taskId: "t1",
    startTime: "2026-12-14T09:00:00.000Z",
    ...overrides,
  };
}

describe("buildTimerSnapshot", () => {
  it("resolves project and task names for a running timer", () => {
    expect(buildTimerSnapshot(timer(), projects, tasks)).toEqual({
      running: true,
      description: "Fix login",
      projectName: "Acme",
      taskName: "Development",
      startTime: "2026-12-14T09:00:00.000Z",
      startedAtMs: Date.parse("2026-12-14T09:00:00.000Z"),
    });
  });

  it("reports a stopped timer without start time", () => {
    const snap = buildTimerSnapshot(
      timer({ isRunning: false, startTime: null, description: "" }),
      projects,
      tasks
    );
    expect(snap.running).toBe(false);
    expect(snap.startTime).toBeNull();
    expect(snap.startedAtMs).toBeNull();
  });

  it("uses null names when project or task are not loaded", () => {
    const snap = buildTimerSnapshot(timer({ projectId: "unknown", taskId: "x" }), projects, []);
    expect(snap.projectName).toBeNull();
    expect(snap.taskName).toBeNull();
  });

  it("treats a running timer without start time as not running", () => {
    expect(buildTimerSnapshot(timer({ startTime: null }), projects, tasks).running).toBe(false);
  });
});
