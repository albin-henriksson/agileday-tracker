import { useEffect, useRef, useState } from "react";
import { useApp } from "../store/context";
import { AutoGrowTextarea } from "./AutoGrowTextarea";
import { ClaudeIcon, SourceChips, Spinner, useElapsedLabel } from "./ClaudeIcon";

/**
 * Under the running timer: Claude's progress, then what it suggests adding to
 * the description. The suggestion is editable; Enter adds it, Esc dismisses.
 */
export function ClaudeTimerSuggestion() {
  const { claude, state } = useApp();
  const [dismissedErrorAt, setDismissedErrorAt] = useState<number | null>(null);
  const elapsed = useElapsedLabel(claude.busy === "timer" ? claude.busySince : null);

  if (!state.timer.isRunning) return null;

  if (claude.busy === "timer") {
    return (
      <div className="flex items-center gap-2 mx-3 mb-1 px-3 py-1.5 rounded-lg text-xs text-primary bg-primary/5 motion-safe:animate-slide-down">
        <Spinner />
        <span className="flex-1">Checking meetings and tasks…</span>
        <span className="tabular-nums text-primary/60">{elapsed}</span>
        <button
          onClick={claude.cancelRun}
          className="px-1.5 py-0.5 rounded-md text-primary/70 hover:text-primary hover:bg-primary/10 transition-colors"
        >
          Cancel
        </button>
      </div>
    );
  }

  const suggestion = claude.timerSuggestion;
  if (suggestion) {
    // Keyed so the draft resets when a new suggestion arrives
    return (
      <SuggestionCard
        key={suggestion.addition}
        current={state.timer.description}
        addition={suggestion.addition}
        sources={suggestion.sources}
        onAccept={claude.acceptTimerSuggestion}
        onDismiss={claude.dismissTimerSuggestion}
      />
    );
  }

  const run = claude.lastRun;
  if (run?.kind === "timer" && run.error && run.at !== dismissedErrorAt) {
    return (
      <div className="flex items-center gap-2 mx-3 mb-1 px-3 py-1.5 rounded-lg text-xs text-danger bg-danger/5 motion-safe:animate-slide-down">
        <span className="flex-1 truncate" title={run.error}>
          Claude couldn&apos;t check: {run.error}
        </span>
        <button
          onClick={() => setDismissedErrorAt(run.at)}
          className="hover:text-danger/70"
          title="Dismiss"
        >
          ✕
        </button>
      </div>
    );
  }

  return null;
}

interface SuggestionCardProps {
  current: string;
  addition: string;
  sources: string[];
  onAccept: (addition: string) => void;
  onDismiss: () => void;
}

function SuggestionCard({ current, addition, sources, onAccept, onDismiss }: SuggestionCardProps) {
  const [draft, setDraft] = useState(addition);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const empty = draft.trim() === "";

  // Ready to tweak: focus with the caret at the end, unless the user is typing
  // somewhere else (automatic runs finish in the background)
  useEffect(() => {
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  return (
    <div className="mx-3 mb-1 p-2.5 rounded-xl bg-white border border-primary/20 shadow-sm space-y-2 motion-safe:animate-pop-in">
      <div className="flex items-center gap-1.5">
        <ClaudeIcon className="w-3.5 h-3.5 text-primary" />
        <span className="text-[10px] font-semibold text-primary uppercase tracking-wide flex-1">
          Add to description
        </span>
        <span className="text-[10px] text-text-muted">↵ add · esc dismiss</span>
      </div>
      {current.trim() && (
        <div className="text-xs text-text-muted truncate" title={current}>
          {current}
        </div>
      )}
      <div className="flex gap-1.5">
        <span className="text-emerald-600 text-sm font-medium select-none self-start mt-1">+</span>
        <AutoGrowTextarea
          ref={inputRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              // One line: Enter never adds a newline
              e.preventDefault();
              if (!empty) onAccept(draft);
            } else if (e.key === "Escape") {
              e.preventDefault();
              onDismiss();
            }
          }}
          aria-label="Text to add to the description"
          className="flex-1 min-w-0 px-2 py-1 text-sm text-text bg-emerald-50/60 border border-emerald-200 rounded-md focus:outline-none focus:ring-2 focus:ring-emerald-300/60 leading-snug"
        />
      </div>
      <SourceChips sources={sources} />
      <div className="flex justify-end gap-1.5">
        <button
          onClick={onDismiss}
          className="px-2.5 py-1 text-xs font-medium text-text-muted rounded-lg hover:bg-bg transition-colors"
        >
          Dismiss
        </button>
        <button
          onClick={() => onAccept(draft)}
          disabled={empty}
          className="px-3 py-1 text-xs font-medium text-white bg-primary rounded-lg hover:bg-primary-dark disabled:opacity-40 transition-colors"
        >
          Add
        </button>
      </div>
    </div>
  );
}
