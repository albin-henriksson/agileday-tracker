import { useEffect, useState } from "react";
import { useApp } from "../store/context";
import { INTERVAL_OPTIONS, isReadOnlyTool, type AssistModel } from "../utils/claude-assist";
import { ClaudeIcon, Spinner } from "./ClaudeIcon";

const MODELS: { id: AssistModel; label: string }[] = [
  { id: "haiku", label: "Haiku — cheapest" },
  { id: "sonnet", label: "Sonnet — recommended" },
  { id: "opus", label: "Opus — most thorough" },
];

const INSTRUCTIONS_PLACEHOLDER = `E.g.
Write descriptions in Swedish.
DHL = Linear team "PIL" and ClickUp space "DHL".
Mention ticket IDs (e.g. PIL-123) when there is one.`;

function timeAgo(at: number): string {
  const mins = Math.round((Date.now() - at) / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Settings → Integrations: the Claude assistant that writes descriptions in the background. */
export function ClaudeAssistSettings() {
  const { claude } = useApp();
  const { settings, install, lastRun } = claude;
  const [instructions, setInstructions] = useState(settings.customInstructions);
  const [saved, setSaved] = useState(false);

  useEffect(() => setInstructions(settings.customInstructions), [settings.customInstructions]);

  useEffect(() => {
    if (install.state === "unknown") void claude.checkInstall();
  }, [install.state, claude]);

  async function saveInstructions() {
    if (instructions === settings.customInstructions) return;
    await claude.updateSettings({ customInstructions: instructions });
    setSaved(true);
    setTimeout(() => setSaved(false), 1500);
  }

  const kindLabel = { timer: "Timer", day: "Today", week: "This week" } as const;

  return (
    <div className="bg-bg-card rounded-xl p-4 border border-border space-y-3">
      <div className="flex items-center gap-2">
        <ClaudeIcon className="w-4 h-4 text-primary" />
        <span className="text-sm font-medium text-text flex-1">Claude assistant</span>
      </div>
      <p className="text-xs text-text-muted">
        Adds to your descriptions from each customer&apos;s meetings and Linear/ClickUp tasks, using
        Claude Code and your connectors. It only reads from them and only adds lines — you edit and
        approve every line before it&apos;s saved.
      </p>

      {/* Install status */}
      <div className="flex items-center gap-2 text-xs">
        {install.state === "checking" || install.state === "unknown" ? (
          <>
            <Spinner className="w-3 h-3 text-text-muted" />
            <span className="text-text-muted">Looking for Claude Code…</span>
          </>
        ) : install.state === "found" ? (
          <span className="text-emerald-700 flex-1 truncate" title={install.path}>
            ✓ {install.version}
          </span>
        ) : (
          <span className="text-danger flex-1">
            {install.state === "missing" ? install.error : null}
          </span>
        )}
        {(install.state === "found" || install.state === "missing") && (
          <button
            onClick={() => void claude.checkInstall(true)}
            className="text-[10px] text-primary hover:text-primary-dark shrink-0"
          >
            Check again
          </button>
        )}
      </div>

      {/* Automatic timer suggestions */}
      <div className="flex items-center gap-3">
        <div className="flex-1">
          <div className="text-xs font-medium text-text">Suggest additions for the timer</div>
          <div className="text-[10px] text-text-muted">
            While a timer runs. Waits longer when nothing new turns up.
          </div>
        </div>
        <select
          value={settings.intervalMinutes}
          onChange={(e) => void claude.updateSettings({ intervalMinutes: Number(e.target.value) })}
          disabled={!settings.autoTimer}
          className="text-xs bg-bg border border-border rounded-lg px-1.5 py-1 disabled:opacity-50"
        >
          {INTERVAL_OPTIONS.map((m) => (
            <option key={m} value={m}>
              every {m} min
            </option>
          ))}
        </select>
        <button
          role="switch"
          aria-checked={settings.autoTimer}
          onClick={() => void claude.updateSettings({ autoTimer: !settings.autoTimer })}
          className={`relative w-10 h-6 rounded-full shrink-0 transition-colors ${
            settings.autoTimer ? "bg-primary" : "bg-border"
          }`}
        >
          <span
            className={`absolute top-1 left-1 w-4 h-4 rounded-full bg-white shadow transition-transform ${
              settings.autoTimer ? "translate-x-4" : ""
            }`}
          />
        </button>
      </div>
      {settings.autoTimer && claude.nextTimerRunAt !== null && !claude.busy && (
        <p className="text-[10px] text-text-muted -mt-2">
          Next check at{" "}
          {new Date(claude.nextTimerRunAt).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          })}
          .
        </p>
      )}

      {/* Model */}
      <div className="flex items-center gap-3">
        <span className="text-xs font-medium text-text flex-1">Model</span>
        <select
          value={settings.model}
          onChange={(e) => void claude.updateSettings({ model: e.target.value as AssistModel })}
          className="text-xs bg-bg border border-border rounded-lg px-1.5 py-1"
        >
          {MODELS.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
      </div>

      {/* Custom instructions */}
      <div>
        <div className="flex items-center justify-between mb-1">
          <span className="text-xs font-medium text-text">Your instructions</span>
          {saved && <span className="text-[10px] text-emerald-700">Saved</span>}
        </div>
        <p className="text-[10px] text-text-muted mb-1.5">
          Used for every suggestion, and by Claude Code when the local API is on. Tell it your
          language, style, and which Linear teams or ClickUp spaces belong to which customer.
        </p>
        <textarea
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
          onBlur={() => void saveInstructions()}
          placeholder={INSTRUCTIONS_PLACEHOLDER}
          rows={4}
          maxLength={1000}
          className="w-full px-3 py-2 text-xs bg-bg border border-border rounded-lg text-text focus:outline-none focus:ring-2 focus:ring-primary/30 resize-y"
        />
      </div>

      {/* Last run */}
      {lastRun && (
        <div className="text-[10px] text-text-muted border-t border-border pt-2 space-y-1">
          <div>
            Last run: {kindLabel[lastRun.kind]} · {timeAgo(lastRun.at)} · {lastRun.summary}
            {lastRun.costUsd != null && ` · $${lastRun.costUsd.toFixed(2)}`}
          </div>
          {lastRun.error && <div className="text-danger">{lastRun.error}</div>}
          {lastRun.deniedTools.length > 0 && (
            <div className="space-y-1">
              <div className="text-amber-800">
                Claude tried to use tools that aren&apos;t allowed:
              </div>
              {lastRun.deniedTools.map((tool) => (
                <div key={tool} className="flex items-center gap-2">
                  <code className="flex-1 truncate" title={tool}>
                    {tool}
                  </code>
                  {isReadOnlyTool(tool) ? (
                    <button
                      onClick={() => void claude.allowTool(tool)}
                      className="text-primary hover:text-primary-dark shrink-0"
                    >
                      Allow
                    </button>
                  ) : (
                    <span className="shrink-0" title="Only read-only tools can be allowed">
                      can change data — blocked
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {settings.extraAllowedTools.length > 0 && (
        <details className="text-[10px] text-text-muted">
          <summary className="cursor-pointer">
            Extra allowed tools ({settings.extraAllowedTools.length})
          </summary>
          <div className="mt-1 space-y-1">
            {settings.extraAllowedTools.map((tool) => (
              <div key={tool} className="flex items-center gap-2">
                <code className="flex-1 truncate">{tool}</code>
                <button
                  onClick={() =>
                    void claude.updateSettings({
                      extraAllowedTools: settings.extraAllowedTools.filter((t) => t !== tool),
                    })
                  }
                  className="text-danger shrink-0"
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
