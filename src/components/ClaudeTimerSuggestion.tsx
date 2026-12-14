import { useState } from "react";
import { useApp } from "../store/context";
import { ClaudeIcon, Spinner } from "./ClaudeIcon";

/** Claude's suggested description for the running timer, shown under the timer. */
export function ClaudeTimerSuggestion() {
  const { claude, state } = useApp();
  const [dismissedErrorAt, setDismissedErrorAt] = useState<number | null>(null);

  if (!state.timer.isRunning) return null;

  if (claude.busy === "timer") {
    return (
      <div className="flex items-center gap-2 px-4 py-1.5 text-xs text-primary bg-primary/5">
        <Spinner />
        <span>Claude is checking meetings and tasks…</span>
      </div>
    );
  }

  const suggestion = claude.timerSuggestion;
  if (suggestion) {
    return (
      <div className="px-4 py-2 bg-primary/5 border-t border-primary/10 space-y-1.5">
        <div className="flex items-start gap-2">
          <ClaudeIcon className="w-3.5 h-3.5 text-primary shrink-0 mt-0.5" />
          <div className="flex-1 min-w-0">
            <div className="text-[10px] font-semibold text-primary uppercase tracking-wide">
              Claude suggests
            </div>
            <div className="text-sm text-text break-words">{suggestion.description}</div>
            {suggestion.sources.length > 0 && (
              <div
                className="text-[10px] text-text-muted mt-0.5 truncate"
                title={suggestion.sources.join("\n")}
              >
                From: {suggestion.sources.join(" · ")}
              </div>
            )}
          </div>
        </div>
        <div className="flex gap-2 pl-5">
          <button
            onClick={claude.acceptTimerSuggestion}
            className="px-3 py-1 text-xs font-medium text-white bg-primary rounded-lg hover:bg-primary-dark transition-colors"
          >
            Use
          </button>
          <button
            onClick={claude.dismissTimerSuggestion}
            className="px-3 py-1 text-xs font-medium text-text-muted bg-bg rounded-lg hover:bg-border transition-colors"
          >
            Dismiss
          </button>
        </div>
      </div>
    );
  }

  const run = claude.lastRun;
  if (run?.kind === "timer" && run.error && run.at !== dismissedErrorAt) {
    return (
      <div className="flex items-center gap-2 px-4 py-1.5 text-xs text-danger bg-danger/5">
        <span className="flex-1 truncate" title={run.error}>
          Claude couldn&apos;t describe the timer: {run.error}
        </span>
        <button onClick={() => setDismissedErrorAt(run.at)} className="hover:text-danger/70">
          ✕
        </button>
      </div>
    );
  }

  return null;
}
