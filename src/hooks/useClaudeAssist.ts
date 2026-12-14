import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ApiProvider } from "../api/provider";
import type { TimeEntry } from "../api/types";
import type { AppAction, AppState } from "../store/reducer";
import { loadAssistSettings, saveAssistSettings } from "../store/claude-assist-store";
import {
  DEFAULT_ASSIST_SETTINGS,
  ENTRIES_BUDGET_USD,
  ENTRIES_SCHEMA,
  RUN_TIMEOUT_SECS,
  TIMER_BUDGET_USD,
  TIMER_SCHEMA,
  allowedTools,
  applyAdditions,
  buildEntriesPrompt,
  buildTimerPrompt,
  formatLocalDateTime,
  formatLocalTime,
  nextTimerRunAt,
  parseEntriesResult,
  parseRunOutput,
  parseTimerResult,
  selectEditableEntries,
  type ClaudeAssistSettings,
  type EntriesScope,
  type EntrySuggestion,
  type PromptEntry,
  type TimerSuggestion,
} from "../utils/claude-assist";
import { fmtDate, getWeekStart } from "../utils/week";

export type InstallStatus =
  | { state: "unknown" | "checking" }
  | { state: "found"; version: string; path: string }
  | { state: "missing"; error: string };

export interface RunInfo {
  kind: "timer" | EntriesScope;
  at: number;
  costUsd: number | null;
  error: string | null;
  /** Tools Claude tried to use but weren't allowed */
  deniedTools: string[];
  /** Short human summary, e.g. "Suggested a new description" */
  summary: string;
}

export interface EntriesRun {
  scope: EntriesScope;
  from: string;
  to: string;
  entries: PromptEntry[];
  suggestions: EntrySuggestion[];
}

export interface ClaudeAssistControls {
  settings: ClaudeAssistSettings;
  updateSettings: (patch: Partial<ClaudeAssistSettings>) => Promise<void>;
  install: InstallStatus;
  checkInstall: (refresh?: boolean) => Promise<void>;
  busy: RunInfo["kind"] | null;
  lastRun: RunInfo | null;
  /** Pending suggestion for the running timer */
  timerSuggestion: TimerSuggestion | null;
  /** When the next automatic timer run is due (ms), if scheduled */
  nextTimerRunAt: number | null;
  suggestForTimer: () => Promise<void>;
  acceptTimerSuggestion: () => void;
  dismissTimerSuggestion: () => void;
  runEntries: (scope: EntriesScope) => Promise<EntriesRun>;
  applyEntrySuggestions: (
    run: EntriesRun,
    selected: EntrySuggestion[]
  ) => Promise<{ applied: number; failed: string[] }>;
  allowTool: (name: string) => Promise<void>;
}

function errorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Per-timer schedule bookkeeping, reset when a new timer starts. */
interface TimerSchedule {
  startTime: string;
  lastRunAt: number | null;
  consecutiveEmpty: number;
}

/**
 * The Claude assistant: runs Claude Code in the background to suggest the
 * running timer's description on a schedule, and to complement today's or this
 * week's entries on request. Mounted once, in AppProvider.
 */
