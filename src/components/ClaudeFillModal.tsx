import { useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../store/context";
import type { ReviewState } from "../hooks/useClaudeAssist";
import {
  descriptionItems,
  draftAdditions,
  pendingChanges,
  type EntriesScope,
  type EntryDraft,
  type PromptEntry,
} from "../utils/claude-assist";
import { AutoGrowTextarea } from "./AutoGrowTextarea";
import { CheckIcon, ClaudeIcon, SourceChips, Spinner, useElapsedLabel } from "./ClaudeIcon";

interface ClaudeFillModalProps {
  onClose: () => void;
  onOpenSettings: () => void;
}

const SCOPE_LABEL: Record<EntriesScope, string> = { day: "Today", week: "This week" };

const primaryButton =
  "px-3 py-1.5 text-xs font-medium text-white bg-primary rounded-lg hover:bg-primary-dark disabled:opacity-40 transition-colors";
const quietButton =
  "px-2.5 py-1.5 text-xs font-medium text-text-muted rounded-lg hover:bg-bg hover:text-text transition-colors";

function formatHours(minutes: number): string {
  const h = Math.round((minutes / 60) * 100) / 100;
  return `${h}h`;
}

function formatDay(date: string): string {
  const d = new Date(`${date}T12:00:00`);
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
}

/**
 * Review what Claude wants to add to today's or this week's entries. Claude
 * only adds lines; every line can be edited, removed or added to before
 * anything is saved. The run and the edits live in the hook, so closing this
 * doesn't lose them.
 */
export function ClaudeFillModal({ onClose, onOpenSettings }: ClaudeFillModalProps) {
  const { claude } = useApp();
  const { review } = claude;
  const timerBusy = claude.busy === "timer";

  const changes = useMemo(
    () => (review.run ? pendingChanges(review.drafts, review.run.entries) : []),
    [review.drafts, review.run]
  );
  const lineCount = changes.reduce((n, c) => n + c.add.length, 0);
  const canApply = review.status === "ready" && changes.length > 0;

  // Esc closes; ⌘/Ctrl+Enter applies
  const applyRef = useRef(claude.applyReview);
  applyRef.current = claude.applyReview;
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && canApply) {
        e.preventDefault();
        void applyRef.current();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, canApply]);

  const denied = claude.lastRun?.kind === review.scope ? claude.lastRun.deniedTools : [];

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-8 px-3">
      <div className="fixed inset-0 bg-black/25 motion-safe:animate-fade-in" onClick={onClose} />
      <div
        role="dialog"
        aria-label="Add to descriptions with Claude"
        className="relative bg-white rounded-2xl shadow-2xl w-full max-w-md max-h-[88vh] flex flex-col overflow-hidden motion-safe:animate-pop-in"
      >
        {/* Header */}
        <div className="flex items-center gap-2 px-4 pt-3.5 pb-3 border-b border-border">
          <div className="w-7 h-7 rounded-lg bg-primary/10 flex items-center justify-center">
            <ClaudeIcon className="w-4 h-4 text-primary" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="text-sm font-semibold text-text leading-tight">Add to descriptions</div>
            <div className="text-[11px] text-text-muted leading-tight">
              From your meetings and tasks
            </div>
          </div>
          <ScopeToggle
            scope={review.scope}
            disabled={review.status === "running" || review.status === "applying"}
            onChange={claude.setReviewScope}
          />
          <button
            onClick={onClose}
            className="w-7 h-7 flex items-center justify-center rounded-lg text-text-muted hover:text-text hover:bg-bg transition-colors"
            title="Close (Esc)"
          >
            ✕
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto">
          {review.status === "idle" && (
            <IdleState
              scope={review.scope}
              timerBusy={timerBusy}
              onStart={() => void claude.startReview(review.scope)}
            />
          )}
          {review.status === "running" && (
            <RunningState review={review} onCancel={claude.cancelRun} />
          )}
          {review.status === "error" && (
            <ErrorState
              error={review.error}
              onRetry={() => void claude.startReview(review.scope)}
              disabled={timerBusy}
            />
          )}
          {(review.status === "ready" || review.status === "applying") && review.run && (
            <ReviewList
              review={review}
              onUpdate={claude.updateDraft}
              onSelectAll={claude.selectAllDrafts}
              onRunAgain={() => void claude.startReview(review.scope)}
            />
          )}
          {review.status === "applied" && review.applied && (
            <AppliedState
              applied={review.applied}
              onDone={() => {
                claude.resetReview();
                onClose();
              }}
            />
          )}

          {denied.length > 0 && review.status !== "running" && (
            <div className="mx-4 mb-3 text-xs text-amber-800 bg-amber-50 rounded-lg px-3 py-2">
              Claude was blocked from {denied.length} tool{denied.length === 1 ? "" : "s"}, so it
              may have missed something.{" "}
              <button onClick={onOpenSettings} className="underline font-medium">
                Review in Settings
              </button>
            </div>
          )}
        </div>

        {/* Footer */}
        {(review.status === "ready" || review.status === "applying") &&
          review.run &&
          Object.keys(review.drafts).length > 0 && (
            <div className="px-4 py-3 border-t border-border bg-bg/40 flex items-center gap-2">
              <span className="text-[10px] text-text-muted flex-1">
                {review.error ? (
                  <span className="text-danger">{review.error}</span>
                ) : (
                  <>
                    Nothing is saved until you add.
                    {claude.lastRun?.costUsd != null &&
                      ` Run cost $${claude.lastRun.costUsd.toFixed(2)}.`}
                  </>
                )}
              </span>
              <button
                onClick={() => void claude.applyReview()}
                disabled={!canApply}
                className={`${primaryButton} flex items-center gap-1.5`}
                title="⌘↵"
              >
                {review.status === "applying" ? (
                  <>
                    <Spinner className="w-3 h-3" /> Saving…
                  </>
                ) : changes.length === 0 ? (
                  "Nothing selected"
                ) : (
                  <>
                    Add {lineCount} line{lineCount === 1 ? "" : "s"} to {changes.length}{" "}
                    {changes.length === 1 ? "entry" : "entries"}
                    <kbd className="text-[10px] text-white/70 font-sans">⌘↵</kbd>
                  </>
                )}
              </button>
            </div>
          )}
      </div>
    </div>
  );
}

