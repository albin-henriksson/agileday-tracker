import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { Timer } from "./components/Timer";
import { TabSwitcher } from "./components/TabSwitcher";
import { TimeEntryList } from "./components/TimeEntryList";
import { AllocationView } from "./components/AllocationView";
import { LoginScreen } from "./components/LoginScreen";
import { UpdateChecker } from "./components/UpdateChecker";
import { SettingsView, type SettingsTab } from "./components/SettingsView";
import { FinalizeView } from "./components/FinalizeView";
import { SubmissionAlert } from "./components/SubmissionAlert";
import { FlexBadge } from "./components/FlexBadge";
import { FlexSetupAlert } from "./components/FlexSetupAlert";
import { ClaudeFillModal } from "./components/ClaudeFillModal";
import { ClaudeIcon, Spinner } from "./components/ClaudeIcon";
import { useApp } from "./store/context";
import type { TimeEntry } from "./api/types";

export function App() {
  const { isConnected, isAuthLoading, onLogin } = useApp();

  // Show nothing while checking saved auth
  if (isAuthLoading) {
    return (
      <div className="flex items-center justify-center h-screen bg-bg">
        <span className="text-sm text-text-muted">Loading...</span>
      </div>
    );
  }

  // Not authenticated → login screen
  if (!isConnected) {
    return <LoginScreen onLoginSuccess={onLogin} />;
  }

  return <AuthenticatedApp />;
}

/** Title-bar entry to the Claude review: spins while Claude works, dots when results wait. */
function ClaudeButton({ onClick }: { onClick: () => void }) {
  const { claude } = useApp();
  const working = claude.busy === "day" || claude.busy === "week";
  const ready = claude.review.status === "ready" && Object.keys(claude.review.drafts).length > 0;
  const title = working
    ? "Claude is reading your meetings and tasks…"
    : ready
      ? "Claude has additions for you to review"
      : "Add to descriptions with Claude";
  return (
    <button
      onClick={onClick}
      className={`relative w-8 h-8 flex items-center justify-center transition-colors rounded-lg hover:bg-bg ${
        working || ready ? "text-primary" : "text-text-muted hover:text-primary"
      }`}
      title={title}
      aria-label={title}
    >
      {working ? <Spinner className="w-4 h-4" /> : <ClaudeIcon />}
      {ready && !working && (
        <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-primary ring-2 ring-white motion-safe:animate-pop-in" />
      )}
    </button>
  );
}

function AuthenticatedApp() {
  const { state, dispatch } = useApp();
  const [activeTab, setActiveTab] = useState<"list" | "allocation">("list");
  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null);
  const [showFinalize, setShowFinalize] = useState(false);
  const [dismissedWeeks, setDismissedWeeks] = useState<Set<string>>(new Set());
  const [showClaudeFill, setShowClaudeFill] = useState(false);
  const stopTimerRef = useRef<(() => void) | null>(null);

  // Listen for tray menu items
  useEffect(() => {
    const unlistenSettings = listen("tray-open-settings", () => {
      setShowFinalize(false);
      setSettingsTab("account");
    });
    const unlistenFinalize = listen("tray-open-finalize", () => {
      setSettingsTab(null);
      setShowFinalize(true);
    });
    return () => {
      unlistenSettings.then((fn) => fn()).catch(() => {});
      unlistenFinalize.then((fn) => fn()).catch(() => {});
    };
  }, []);

  const handleContinue = useCallback(
    (entry: TimeEntry) => {
      dispatch({
        type: "SET_TIMER",
        payload: {
          description: entry.description,
          projectId: entry.projectId,
          taskId: entry.taskId ?? null,
          isRunning: true,
          startTime: new Date().toISOString(),
        },
      });
    },
    [dispatch]
  );

  const handleStop = useCallback(() => {
    stopTimerRef.current?.();
  }, []);

  return (
    <div className="flex flex-col h-screen bg-bg">
      {/* Draggable title bar */}
      <div
        onMouseDown={(e) => {
          if (e.button === 0 && e.detail === 1) {
            e.preventDefault();
            getCurrentWindow().startDragging();
          }
        }}
        className="flex items-center justify-between px-4 pt-5 pb-2 bg-bg-card border-b border-border cursor-default"
      >
        <div className="w-24" />
        <span className="text-xs font-semibold tracking-wide text-primary uppercase pointer-events-none">
          QTE Time Tracker
        </span>
        <div className="flex items-center gap-1">
          <ClaudeButton onClick={() => setShowClaudeFill(true)} />
          <FlexBadge
            onClick={() => {
              setShowFinalize(false);
              setSettingsTab("flex");
            }}
          />
          <button
            onClick={() => {
              setSettingsTab(null);
              setShowFinalize(true);
            }}
            className="w-8 h-8 flex items-center justify-center text-text-muted hover:text-text transition-colors rounded-lg hover:bg-bg"
            title="Finalize Timesheet"
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"
              />
            </svg>
          </button>
          <button
            onClick={() => {
              setShowFinalize(false);
              setSettingsTab("account");
            }}
            className="w-8 h-8 flex items-center justify-center text-text-muted hover:text-text transition-colors rounded-lg hover:bg-bg"
            title="Settings"
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
              />
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
              />
            </svg>
          </button>
        </div>
      </div>

      {showClaudeFill && (
        <ClaudeFillModal
          onClose={() => setShowClaudeFill(false)}
          onOpenSettings={() => {
            setShowClaudeFill(false);
            setShowFinalize(false);
            setSettingsTab("integrations");
          }}
        />
      )}

      {/* Update banner */}
      <UpdateChecker />

      {/* Submission deadline alert */}
      <SubmissionAlert
        entries={state.entries}
        dismissedWeeks={dismissedWeeks}
        onOpenFinalize={() => {
          setSettingsTab(null);
          setShowFinalize(true);
        }}
      />

      {/* Flex setup prompt */}
      <FlexSetupAlert
        onOpenSettings={() => {
          setShowFinalize(false);
          setSettingsTab("flex");
        }}
      />

      {/* Error banner */}
      {state.error && (
        <div className="flex items-center justify-between px-4 py-2 bg-danger/10 text-danger text-xs">
          <span>{state.error}</span>
          <button
            onClick={() => dispatch({ type: "SET_ERROR", payload: null })}
            className="hover:text-danger/70"
          >
            <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        </div>
      )}

      {settingsTab ? (
        <SettingsView onBack={() => setSettingsTab(null)} defaultTab={settingsTab} />
      ) : showFinalize ? (
        <FinalizeView
          onBack={() => setShowFinalize(false)}
          onMarkSubmitted={(weekStart) =>
            setDismissedWeeks((prev) => new Set([...prev, weekStart]))
          }
        />
      ) : (
        <>
          {/* Timer */}
          <div className="bg-bg-card border-b border-border">
            <Timer onStopRef={stopTimerRef} />
          </div>

          {/* Tab switcher */}
          <TabSwitcher active={activeTab} onChange={setActiveTab} />

          {/* Tab content */}
          {activeTab === "list" ? (
            <TimeEntryList onContinue={handleContinue} onStop={handleStop} />
          ) : (
            <AllocationView />
          )}
        </>
      )}
    </div>
  );
}