export function useClaudeAssist(
  state: AppState,
  dispatch: React.Dispatch<AppAction>,
  api: ApiProvider | null,
  resync: () => void
): ClaudeAssistControls {
  const [settings, setSettings] = useState<ClaudeAssistSettings>(DEFAULT_ASSIST_SETTINGS);
  const [install, setInstall] = useState<InstallStatus>({ state: "unknown" });
  const [busy, setBusy] = useState<RunInfo["kind"] | null>(null);
  const [lastRun, setLastRun] = useState<RunInfo | null>(null);
  const [timerSuggestion, setTimerSuggestion] = useState<TimerSuggestion | null>(null);
  const [schedule, setSchedule] = useState<TimerSchedule | null>(null);
  const [now, setNow] = useState(Date.now());

  const stateRef = useRef(state);
  stateRef.current = state;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  // --- settings -----------------------------------------------------------

  useEffect(() => {
    loadAssistSettings()
      .then(setSettings)
      .catch(() => {
        // Store read failed — defaults (everything off)
      });
  }, []);

  useEffect(() => {
    invoke("set_claude_instructions", { instructions: settings.customInstructions }).catch(
      () => {}
    );
  }, [settings.customInstructions]);

  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const updateSettings = useCallback(async (patch: Partial<ClaudeAssistSettings>) => {
    const next = { ...settingsRef.current, ...patch };
    settingsRef.current = next;
    setSettings(next);
    await saveAssistSettings(next).catch(() => {});
  }, []);

  const allowTool = useCallback(
    async (name: string) => {
      if (settings.extraAllowedTools.includes(name)) return;
      await updateSettings({ extraAllowedTools: [...settings.extraAllowedTools, name] });
      setLastRun((prev) =>
        prev ? { ...prev, deniedTools: prev.deniedTools.filter((t) => t !== name) } : prev
      );
    },
    [settings.extraAllowedTools, updateSettings]
  );

  // --- install check --------------------------------------------------------

  const checkInstall = useCallback(async (refresh = false) => {
    setInstall({ state: "checking" });
    try {
      const status = await invoke<{ path: string; version: string }>("claude_status", {
        refresh,
      });
      setInstall({ state: "found", ...status });
    } catch (err) {
      setInstall({ state: "missing", error: errorMessage(err) });
    }
  }, []);

  // Only look for Claude Code once the assistant is used
  useEffect(() => {
    if (settings.autoTimer && install.state === "unknown") void checkInstall();
  }, [settings.autoTimer, install.state, checkInstall]);

  // --- running Claude --------------------------------------------------------

  const runClaude = useCallback(
    async (kind: RunInfo["kind"], prompt: string, schema: object, budget: number) => {
      const raw = await invoke<string>("run_claude", {
        request: {
          prompt,
          jsonSchema: JSON.stringify(schema),
          model: settings.model,
          allowedTools: allowedTools(settings),
          maxBudgetUsd: budget,
          timeoutSecs: kind === "timer" ? RUN_TIMEOUT_SECS.timer : RUN_TIMEOUT_SECS[kind],
        },
      });
      return parseRunOutput(raw);
    },
    [settings]
  );

  // --- timer -----------------------------------------------------------------

  const timerStart = state.timer.isRunning ? state.timer.startTime : null;

  // New timer → fresh schedule, drop the old suggestion
  useEffect(() => {
    setTimerSuggestion(null);
    setSchedule(
      timerStart ? { startTime: timerStart, lastRunAt: null, consecutiveEmpty: 0 } : null
    );
  }, [timerStart]);

  const suggestForTimer = useCallback(async () => {
    const s = stateRef.current;
    const { timer } = s;
    if (!timer.isRunning || !timer.startTime || busyRef.current) return;
    const startTime = timer.startTime;
    const project = s.projects.find((p) => p.id === timer.projectId);
    const task = s.tasks.find((t) => t.id === timer.taskId);
    const previous =
      schedule?.startTime === startTime && schedule.lastRunAt
        ? formatLocalTime(new Date(schedule.lastRunAt))
        : null;
    const prompt = buildTimerPrompt(
      {
        customerName: project?.customerName ?? null,
        projectName: project?.name ?? null,
        taskName: task?.name ?? null,
        description: timer.description,
        startTime,
        startTimeLocal: formatLocalTime(new Date(startTime)),
        nowLocal: formatLocalDateTime(new Date()),
        previousRunLocal: previous,
      },
      settings.customInstructions
    );

    setBusy("timer");
    const at = Date.now();
    let found = false;
    try {
      const out = await runClaude("timer", prompt, TIMER_SCHEMA, TIMER_BUDGET_USD);
      const current = stateRef.current.timer;
      const stillSameTimer = current.isRunning && current.startTime === startTime;
      const suggestion =
        !out.isError && stillSameTimer
          ? parseTimerResult(out.structured, current.description)
          : null;
      found = suggestion !== null;
      if (suggestion) setTimerSuggestion(suggestion);
      setLastRun({
        kind: "timer",
        at,
        costUsd: out.costUsd,
        error: out.error,
        deniedTools: out.deniedTools,
        summary: out.isError
          ? "Failed"
          : suggestion
            ? "Suggested a new description"
            : "Nothing new to add",
      });
    } catch (err) {
      setLastRun({
        kind: "timer",
        at,
        costUsd: null,
        error: errorMessage(err),
        deniedTools: [],
        summary: "Failed",
      });
    } finally {
      setBusy(null);
      setSchedule((prev) =>
        prev && prev.startTime === startTime
          ? { ...prev, lastRunAt: at, consecutiveEmpty: found ? 0 : prev.consecutiveEmpty + 1 }
          : prev
      );
    }
  }, [runClaude, schedule, settings.customInstructions]);

  const acceptTimerSuggestion = useCallback(() => {
    if (!timerSuggestion || !stateRef.current.timer.isRunning) return;
    dispatch({ type: "SET_TIMER", payload: { description: timerSuggestion.description } });
    setTimerSuggestion(null);
  }, [dispatch, timerSuggestion]);

  const dismissTimerSuggestion = useCallback(() => setTimerSuggestion(null), []);

  // Scheduler: check every 30 s whether an automatic run is due.
  const nextRun =
    settings.autoTimer && schedule && install.state === "found"
      ? nextTimerRunAt(
          new Date(schedule.startTime).getTime(),
          settings.intervalMinutes,
          schedule.lastRunAt,
          schedule.consecutiveEmpty
        )
      : null;

  useEffect(() => {
    if (nextRun === null) return;
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [nextRun]);

  useEffect(() => {
    if (nextRun === null || now < nextRun) return;
    // Don't pile up: wait until the pending suggestion is accepted or dismissed
    if (busy || timerSuggestion) return;
    void suggestForTimer();
  }, [now, nextRun, busy, timerSuggestion, suggestForTimer]);

  // --- today / this week ---------------------------------------------------

  const runEntries = useCallback(
    async (scope: EntriesScope): Promise<EntriesRun> => {
      const s = stateRef.current;
      if (!api || !s.employee) throw new Error("Not signed in");
      if (busyRef.current) throw new Error("Claude is already working on something");
      const today = new Date();
      const to = fmtDate(today);
      const from = scope === "day" ? to : fmtDate(getWeekStart(today));

      setBusy(scope);
      const at = Date.now();
      try {
        const fresh = await api.getTimeEntries(s.employee.id, from, to);
        const editable = selectEditableEntries(fresh, s.projects, from, to);
        const projectIds = [...new Set(editable.map((e) => e.projectId))];
        const taskLists = await Promise.all(
          projectIds.map((id) => api.getTasks(id).catch(() => []))
        );
        const taskName = new Map(taskLists.flat().map((t) => [t.id, t.name]));
        const projectById = new Map(s.projects.map((p) => [p.id, p]));
        const entries: PromptEntry[] = editable.map((e) => ({
          id: e.id,
          date: e.date,
          customerName: projectById.get(e.projectId)?.customerName ?? null,
          projectName: projectById.get(e.projectId)?.name ?? e.projectName ?? "unknown",
          taskName: e.taskId ? (taskName.get(e.taskId) ?? null) : null,
          minutes: e.minutes,
          description: e.description,
        }));
        if (entries.length === 0) {
          setLastRun({
            kind: scope,
            at,
            costUsd: null,
            error: null,
            deniedTools: [],
            summary: "No editable entries",
          });
          return { scope, from, to, entries, suggestions: [] };
        }

        const label = scope === "day" ? `today (${to})` : `this week (${from} to ${to})`;
        const out = await runClaude(
          scope,
          buildEntriesPrompt(entries, label, settings.customInstructions),
          ENTRIES_SCHEMA,
          ENTRIES_BUDGET_USD[scope]
        );
        const suggestions = out.isError ? [] : parseEntriesResult(out.structured, entries);
        setLastRun({
          kind: scope,
          at,
          costUsd: out.costUsd,
          error: out.error,
          deniedTools: out.deniedTools,
          summary: out.isError
            ? "Failed"
            : `${suggestions.length} of ${entries.length} entries to complement`,
        });
        if (out.isError) throw new Error(out.error ?? "Claude run failed");
        return { scope, from, to, entries, suggestions };
      } catch (err) {
        setLastRun((prev) =>
          prev && prev.at === at
            ? prev
            : {
                kind: scope,
                at,
                costUsd: null,
                error: errorMessage(err),
                deniedTools: [],
                summary: "Failed",
              }
        );
        throw err;
      } finally {
        setBusy(null);
      }
    },
    [api, runClaude, settings.customInstructions]
  );

  const applyEntrySuggestions = useCallback(
    async (run: EntriesRun, selected: EntrySuggestion[]) => {
      const s = stateRef.current;
      if (!api || !s.employee) throw new Error("Not signed in");
      // Re-read so edits made since the run aren't overwritten
      const fresh = await api.getTimeEntries(s.employee.id, run.from, run.to);
      const byId = new Map<string, TimeEntry>(fresh.map((e) => [e.id, e]));
      let applied = 0;
      const failed: string[] = [];
      for (const suggestion of selected) {
        const current = byId.get(suggestion.entryId);
        if (!current || current.status === "SUBMITTED" || current.status === "APPROVED") {
          failed.push(suggestion.entryId);
          continue;
        }
        const description = applyAdditions(current.description, suggestion.add);
        if (description === current.description) continue;
        try {
          await api.updateTimeEntry(s.employee.id, current.id, { description });
          applied++;
        } catch {
          failed.push(suggestion.entryId);
        }
      }
      if (applied > 0) resync();
      return { applied, failed };
    },
    [api, resync]
  );

  return {
    settings,
    updateSettings,
    install,
    checkInstall,
    busy,
    lastRun,
    timerSuggestion,
    nextTimerRunAt: nextRun,
    suggestForTimer,
    acceptTimerSuggestion,
    dismissTimerSuggestion,
    runEntries,
    applyEntrySuggestions,
    allowTool,
  };
}