function ScopeToggle({
  scope,
  disabled,
  onChange,
}: {
  scope: EntriesScope;
  disabled: boolean;
  onChange: (scope: EntriesScope) => void;
}) {
  return (
    <div className="flex p-0.5 rounded-lg bg-bg">
      {(["day", "week"] as const).map((s) => (
        <button
          key={s}
          onClick={() => s !== scope && onChange(s)}
          disabled={disabled}
          className={`px-2 py-1 text-[11px] font-medium rounded-md transition-all disabled:cursor-not-allowed ${
            scope === s ? "bg-white text-text shadow-sm" : "text-text-muted hover:text-text"
          }`}
        >
          {SCOPE_LABEL[s]}
        </button>
      ))}
    </div>
  );
}

function IdleState({
  scope,
  timerBusy,
  onStart,
}: {
  scope: EntriesScope;
  timerBusy: boolean;
  onStart: () => void;
}) {
  return (
    <div className="px-6 py-8 flex flex-col items-center text-center gap-3">
      <div className="w-11 h-11 rounded-2xl bg-primary/10 flex items-center justify-center">
        <ClaudeIcon className="w-5 h-5 text-primary" />
      </div>
      <div className="space-y-1">
        <div className="text-sm font-medium text-text">
          What&apos;s missing from {scope === "day" ? "today" : "this week"}?
        </div>
        <p className="text-xs text-text-muted max-w-[18rem]">
          Claude checks each entry&apos;s customer meetings and tasks and suggests lines to add.
          Your existing text stays as it is, and you can edit every line before it&apos;s saved.
        </p>
      </div>
      <button onClick={onStart} disabled={timerBusy} className={`${primaryButton} px-4 py-2`}>
        Find what&apos;s missing
      </button>
      {timerBusy && (
        <p className="text-[11px] text-text-muted">Claude is checking the timer — one moment.</p>
      )}
      <p className="text-[10px] text-text-muted">Submitted entries and absences are skipped.</p>
    </div>
  );
}

