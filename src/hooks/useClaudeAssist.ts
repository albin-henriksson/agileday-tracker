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
  appendToDescription,
  applyAdditions,
  descriptionItems,
  draftsFromSuggestions,
  pendingChanges,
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
  type Drafts,
  type EntryDraft,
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

export type ReviewStatus = "idle" | "running" | "ready" | "error" | "applying" | "applied";

/**
 * The "complement today / this week" review. Lives in the hook (not the
 * modal) so closing the modal neither stops the run nor loses the edits.
 */
export interface ReviewState {
  status: ReviewStatus;
  scope: EntriesScope;
  startedAt: number | null;
  run: EntriesRun | null;
  /** The user's edited version of each suggestion, by entry id */
  drafts: Drafts;
  error: string | null;
  applied: { entries: number; lines: number; failed: number } | null;
}

const IDLE_REVIEW: ReviewState = {
  status: "idle",
  scope: "day",
  startedAt: null,
  run: null,
  drafts: {},
  error: null,
  applied: null,
};

export interface ClaudeAssistControls {
  settings: ClaudeAssistSettings;
  updateSettings: (patch: Partial<ClaudeAssistSettings>) => Promise<void>;
  install: InstallStatus;
  checkInstall: (refresh?: boolean) => Promise<void>;
  busy: RunInfo["kind"] | null;
  /** When the current run started (ms) */
  busySince: number | null;
  /** Stop the run in progress */
  cancelRun: () => void;
  lastRun: RunInfo | null;
  /** Pending suggestion for the running timer */
  timerSuggestion: TimerSuggestion | null;
  /** When the next automatic timer run is due (ms), if scheduled */
  nextTimerRunAt: number | null;
  suggestForTimer: () => Promise<void>;
  /** Append `addition` (the suggestion, possibly edited) to the timer description */
  acceptTimerSuggestion: (addition: string) => void;
  dismissTimerSuggestion: () => void;
  review: ReviewState;
  setReviewScope: (scope: EntriesScope) => void;
  startReview: (scope: EntriesScope) => Promise<void>;
  updateDraft: (entryId: string, patch: Partial<Omit<EntryDraft, "entryId">>) => void;
  selectAllDrafts: (selected: boolean) => void;
  applyReview: () => Promise<void>;
  resetReview: () => void;
  allowTool: (name: string) => Promise<void>;
}

