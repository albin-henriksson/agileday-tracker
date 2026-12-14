import { describe, it, expect } from "vitest";
import { buildTimerSnapshot } from "../local-api";
import type { TimerState } from "../../store/reducer";
import type { Project, Task } from "../../api/types";

const projects: Project[] = [{ id: "p1", name: "DHL - PIL", customerName: "DHL", color: "#fff" }];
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
  it("resolves customer, project and task for a running timer", () => {
    const start = new Date("2026-12-14T09:05:00.000Z");
    const local = `${String(start.getHours()).padStart(2, "0")}:${String(start.getMinutes()).padStart(2, "0")}`;
    expect(buildTimerSnapshot(timer({ startTime: start.toISOString() }), projects, tasks)).toEqual({
      running: true,
      description: "Fix login",
      customerName: "DHL",
      projectName: "DHL - PIL",
      taskName: "Development",
      startTime: "2026-12-14T09:05:00.000Z",
      startTimeLocal: local,
      startedAtMs: start.getTime(),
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
    expect(snap.startTimeLocal).toBeNull();
  });

  it("uses null names when project or task are not loaded", () => {
    const snap = buildTimerSnapshot(timer({ projectId: "unknown", taskId: "x" }), projects, []);
    expect(snap.customerName).toBeNull();
    expect(snap.projectName).toBeNull();
    expect(snap.taskName).toBeNull();
  });

  it("treats a running timer without start time as not running", () => {
    expect(buildTimerSnapshot(timer({ startTime: null }), projects, tasks).running).toBe(false);
  });
});
