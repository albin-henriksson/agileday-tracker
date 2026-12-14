import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { AppAction, AppState } from "../store/reducer";
import { loadLocalApiEnabled, saveLocalApiEnabled } from "../store/local-api-store";
import { buildTimerSnapshot } from "../utils/local-api";

export interface LocalApiControls {
  enabled: boolean;
  error: string | null;
  setEnabled: (enabled: boolean) => Promise<void>;
}

/**
 * Bridges app state to the local API server in the Tauri shell, which lets
 * local tools (e.g. Claude Code) read the running timer and set its description.
 * Mounted once, in AppProvider.
 */
export function useLocalApi(
  state: AppState,
  dispatch: React.Dispatch<AppAction>
): LocalApiControls {
  const [enabled, setEnabledState] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isRunningRef = useRef(state.timer.isRunning);
  isRunningRef.current = state.timer.isRunning;

  const apply = useCallback(async (next: boolean) => {
    try {
      await invoke("set_local_api_enabled", { enabled: next });
      setEnabledState(next);
      setError(null);
    } catch (err) {
      setEnabledState(false);
      setError(typeof err === "string" ? err : err instanceof Error ? err.message : String(err));
    }
  }, []);

  // Restore the saved preference on startup.
  useEffect(() => {
    loadLocalApiEnabled()
      .then((saved) => (saved ? apply(true) : undefined))
      .catch(() => {
        // Store read failed — the API stays off
      });
  }, [apply]);

  const setEnabled = useCallback(
    async (next: boolean) => {
      await apply(next);
      await saveLocalApiEnabled(next).catch(() => {});
    },
    [apply]
  );

  // Keep the shell's copy of the timer current.
  const snapshot = buildTimerSnapshot(state.timer, state.projects, state.tasks);
  const snapshotKey = JSON.stringify(snapshot);
  useEffect(() => {
    invoke("update_local_api_timer", { snapshot: JSON.parse(snapshotKey) }).catch(() => {});
  }, [snapshotKey]);

  // Apply description changes coming in through the API.
  useEffect(() => {
    const unlisten = listen<string>("local-api-set-description", (event) => {
      if (!isRunningRef.current) return;
      dispatch({ type: "SET_TIMER", payload: { description: event.payload } });
    });
    return () => {
      unlisten.then((fn) => fn()).catch(() => {});
    };
  }, [dispatch]);

  return { enabled, error, setEnabled };
}
