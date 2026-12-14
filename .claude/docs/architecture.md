# Architecture

QTE Time Tracker is a macOS menu bar app for logging time to AgileDay. It uses Tauri v2 (Rust shell) with a React 19 frontend. There is no backend server — AgileDay is the database.

## Three Layers

### 1. Tauri Shell (`src-tauri/src/lib.rs`)

The Rust layer handles:

- **System tray menu**: Show, Continue, Stop, Sync (Cmd+R), New, Finalize (Cmd+F), Settings (Cmd+,), Quit
- **Window lifecycle**: show/hide toggle, Dock visibility (ActivationPolicy), window close = hide (not quit)
- **OAuth callback server**: Localhost HTTP server on `127.0.0.1:19847` captures OAuth redirect
- **Timer status**: `set_timer_status` Tauri command updates tray menu text and button states
- **Claude runner** (`src-tauri/src/claude_runner.rs`): runs Claude Code headless (`claude -p`) for the Claude assistant. Finds the CLI through the user's login shell (`$SHELL -ilc`, since GUI apps don't get the shell PATH) with fallbacks, and runs it locked down: `--tools ""` (no built-in tools), `--permission-mode dontAsk` + `--allowedTools` (read-only connector tools from the frontend), hooks disabled, empty working dir in the app cache, `--no-session-persistence`, `--max-budget-usd`, `--json-schema` for structured output, one run at a time, with a timeout. Commands: `claude_status`, `run_claude`, `set_claude_instructions` (custom instructions also used by the local API's hook text and `describe_timer` prompt).
- **Local API** (`src-tauri/src/local_api.rs`, opt-in via Settings → Integrations): HTTP server on `127.0.0.1:19848` so Claude Code and other local tools can read the running timer and set its description. Serves REST (`GET /v1/timer`, `PUT /v1/timer/description`), a plain-text context endpoint for a Claude Code `UserPromptSubmit` hook (`POST /v1/claude/context` with the hook's stdin JSON; throttled by `SessionTracker` to once per 30 min per Claude session and once per new timer) and a stateless MCP server (`POST /mcp`, Streamable HTTP, JSON responses) with `get_current_timer` / `set_timer_description` tools and a `describe_timer` prompt that has Claude gather the customer's meetings and Linear/ClickUp tasks since the timer started. All text tells Claude to describe only work for the timer's customer (`customerName` from the project). Rejects requests with an `Origin` header or a non-localhost `Host`, and writes need `Content-Type: application/json`. The module has no Tauri dependency; its unit tests run with `cargo test --lib`. React pushes a `TimerSnapshot` on every timer change (`update_local_api_timer`, from `src/hooks/useLocalApi.ts`); description changes come back as the `local-api-set-description` event. `set_local_api_enabled` binds the port the first time it's enabled; while disabled, requests get 403.
- **Plugin registration**: store, shell, http (with `unsafe-headers`), deep-link, updater, process, log

Communication between Rust and React uses Tauri events (`sync-data`, `tray-stop-timer`, `tray-continue-last`, `tray-open-settings`, `tray-open-finalize`, `local-api-set-description`) and Tauri commands (`invoke`).

### 2. React Frontend (`src/`)

Single-page app rendered in a Tauri webview window (450x700, resizable, overlay title bar).

```
src/
  App.tsx              — Root: auth gate → LoginScreen or AuthenticatedApp
  main.tsx             — React root + AppProvider
  api/                 — API abstraction (provider pattern, auth, types)
  components/          — 18 UI components (all .tsx)
  hooks/               — useTimer custom hook
  store/               — Context + useReducer state management
  utils/               — flex calc, week helpers, holiday set
  styles/index.css     — Tailwind CSS theme (custom colors)
```

### 3. API Abstraction (`src/api/`)

`ApiProvider` interface with two implementations:

| Implementation | File | Purpose |
|---|---|---|
| `AgileDayProvider` | `agileday.ts` | Real REST client with Bearer JWT, token refresh, HTTPS enforcement |
| `MockProvider` | `mock-core.ts` | In-memory storage with seeded data, injectable `EntryStore` (tests only) |

Provider is created in `context.tsx` based on auth state. If authenticated, `createAgileDayProvider()` is used. Otherwise `null` (login screen shown).

## Claude Assistant

`src/hooks/useClaudeAssist.ts` (mounted in `AppProvider`, exposed as `claude` on the context) drives it; prompts, schemas, result parsing, the schedule and the tool allowlist are pure functions in `src/utils/claude-assist.ts`. Settings persist in `claude-assist.json` (`src/store/claude-assist-store.ts`).

- **Additive only.** Users log one entry per customer per day, so Claude never rewrites a description: it returns items to add (`add: string[]`), which are deduplicated against what's there.
- **Timer**: while a timer runs and auto mode is on, a run is due one interval after start, then one interval after each run, doubling (up to 4×) after runs with nothing new. No run while one is busy or a suggestion is pending. The result (`TimerSuggestion.addition`) is shown as an editable line (`ClaudeTimerSuggestion`) and appended with `appendToDescription` only if it's still the same timer.
- **Today / this week** (`ClaudeFillModal`): the review lives in the hook (`review`: idle → running → ready → applying → applied, or error), so closing the modal keeps the run and the edits; the title-bar ✦ spins while busy and shows a dot when results wait. `startReview` fetches fresh entries, keeps editable work entries (`selectEditableEntries`: not SUBMITTED/APPROVED, not `summary-`, not ABSENCE/IDLE) and asks Claude for missing items. Suggestions become editable drafts (`draftsFromSuggestions`); `applyReview` takes `pendingChanges` (selected drafts, edited lines, minus what's already there), re-reads entries, merges with `mergeDescriptions` before PATCHing, then resyncs.
- **Cancel**: `cancelRun` → `cancel_claude` kills the `claude` process (`claude_runner::cancel`); the run resolves as "Cancelled" and the review goes back to idle.
- Blocked tools come back in `permission_denials`; Settings offers **Allow** for read-only-looking ones (`isReadOnlyTool`), stored in `extraAllowedTools`.

## State Management

Uses React Context + `useReducer` (no external state library).

**Context** (`src/store/context.tsx`): `AppProvider` wraps the app. Exposes `{ state, dispatch, api, isConnected, isAuthLoading, logout, onLogin }`.

**Reducer** (`src/store/reducer.ts`): Pure function, 18 action types. State shape:

```typescript
interface AppState {
  employee: Employee | null;
  projects: Project[];
  myProjectIds: string[];           // allocated projects
  projectOpeningMap: Record<string, string>;
  tasks: Task[];
  taskBillableById: Record<string, boolean>;
  entries: TimeEntry[];             // last 30 days + 30 days ahead
  allocations: Allocation[];
  allocationsFetchedAt: number | null;
  timer: TimerState;                // isRunning, description, projectId, taskId, startTime
  flexConfig: FlexConfig | null;
  flexEntries: TimeEntry[] | null;  // entries before the 30-day window (for flex calc)
  holidays: Holiday[];
  loading: boolean;
  error: string | null;
}
```

**Persistence** (via Tauri store plugin):
- `timer-store.ts` — running timer survives app quit/crash
- `flex-store.ts` — flex config (startDate + initialHours)
- Auth tokens stored in Tauri store (see auth section)

## Data Loading

On auth, `context.tsx` loads data in this order:

1. `getCurrentEmployee()` — user identity
2. `getProjects()` + `getMyProjects()` — in parallel, enriches projects with type from allocations
3. `getTimeEntries()` — last 30 days + 30 days ahead (local dates, not UTC)
4. Background: flex config → holidays → extended entries (if flex start is older than 30 days)
5. Background: task billable flags for all projects with entries

Sync can be re-triggered via tray menu (Cmd+R) or the `sync-data` event, which increments `syncCounter` and re-runs the data load effect.

## Timer Flow

1. User selects project + task (both required), optionally enters description
2. Start → `dispatch SET_TIMER { isRunning: true, startTime: now() }`
3. `useTimer` hook calculates elapsed from `now() - startTime` every second (no drift)
4. Tray menu shows elapsed time via `set_timer_status` Tauri command
5. Stop → capture timer state, `dispatch RESET_TIMER`, add local entry with `pending` sync status
6. `api.createTimeEntry()` — provider handles consolidation (see Entry Consolidation below)
7. On success: mark `synced`. On failure: mark `unsaved`, show error banner.

## Entry Consolidation

AgileDay stores one entry per project+task+date+description combination. The app shows individual sessions in the UI but consolidates on save:

- **0 existing matches**: create new entry
- **1 match**: PATCH — merge description, add minutes to existing total
- **Multiple matches**: create new entry with combined total, delete old duplicates

This logic lives in `agileday.ts` (`createTimeEntry` method).

## Window Behavior

- Window close hides the window (doesn't quit). Quit only via tray menu.
- When window is visible: app appears in Dock and Cmd+Tab.
- When hidden: app disappears from Dock (ActivationPolicy toggle in Rust).
- Title bar uses macOS overlay style with custom drag region.
