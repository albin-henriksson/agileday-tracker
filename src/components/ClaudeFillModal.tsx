import { useMemo, useState } from "react";
import { useApp } from "../store/context";
import type { EntriesRun } from "../hooks/useClaudeAssist";
import type { EntriesScope, EntrySuggestion } from "../utils/claude-assist";
import { ClaudeIcon, Spinner } from "./ClaudeIcon";

interface ClaudeFillModalProps {
  onClose: () => void;
  onOpenSettings: () => void;
}

/** Let Claude complement today's or this week's entry descriptions, then review and apply. */
export function ClaudeFillModal({ onClose, onOpenSettings }: ClaudeFillModalProps) {
  const { claude } = useApp();
  const [scope, setScope] = useState<EntriesScope>("day");
  const [run, setRun] = useState<EntriesRun | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  const working = claude.busy === "day" || claude.busy === "week";
  const otherBusy = claude.busy === "timer";
  const entryById = useMemo(() => new Map(run?.entries.map((e) => [e.id, e]) ?? []), [run]);

  async function start() {
    setError(null);
    setResult(null);
    setRun(null);
    try {
      const r = await claude.runEntries(scope);
      setRun(r);
      setSelected(new Set(r.suggestions.map((s) => s.entryId)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function apply() {
    if (!run) return;
    const chosen = run.suggestions.filter((s) => selected.has(s.entryId));
    setApplying(true);
    try {
      const { applied, failed } = await claude.applyEntrySuggestions(run, chosen);
      setResult(
        failed.length
          ? `Updated ${applied} entries; ${failed.length} couldn't be updated (submitted or changed meanwhile).`
          : `Updated ${applied} ${applied === 1 ? "entry" : "entries"} in AgileDay.`
      );
      setRun(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
    }
  }

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const denied = claude.lastRun?.kind === scope ? claude.lastRun.deniedTools : [];

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-10 px-3">
      <div className="fixed inset-0 bg-black/20" onClick={working ? undefined : onClose} />
      <div className="relative bg-white rounded-xl shadow-xl w-full max-w-md max-h-[85vh] flex flex-col">
        <div className="flex items-center gap-2 px-4 pt-4 pb-3 border-b border-border">
          <ClaudeIcon className="w-4 h-4 text-primary" />
          <span className="text-sm font-semibold text-text flex-1">
            Fill descriptions with Claude
          </span>
          <button onClick={onClose} className="text-text-muted hover:text-text" title="Close">
            ✕
          </button>
        </div>

        <div className="px-4 py-3 space-y-3 overflow-y-auto">
          <p className="text-xs text-text-muted">
            Claude reads your meetings and Linear/ClickUp tasks for each entry&apos;s customer and
            suggests items that are missing. Nothing changes until you apply. Submitted entries and
            absences are skipped.
          </p>

          <div className="flex gap-2">
            <div className="flex flex-1 rounded-full border border-border overflow-hidden">
              {(["day", "week"] as const).map((s) => (
                <button
                  key={s}
                  onClick={() => setScope(s)}
                  disabled={working}
                  className={`flex-1 py-1.5 text-xs font-medium transition-all ${
                    scope === s ? "bg-bg-card text-text" : "text-text-muted hover:text-text"
                  }`}
                >
                  {s === "day" ? "Today" : "This week"}
                </button>
              ))}
            </div>
            <button
              onClick={start}
              disabled={working || otherBusy || applying}
              className="px-3 py-1.5 text-xs font-medium text-white bg-primary rounded-lg hover:bg-primary-dark disabled:opacity-50 transition-colors"
            >
              {run ? "Run again" : "Find descriptions"}
            </button>
          </div>

          {working && (
            <div className="flex items-center gap-2 text-xs text-primary">
              <Spinner />
              <span>
                Claude is going through {scope === "day" ? "today's" : "this week's"} meetings and
                tasks… this can take a few minutes.
              </span>
            </div>
          )}
          {otherBusy && !working && (
            <p className="text-xs text-text-muted">
              Claude is busy with the timer — try again shortly.
            </p>
          )}
          {error && <p className="text-xs text-danger">{error}</p>}
          {result && <p className="text-xs text-emerald-700">{result}</p>}

          {denied.length > 0 && (
            <div className="text-xs text-amber-800 bg-amber-50 rounded-lg p-2">
              Claude was blocked from {denied.length} tool{denied.length === 1 ? "" : "s"}.{" "}
              <button onClick={onOpenSettings} className="underline">
                Review in Settings
              </button>
            </div>
          )}

          {run && run.entries.length === 0 && (
            <p className="text-xs text-text-muted">
              No editable entries {scope === "day" ? "today" : "this week"}.
            </p>
          )}
          {run && run.entries.length > 0 && run.suggestions.length === 0 && (
            <p className="text-xs text-text-muted">
              Claude didn&apos;t find anything to add to your {run.entries.length} entries.
            </p>
          )}

          {run?.suggestions.map((s: EntrySuggestion) => {
            const entry = entryById.get(s.entryId);
            if (!entry) return null;
            return (
              <label
                key={s.entryId}
                className="flex gap-2 p-2 rounded-lg border border-border hover:bg-bg cursor-pointer"
              >
                <input
                  type="checkbox"
                  checked={selected.has(s.entryId)}
                  onChange={() => toggle(s.entryId)}
                  className="mt-0.5 accent-primary"
                />
                <div className="flex-1 min-w-0 space-y-0.5">
                  <div className="text-xs font-medium text-text truncate">
                    {run.scope === "week" && (
                      <span className="text-text-muted">{entry.date} · </span>
                    )}
                    {entry.customerName ?? entry.projectName}
                    <span className="text-text-muted">
                      {" "}
                      · {entry.projectName}
                      {entry.taskName ? ` · ${entry.taskName}` : ""}
                    </span>
                  </div>
                  {entry.description.trim() && (
                    <div className="text-[11px] text-text-muted whitespace-pre-line">
                      {entry.description.trim()}
                    </div>
                  )}
                  {s.add.map((line) => (
                    <div key={line} className="text-[11px] text-emerald-700">
                      + {line}
                    </div>
                  ))}
                  {s.sources.length > 0 && (
                    <div
                      className="text-[10px] text-text-muted truncate"
                      title={s.sources.join("\n")}
                    >
                      From: {s.sources.join(" · ")}
                    </div>
                  )}
                </div>
              </label>
            );
          })}
        </div>

        {run && run.suggestions.length > 0 && (
          <div className="px-4 py-3 border-t border-border flex items-center gap-2">
            <span className="text-[10px] text-text-muted flex-1">
              {claude.lastRun?.costUsd != null && `Run cost $${claude.lastRun.costUsd.toFixed(2)}`}
            </span>
            <button
              onClick={apply}
              disabled={applying || selected.size === 0}
              className="px-3 py-1.5 text-xs font-medium text-white bg-primary rounded-lg hover:bg-primary-dark disabled:opacity-50 transition-colors"
            >
              {applying ? "Saving…" : `Apply ${selected.size} to AgileDay`}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