function RunningState({ review, onCancel }: { review: ReviewState; onCancel: () => void }) {
  const elapsed = useElapsedLabel(review.startedAt);
  return (
    <div className="px-4 py-4 space-y-3">
      <div className="flex items-center gap-3 p-3 rounded-xl bg-primary/5">
        <Spinner className="w-4 h-4 text-primary" />
        <div className="flex-1 min-w-0">
          <div className="text-xs font-medium text-text">
            Reading {review.scope === "day" ? "today's" : "this week's"} meetings and tasks…
          </div>
          <div className="text-[11px] text-text-muted">
            Usually 1–3 minutes. You can close this; the result waits here.
          </div>
        </div>
        <span className="text-xs tabular-nums text-primary/70">{elapsed}</span>
      </div>
      {/* Skeleton of what's coming */}
      {[0, 1].map((i) => (
        <div key={i} className="p-3 rounded-xl border border-border space-y-2">
          <div className="h-2.5 w-1/2 rounded bg-gradient-to-r from-bg via-border/60 to-bg bg-[length:200%_100%] motion-safe:animate-shimmer" />
          <div className="h-2 w-3/4 rounded bg-gradient-to-r from-bg via-border/60 to-bg bg-[length:200%_100%] motion-safe:animate-shimmer" />
          <div className="h-2 w-2/3 rounded bg-gradient-to-r from-emerald-50 via-emerald-100 to-emerald-50 bg-[length:200%_100%] motion-safe:animate-shimmer" />
        </div>
      ))}
      <div className="flex justify-center">
        <button onClick={onCancel} className={quietButton}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function ErrorState({
  error,
  onRetry,
  disabled,
}: {
  error: string | null;
  onRetry: () => void;
  disabled: boolean;
}) {
  return (
    <div className="px-6 py-8 flex flex-col items-center text-center gap-3">
      <div className="w-10 h-10 rounded-full bg-danger/10 text-danger flex items-center justify-center text-lg">
        !
      </div>
      <div className="space-y-1">
        <div className="text-sm font-medium text-text">Claude couldn&apos;t finish</div>
        <p className="text-xs text-text-muted break-words max-w-[20rem]">{error}</p>
      </div>
      <button onClick={onRetry} disabled={disabled} className={primaryButton}>
        Try again
      </button>
    </div>
  );
}

function AppliedState({
  applied,
  onDone,
}: {
  applied: NonNullable<ReviewState["applied"]>;
  onDone: () => void;
}) {
  return (
    <div className="px-6 py-8 flex flex-col items-center text-center gap-3 motion-safe:animate-pop-in">
      <div className="w-11 h-11 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center">
        <CheckIcon className="w-6 h-6" />
      </div>
      <div className="space-y-1">
        <div className="text-sm font-medium text-text">
          {applied.entries > 0
            ? `Added ${applied.lines} line${applied.lines === 1 ? "" : "s"} to ${applied.entries} ${
                applied.entries === 1 ? "entry" : "entries"
              }`
            : "Nothing was added"}
        </div>
        <p className="text-xs text-text-muted">
          {applied.failed > 0
            ? `${applied.failed} ${applied.failed === 1 ? "entry was" : "entries were"} submitted or removed in the meantime and left alone.`
            : "Saved to AgileDay."}
        </p>
      </div>
      <button onClick={onDone} className={primaryButton}>
        Done
      </button>
    </div>
  );
}

function ReviewList({
  review,
  onUpdate,
  onSelectAll,
  onRunAgain,
}: {
  review: ReviewState;
  onUpdate: (entryId: string, patch: Partial<Omit<EntryDraft, "entryId">>) => void;
  onSelectAll: (selected: boolean) => void;
  onRunAgain: () => void;
}) {
  const run = review.run!;
  const withDrafts = run.entries.filter((e) => review.drafts[e.id]);
  const untouched = run.entries.length - withDrafts.length;
  const allSelected = withDrafts.every((e) => review.drafts[e.id].selected);
  const disabled = review.status === "applying";

  if (run.entries.length === 0 || withDrafts.length === 0) {
    return (
      <div className="px-6 py-8 flex flex-col items-center text-center gap-3 motion-safe:animate-pop-in">
        <div className="w-11 h-11 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center">
          <CheckIcon className="w-6 h-6" />
        </div>
        <div className="space-y-1">
          <div className="text-sm font-medium text-text">
            {run.entries.length === 0 ? "No entries to complement" : "Nothing missing"}
          </div>
          <p className="text-xs text-text-muted max-w-[18rem]">
            {run.entries.length === 0
              ? `There are no editable entries ${run.scope === "day" ? "today" : "this week"}.`
              : `Claude didn't find anything to add to your ${run.entries.length} ${
                  run.entries.length === 1 ? "entry" : "entries"
                }.`}
          </p>
        </div>
        <button onClick={onRunAgain} className={quietButton}>
          Check again
        </button>
      </div>
    );
  }

  // Group by day (oldest first), only when there's more than one
  const days = [...new Set(withDrafts.map((e) => e.date))];

  return (
    <div className="px-4 py-3 space-y-3">
      <div className="flex items-center gap-2 text-[11px] text-text-muted">
        <span className="flex-1">
          {withDrafts.length} {withDrafts.length === 1 ? "entry" : "entries"} with additions
          {untouched > 0 && ` · ${untouched} already complete`}
        </span>
        {withDrafts.length > 1 && (
          <button
            onClick={() => onSelectAll(!allSelected)}
            disabled={disabled}
            className="hover:text-text"
          >
            {allSelected ? "Select none" : "Select all"}
          </button>
        )}
        <span className="text-border">|</span>
        <button onClick={onRunAgain} disabled={disabled} className="hover:text-text">
          Run again
        </button>
      </div>

      {days.map((day) => (
        <div key={day} className="space-y-2">
          {days.length > 1 && (
            <div className="text-[10px] font-semibold uppercase tracking-wide text-text-muted pt-1">
              {formatDay(day)}
            </div>
          )}
          {withDrafts
            .filter((e) => e.date === day)
            .map((entry) => (
              <EntryCard
                key={entry.id}
                entry={entry}
                draft={review.drafts[entry.id]}
                showDate={days.length === 1 && run.scope === "week"}
                disabled={disabled}
                onUpdate={(patch) => onUpdate(entry.id, patch)}
              />
            ))}
        </div>
      ))}
    </div>
  );
}

function EntryCard({
  entry,
  draft,
  showDate,
  disabled,
  onUpdate,
}: {
  entry: PromptEntry;
  draft: EntryDraft;
  showDate: boolean;
  disabled: boolean;
  onUpdate: (patch: Partial<Omit<EntryDraft, "entryId">>) => void;
}) {
  const inputs = useRef<(HTMLTextAreaElement | null)[]>([]);
  const [focusIndex, setFocusIndex] = useState<number | null>(null);
  const existing = descriptionItems(entry.description);
  const adding = draftAdditions(entry.description, draft).length;

  useEffect(() => {
    if (focusIndex === null) return;
    const el = inputs.current[focusIndex];
    el?.focus();
    // Caret at the end when moving between lines
    if (el) el.setSelectionRange(el.value.length, el.value.length);
    setFocusIndex(null);
  }, [focusIndex]);

  function setLine(i: number, value: string) {
    onUpdate({ lines: draft.lines.map((l, j) => (j === i ? value : l)) });
  }
  function insertLine(after: number) {
    const lines = [...draft.lines];
    lines.splice(after + 1, 0, "");
    onUpdate({ lines, selected: true });
    setFocusIndex(after + 1);
  }
  function removeLine(i: number) {
    onUpdate({ lines: draft.lines.filter((_, j) => j !== i) });
    setFocusIndex(Math.max(0, i - 1));
  }

  return (
    <div
      className={`rounded-xl border transition-colors ${
        draft.selected ? "border-primary/25 bg-white shadow-sm" : "border-border bg-bg/40"
      }`}
    >
      <label className="flex items-start gap-2.5 px-3 pt-2.5 pb-1.5 cursor-pointer">
        <input
          type="checkbox"
          checked={draft.selected}
          disabled={disabled}
          onChange={(e) => onUpdate({ selected: e.target.checked })}
          className="mt-0.5 accent-primary"
        />
        <div className="flex-1 min-w-0">
          <div className="text-xs font-medium text-text truncate">
            {showDate && <span className="text-text-muted">{formatDay(entry.date)} · </span>}
            {entry.customerName ?? entry.projectName}
          </div>
          <div className="text-[10px] text-text-muted truncate">
            {entry.projectName}
            {entry.taskName ? ` · ${entry.taskName}` : ""} · {formatHours(entry.minutes)}
          </div>
        </div>
        {draft.selected && adding > 0 && (
          <span className="text-[10px] font-medium text-emerald-700 bg-emerald-50 rounded-full px-1.5 py-0.5">
            +{adding}
          </span>
        )}
      </label>

      <div className={`pl-8 pr-3 pb-2.5 space-y-1 ${draft.selected ? "" : "opacity-50"}`}>
        {existing.map((line, i) => (
          <div key={`e${i}`} className="flex gap-1.5 text-[11px] text-text-muted leading-snug">
            <span className="select-none">•</span>
            <span className="break-words min-w-0">{line}</span>
          </div>
        ))}
        {draft.lines.map((line, i) => (
          <div key={i} className="group flex items-start gap-1.5">
            <span className="text-emerald-600 text-xs font-medium select-none w-2 mt-0.5">+</span>
            <AutoGrowTextarea
              ref={(el) => {
                inputs.current[i] = el;
              }}
              value={line}
              disabled={disabled}
              placeholder="New line"
              onChange={(e) => setLine(i, e.target.value)}
              onFocus={() => !draft.selected && onUpdate({ selected: true })}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.metaKey && !e.ctrlKey) {
                  e.preventDefault();
                  insertLine(i);
                } else if (e.key === "Backspace" && line === "" && draft.lines.length > 1) {
                  e.preventDefault();
                  removeLine(i);
                } else if (
                  e.key === "ArrowDown" &&
                  i < draft.lines.length - 1 &&
                  e.currentTarget.selectionStart === e.currentTarget.value.length
                ) {
                  e.preventDefault();
                  setFocusIndex(i + 1);
                } else if (e.key === "ArrowUp" && i > 0 && e.currentTarget.selectionStart === 0) {
                  e.preventDefault();
                  setFocusIndex(i - 1);
                }
              }}
              aria-label={`Line ${i + 1} to add`}
              className="flex-1 min-w-0 px-1.5 py-0.5 text-[11px] text-emerald-800 bg-emerald-50/70 border border-transparent rounded-md leading-snug hover:border-emerald-200 focus:border-emerald-300 focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-200/60 placeholder:text-emerald-700/40 transition-colors"
            />
            <button
              onClick={() => removeLine(i)}
              disabled={disabled}
              tabIndex={-1}
              title="Remove line"
              className="w-4 h-4 mt-0.5 flex items-center justify-center rounded text-[10px] text-text-muted opacity-0 group-hover:opacity-100 hover:text-danger hover:bg-danger/10 transition-opacity"
            >
              ✕
            </button>
          </div>
        ))}
        <button
          onClick={() => insertLine(draft.lines.length - 1)}
          disabled={disabled}
          className="ml-3.5 text-[10px] text-text-muted hover:text-primary transition-colors"
        >
          + Add line
        </button>
        {draft.sources.length > 0 && (
          <div className="pt-1">
            <SourceChips sources={draft.sources} />
          </div>
        )}
      </div>
    </div>
  );
}
