import { useState, useMemo } from "react";
import { useApp } from "../store/context";
import { saveFlexConfig, type FlexConfig } from "../store/flex-store";
import { calculateFlex, formatFlexMinutes } from "../utils/flex";
import { fmtDate } from "../utils/week";
import { CLAUDE_HOOK_SETTINGS, CLAUDE_MCP_COMMAND, LOCAL_API_PORT } from "../utils/local-api";
import { ClaudeAssistSettings } from "./ClaudeAssistSettings";

export type SettingsTab = "flex" | "integrations" | "account";

const TABS: { id: SettingsTab; label: string }[] = [
  { id: "flex", label: "Flex" },
  { id: "integrations", label: "Integrations" },
  { id: "account", label: "Account" },
];

interface SettingsViewProps {
  onBack: () => void;
  defaultTab?: SettingsTab;
}

export function SettingsView({ onBack, defaultTab = "flex" }: SettingsViewProps) {
  const [activeTab, setActiveTab] = useState<SettingsTab>(defaultTab);

  return (
    <div className="flex flex-col flex-1 overflow-y-auto">
      {/* Header with back button */}
      <div className="flex items-center gap-2 px-4 py-3 border-b border-border shrink-0">
        <button
          onClick={onBack}
          className="w-8 h-8 flex items-center justify-center text-text-muted hover:text-text transition-colors rounded-lg hover:bg-bg"
          title="Back"
        >
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M15 19l-7-7 7-7"
            />
          </svg>
        </button>
        <span className="text-sm font-semibold text-text">Settings</span>
      </div>

      {/* Tab switcher */}
      <div className="flex mx-4 mt-3 rounded-full border border-border overflow-hidden shrink-0">
        {TABS.map((tab) => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={`flex-1 py-1.5 text-xs font-medium transition-all ${
              activeTab === tab.id
                ? "bg-bg-card text-text"
                : "bg-transparent text-text-muted hover:text-text"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === "flex" && <FlexSettings />}
      {activeTab === "integrations" && <IntegrationSettings />}
      {activeTab === "account" && <AccountSettings onBack={onBack} />}
    </div>
  );
}

function FlexSettings() {
  const { state, dispatch } = useApp();
  const { flexConfig, entries, flexEntries, holidays } = state;

  // Derive month from stored start date (which is last day of month)
  function dateToMonth(dateStr: string): string {
    const d = new Date(dateStr + "T12:00:00");
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  }
  function getDefaultMonth(): string {
    const now = new Date();
    // Default to previous month
    const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    return `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, "0")}`;
  }
  function monthToLastDay(monthStr: string): string {
    const [year, month] = monthStr.split("-").map(Number);
    const lastDay = new Date(year, month, 0); // day 0 of next month = last day of this month
    return fmtDate(lastDay);
  }

  const [paycheckMonth, setPaycheckMonth] = useState(
    flexConfig?.startDate ? dateToMonth(flexConfig.startDate) : getDefaultMonth()
  );
  const [initialHours, setInitialHours] = useState(flexConfig?.initialHours?.toString() ?? "0");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  const flex = useMemo(() => {
    if (!flexConfig) return null;
    const allEntries = flexEntries ? [...entries, ...flexEntries] : entries;
    return calculateFlex(
      allEntries,
      flexConfig.startDate,
      flexConfig.initialHours,
      holidays,
      new Date()
    );
  }, [flexConfig, entries, flexEntries, holidays]);

  async function handleSave() {
    const hours = parseFloat(initialHours);
    if (!paycheckMonth || isNaN(hours)) return;

    setSaving(true);
    const startDate = monthToLastDay(paycheckMonth);
    const config: FlexConfig = { startDate, initialHours: hours };
    try {
      await saveFlexConfig(config);
      dispatch({ type: "SET_FLEX_CONFIG", payload: config });
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch {
      dispatch({ type: "SET_ERROR", payload: "Failed to save flex config" });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="px-4 py-4 space-y-4">
      {/* Current balance */}
      {flex && (
        <div className="bg-bg-card rounded-xl p-4 border border-border text-center">
          <div className="text-xs text-text-muted mb-1">Current flex balance</div>
          <div
            className={`text-2xl font-bold tabular-nums ${
              flex.totalMinutes >= 0 ? "text-emerald-600" : "text-danger"
            }`}
          >
            {formatFlexMinutes(flex.totalMinutes)}
          </div>
          <div className="text-[10px] text-text-muted mt-1">Through yesterday</div>
        </div>
      )}

      {/* Config form */}
      <div className="bg-bg-card rounded-xl p-4 border border-border space-y-3">
        <div>
          <label className="block text-xs text-text-muted mb-1">Latest paycheck month</label>
          <input
            type="month"
            value={paycheckMonth}
            onChange={(e) => setPaycheckMonth(e.target.value)}
            className="w-full px-3 py-2 text-sm bg-bg border border-border rounded-lg text-text focus:outline-none focus:ring-2 focus:ring-primary/30"
          />
        </div>
        <div>
          <label className="block text-xs text-text-muted mb-1">Initial flex balance (hours)</label>
          <p className="text-[10px] text-text-muted mb-1.5">
            Check your latest Fortnox paycheck for the current flex value.
          </p>
          <input
            type="number"
            step="0.5"
            value={initialHours}
            onChange={(e) => setInitialHours(e.target.value)}
            className="w-full px-3 py-2 text-sm bg-bg border border-border rounded-lg text-text focus:outline-none focus:ring-2 focus:ring-primary/30"
          />
        </div>
        <button
          onClick={handleSave}
          disabled={saving || !paycheckMonth}
          className="w-full py-2 text-sm font-medium bg-primary text-white rounded-lg hover:bg-primary/90 disabled:opacity-50 transition-colors"
        >
          {saved ? "Saved!" : saving ? "Saving..." : "Save"}
        </button>
      </div>

      {/* Weekly breakdown */}
      {flex && flex.weeks.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-xs font-semibold text-text-muted uppercase tracking-wide">
            Weekly breakdown
          </h3>
          {[...flex.weeks].reverse().map((week) => (
            <div key={week.startDate} className="bg-bg-card rounded-xl p-3 border border-border">
              <div className="flex items-center justify-between mb-1">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium text-text">{week.weekLabel}</span>
                  {week.isPartial && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-primary/10 text-primary">
                      partial
                    </span>
                  )}
                </div>
                <span
                  className={`text-sm font-semibold tabular-nums ${
                    week.deltaMinutes >= 0 ? "text-emerald-600" : "text-danger"
                  }`}
                >
                  {formatFlexMinutes(week.deltaMinutes)}
                </span>
              </div>
              <div className="flex items-center gap-3 text-xs text-text-muted">
                <span>
                  Expected: {Math.floor(week.expectedMinutes / 60)}:
                  {String(week.expectedMinutes % 60).padStart(2, "0")}
                </span>
                <span>
                  Worked: {Math.floor(week.workedMinutes / 60)}:
                  {String(week.workedMinutes % 60).padStart(2, "0")}
                </span>
                <span>{week.workdays}d</span>
              </div>
              {week.holidays.length > 0 && (
                <div className="mt-1 flex flex-wrap gap-1">
                  {week.holidays.map((h) => (
                    <span
                      key={h.date}
                      className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-700"
                    >
                      {h.name}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function IntegrationSettings() {
  const { localApi } = useApp();
  const [busy, setBusy] = useState(false);

  async function toggle() {
    setBusy(true);
    try {
      await localApi.setEnabled(!localApi.enabled);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="px-4 py-4 space-y-4">
      <ClaudeAssistSettings />

      <div className="bg-bg-card rounded-xl p-4 border border-border space-y-3">
        <div className="flex items-start gap-3">
          <div className="flex-1">
            <div className="text-sm font-medium text-text">Local API for Claude Code</div>
            <p className="text-xs text-text-muted mt-1">
              Lets Claude Code (and other tools on this Mac) see your running timer and write its
              description based on what you&apos;re working on. Only reachable from this computer,
              on port {LOCAL_API_PORT}.
            </p>
          </div>
          <button
            role="switch"
            aria-checked={localApi.enabled}
            onClick={toggle}
            disabled={busy}
            className={`relative w-10 h-6 rounded-full shrink-0 transition-colors disabled:opacity-50 ${
              localApi.enabled ? "bg-primary" : "bg-border"
            }`}
          >
            <span
              className={`absolute top-1 left-1 w-4 h-4 rounded-full bg-white shadow transition-transform ${
                localApi.enabled ? "translate-x-4" : ""
              }`}
            />
          </button>
        </div>
        {localApi.error && <p className="text-xs text-danger">{localApi.error}</p>}
      </div>

      {localApi.enabled && (
        <div className="bg-bg-card rounded-xl p-4 border border-border space-y-3">
          <div className="text-sm font-medium text-text">Set up Claude Code</div>
          <SetupStep
            title="1. Give Claude the timer tools (run once in a terminal)"
            code={CLAUDE_MCP_COMMAND}
          />
          <SetupStep
            title="2. Optional: remind Claude about the timer, at most every 30 min per session (add to ~/.claude/settings.json)"
            code={CLAUDE_HOOK_SETTINGS}
          />
          <p className="text-xs text-text-muted">
            To write the description from this customer&apos;s meetings and Linear/ClickUp tasks,
            run <code className="text-[10px]">/mcp__qte-time-tracker__describe_timer</code> in
            Claude Code.
          </p>
          <p className="text-[10px] text-text-muted">
            Claude only describes work for the timer&apos;s customer, and can only change the
            description of a running timer — never its project, task or time. The description is
            saved to AgileDay when you stop the timer, as usual.
          </p>
        </div>
      )}
    </div>
  );
}

function SetupStep({ title, code }: { title: string; code: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable — the text is selectable
    }
  }

  return (
    <div>
      <div className="flex items-center justify-between gap-2 mb-1">
        <span className="text-xs text-text-muted">{title}</span>
        <button
          onClick={copy}
          className="text-[10px] font-medium text-primary hover:text-primary-dark shrink-0"
        >
          {copied ? "Copied!" : "Copy"}
        </button>
      </div>
      <pre className="text-[10px] leading-snug bg-bg border border-border rounded-lg p-2 overflow-x-auto whitespace-pre select-text">
        {code}
      </pre>
    </div>
  );
}

function AccountSettings({ onBack }: { onBack: () => void }) {
  const { state, logout } = useApp();
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);

  return (
    <div className="px-4 py-4">
      {state.employee && (
        <p className="text-xs text-text-muted mb-3">
          Signed in as {state.employee.name} ({state.employee.email})
        </p>
      )}
      {showLogoutConfirm ? (
        <div className="flex items-center gap-2">
          <span className="text-xs text-text-muted">Are you sure?</span>
          <button
            onClick={() => {
              logout();
              onBack();
            }}
            className="px-3 py-1.5 text-xs font-medium text-white bg-danger rounded-lg hover:bg-danger/90 transition-colors"
          >
            Sign out
          </button>
          <button
            onClick={() => setShowLogoutConfirm(false)}
            className="px-3 py-1.5 text-xs font-medium text-text-muted bg-bg rounded-lg hover:bg-border transition-colors"
          >
            Cancel
          </button>
        </div>
      ) : (
        <button
          onClick={() => setShowLogoutConfirm(true)}
          className="flex items-center gap-2 px-3 py-1.5 text-xs font-medium text-danger bg-danger/10 rounded-lg hover:bg-danger/20 transition-colors"
        >
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1"
            />
          </svg>
          Sign out
        </button>
      )}
    </div>
  );
}