const CANCELLED = "Cancelled";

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
  const [busy, setBusyState] = useState<RunInfo["kind"] | null>(null);
  const [busySince, setBusySince] = useState<number | null>(null);
  const [review, setReview] = useState<ReviewState>(IDLE_REVIEW);
  const cancelledRef = useRef(false);
  const [lastRun, setLastRun] = useState<RunInfo | null>(null);
  const [timerSuggestion, setTimerSuggestion] = useState<TimerSuggestion | null>(null);
  const [schedule, setSchedule] = useState<TimerSchedule | null>(null);
  const [now, setNow] = useState(Date.now());

  const stateRef = useRef(state);
  stateRef.current = state;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const reviewRef = useRef(review);
  reviewRef.current = review;

  const setBusy = useCallback((kind: RunInfo["kind"] | null) => {
    busyRef.current = kind;
    setBusyState(kind);
    setBusySince(kind ? Date.now() : null);
    if (kind) cancelledRef.current = false;
  }, []);

  const cancelRun = useCallback(() => {
    if (!busyRef.current) return;
    cancelledRef.current = true;
    invoke("cancel_claude").catch(() => {});
  }, []);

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
      if (cancelledRef.current) throw new Error(CANCELLED);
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
            ? "Suggested an addition"
            : "Nothing new to add",
      });
    } catch (err) {
      const cancelled = cancelledRef.current || errorMessage(err) === CANCELLED;
      // A cancelled run isn't "empty": keep the backoff where it was
      found = cancelled;
      setLastRun({
        kind: "timer",
        at,
        costUsd: null,
        error: cancelled ? null : errorMessage(err),
        deniedTools: [],
        summary: cancelled ? "Cancelled" : "Failed",
      });
    } finally {
      setBusy(null);
      setSchedule((prev) =>
        prev && prev.startTime === startTime
          ? { ...prev, lastRunAt: at, consecutiveEmpty: found ? 0 : prev.consecutiveEmpty + 1 }
          : prev
      );
    }
  }, [runClaude, schedule, settings.customInstructions, setBusy]);

  const acceptTimerSuggestion = useCallback(
    (addition: string) => {
      const { timer } = stateRef.current;
      if (!timer.isRunning) return;
      const description = appendToDescription(timer.description, addition);
      if (description !== timer.description) {
        dispatch({ type: "SET_TIMER", payload: { description } });
      }
      setTimerSuggestion(null);
    },
    [dispatch]
  );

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

  /** Fetch the editable entries in scope, with names Claude can match on. */
  const loadEntries = useCallback(
    async (scope: EntriesScope) => {
      const s = stateRef.current;
      if (!api || !s.employee) throw new Error("Not signed in");
      const today = new Date();
      const to = fmtDate(today);
      const from = scope === "day" ? to : fmtDate(getWeekStart(today));
      const fresh = await api.getTimeEntries(s.employee.id, from, to);
      const editable = selectEditableEntries(fresh, s.projects, from, to);
      const projectIds = [...new Set(editable.map((e) => e.projectId))];
      const taskLists = await Promise.all(projectIds.map((id) => api.getTasks(id).catch(() => [])));
      const taskName = new Map(taskLists.flat().map((t) => [t.id, t.name]));
      const projectById = new Map(s.projects.map((p) => [p.id, p]));
      const entries: PromptEntry[] = editable
        .map((e) => ({
          id: e.id,
          date: e.date,
          customerName: projectById.get(e.projectId)?.customerName ?? null,
          projectName: projectById.get(e.projectId)?.name ?? e.projectName ?? "unknown",
          taskName: e.taskId ? (taskName.get(e.taskId) ?? null) : null,
          minutes: e.minutes,
          description: e.description,
        }))
        .sort((x, y) => x.date.localeCompare(y.date));
      return { from, to, entries };
    },
    [api]
  );

  const setReviewScope = useCallback((scope: EntriesScope) => {
    setReview((prev) => (prev.status === "running" ? prev : { ...IDLE_REVIEW, scope }));
  }, []);

  const startReview = useCallback(
    async (scope: EntriesScope) => {
      if (busyRef.current) return;
      const startedAt = Date.now();
      setBusy(scope);
      setReview({ ...IDLE_REVIEW, scope, status: "running", startedAt });
      const fail = (error: string | null) => {
        setReview((prev) =>
          prev.startedAt === startedAt
            ? error
              ? { ...prev, status: "error", error }
              : { ...IDLE_REVIEW, scope }
            : prev
        );
      };
      try {
        const { from, to, entries } = await loadEntries(scope);
        if (cancelledRef.current) throw new Error(CANCELLED);
        let suggestions: EntrySuggestion[] = [];
        if (entries.length > 0) {
          const label = scope === "day" ? `today (${to})` : `this week (${from} to ${to})`;
          const out = await runClaude(
            scope,
            buildEntriesPrompt(entries, label, settingsRef.current.customInstructions),
            ENTRIES_SCHEMA,
            ENTRIES_BUDGET_USD[scope]
          );
          if (cancelledRef.current) throw new Error(CANCELLED);
          setLastRun({
            kind: scope,
            at: startedAt,
            costUsd: out.costUsd,
            error: out.error,
            deniedTools: out.deniedTools,
            summary: out.isError ? "Failed" : "",
          });
          if (out.isError) {
            fail(out.error ?? "Claude run failed");
            return;
          }
          suggestions = parseEntriesResult(out.structured, entries);
        }
        const summary =
          entries.length === 0
            ? "No editable entries"
            : `Suggested additions for ${suggestions.length} of ${entries.length} entries`;
        setLastRun((prev) =>
          prev && prev.at === startedAt
            ? { ...prev, summary }
            : { kind: scope, at: startedAt, costUsd: null, error: null, deniedTools: [], summary }
        );
        setReview((prev) =>
          prev.startedAt === startedAt
            ? {
                ...prev,
                status: "ready",
                run: { scope, from, to, entries, suggestions },
                drafts: draftsFromSuggestions(suggestions),
              }
            : prev
        );
      } catch (err) {
        const cancelled = cancelledRef.current || errorMessage(err) === CANCELLED;
        setLastRun({
          kind: scope,
          at: startedAt,
          costUsd: null,
          error: cancelled ? null : errorMessage(err),
          deniedTools: [],
          summary: cancelled ? "Cancelled" : "Failed",
        });
        fail(cancelled ? null : errorMessage(err));
      } finally {
        setBusy(null);
      }
    },
    [loadEntries, runClaude, setBusy]
  );

  const updateDraft = useCallback(
    (entryId: string, patch: Partial<Omit<EntryDraft, "entryId">>) => {
      setReview((prev) => {
        const draft = prev.drafts[entryId];
        if (!draft || prev.status !== "ready") return prev;
        return { ...prev, drafts: { ...prev.drafts, [entryId]: { ...draft, ...patch } } };
      });
    },
    []
  );

  const selectAllDrafts = useCallback((selected: boolean) => {
    setReview((prev) =>
      prev.status === "ready"
        ? {
            ...prev,
            drafts: Object.fromEntries(
              Object.entries(prev.drafts).map(([id, d]) => [id, { ...d, selected }])
            ),
          }
        : prev
    );
  }, []);

  const applyReview = useCallback(async () => {
    const current = reviewRef.current;
    const s = stateRef.current;
    if (current.status !== "ready" || !current.run || !api || !s.employee) return;
    const { run, drafts } = current;
    const changes = pendingChanges(drafts, run.entries);
    if (changes.length === 0) return;
    setReview((prev) => ({ ...prev, status: "applying", error: null }));
    try {
      // Re-read so edits made since the run aren't overwritten; only add lines
      const fresh = await api.getTimeEntries(s.employee.id, run.from, run.to);
      const byId = new Map<string, TimeEntry>(fresh.map((e) => [e.id, e]));
      let entries = 0;
      let lines = 0;
      let failed = 0;
      for (const change of changes) {
        const entry = byId.get(change.entryId);
        if (!entry || entry.status === "SUBMITTED" || entry.status === "APPROVED") {
          failed++;
          continue;
        }
        const description = applyAdditions(entry.description, change.add);
        if (description === entry.description) continue;
        try {
          await api.updateTimeEntry(s.employee.id, entry.id, { description });
          entries++;
          lines +=
            descriptionItems(description).length - descriptionItems(entry.description).length;
        } catch {
          failed++;
        }
      }
      if (entries > 0) resync();
      setReview((prev) => ({ ...prev, status: "applied", applied: { entries, lines, failed } }));
    } catch (err) {
      setReview((prev) => ({ ...prev, status: "ready", error: errorMessage(err) }));
    }
  }, [api, resync]);

  const resetReview = useCallback(() => {
    setReview((prev) => (prev.status === "running" ? prev : { ...IDLE_REVIEW, scope: prev.scope }));
  }, []);

  return {
    settings,
    updateSettings,
    install,
    checkInstall,
    busy,
    busySince,
    cancelRun,
    lastRun,
    timerSuggestion,
    nextTimerRunAt: nextRun,
    suggestForTimer,
    acceptTimerSuggestion,
    dismissTimerSuggestion,
    review,
    setReviewScope,
    startReview,
    updateDraft,
    selectAllDrafts,
    applyReview,
    resetReview,
    allowTool,
  };
}
