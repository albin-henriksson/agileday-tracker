/**
 * Claude assistant: writes time entry descriptions from the customer's meetings
 * and Linear/ClickUp tasks by running Claude Code headless (see
 * `src-tauri/src/claude_runner.rs`). This file holds the pure parts: prompts,
 * output schemas, result parsing, the schedule and the tool allowlist.
 */
import { mergeDescriptions } from "../api/agileday";
import type { Project, TimeEntry } from "../api/types";

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export type AssistModel = "haiku" | "sonnet" | "opus";

export interface ClaudeAssistSettings {
  /** Suggest a description for the running timer on a schedule */
  autoTimer: boolean;
  intervalMinutes: number;
  model: AssistModel;
  /** Added to every prompt, e.g. "Write in Swedish. DHL = Linear team PIL." */
  customInstructions: string;
  /** Tools the user allowed on top of the defaults (from blocked-tool prompts) */
  extraAllowedTools: string[];
}

export const DEFAULT_ASSIST_SETTINGS: ClaudeAssistSettings = {
  autoTimer: false,
  intervalMinutes: 30,
  model: "sonnet",
  customInstructions: "",
  extraAllowedTools: [],
};

export const INTERVAL_OPTIONS = [15, 30, 60] as const;

/** Spend caps per run, passed to `claude --max-budget-usd`. */
export const TIMER_BUDGET_USD = 0.5;
export const ENTRIES_BUDGET_USD = { day: 1, week: 2 } as const;
export const RUN_TIMEOUT_SECS = { timer: 300, day: 420, week: 900 } as const;

// ---------------------------------------------------------------------------
// Tool allowlist (read-only)
// ---------------------------------------------------------------------------

/**
 * Read-only tools of the connectors we use. Claude Code names claude.ai
 * connectors `mcp__claude_ai_<Name>__<tool>`; servers added by hand get the
 * name they were added with, so the common variants are listed too. Tools that
 * don't exist are simply ignored by Claude Code.
 */
const CONNECTORS: { servers: string[]; tools: string[] }[] = [
  {
    servers: ["claude_ai_Granola", "Granola", "granola"],
    tools: [
      "search_meetings",
      "get_meetings",
      "search_transcripts",
      "get_meeting_transcript",
      "list_meeting_folders",
      "get_account_info",
    ],
  },
  {
    servers: ["claude_ai_Google_Calendar", "Google_Calendar", "google-calendar"],
    tools: ["list_events", "search_events", "get_event", "list_calendars"],
  },
  {
    servers: ["claude_ai_Linear", "Linear", "linear"],
    tools: [
      "list_issues",
      "get_issue",
      "list_comments",
      "list_projects",
      "get_project",
      "list_teams",
      "get_team",
      "list_users",
      "get_user",
      "list_issue_statuses",
      "list_cycles",
    ],
  },
  {
    servers: ["claude_ai_ClickUp", "ClickUp", "clickup"],
    tools: [
      "clickup_search",
      "clickup_filter_tasks",
      "clickup_get_task",
      "clickup_get_task_comments",
      "clickup_get_threaded_comments",
      "clickup_get_workspace_hierarchy",
      "clickup_get_list",
      "clickup_get_folder",
      "clickup_get_space",
      "clickup_get_user",
      "clickup_find_member_by_name",
      "clickup_get_time_entries",
    ],
  },
];

export function defaultAllowedTools(): string[] {
  return CONNECTORS.flatMap(({ servers, tools }) =>
    servers.flatMap((server) => tools.map((tool) => `mcp__${server}__${tool}`))
  );
}

export function allowedTools(settings: ClaudeAssistSettings): string[] {
  return [...new Set([...defaultAllowedTools(), ...settings.extraAllowedTools])];
}

const READ_ONLY_VERBS = ["get", "list", "search", "find", "filter", "query", "read", "fetch"];

/**
 * Whether a tool name looks read-only, judged by its verb. Used to decide which
 * blocked tools get a one-click "Allow" — anything else must be added by hand.
 */
export function isReadOnlyTool(name: string): boolean {
  if (!name.startsWith("mcp__")) return false;
  const tool = name.split("__").pop() ?? "";
  const verb = tool
    .replace(/^clickup_/, "")
    .split("_")[0]
    .toLowerCase();
  return READ_ONLY_VERBS.includes(verb) || tool === "whoami";
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

/** Kept in line with DESCRIPTION_GUIDELINES in `local_api.rs`. */
export const INVOICE_RULES = [
  "Descriptions are invoice text the customer reads: short (a few words up to one sentence per item), outcome-focused and customer-readable.",
  "No file names, internal jargon, ticket chatter, secrets or personal data. A ticket ID is fine when the customer uses it.",
  "Write in the same language as the existing description (English if there is none).",
  "Only use what clearly belongs to that customer. When unsure, leave it out. Skip internal work and other customers.",
  "Only read from your tools. Never create, change or comment on anything.",
].join("\n- ");

function instructionsBlock(customInstructions: string): string {
  const text = customInstructions.trim();
  return text ? `\n\nMy own instructions (follow them):\n${text}` : "";
}

export interface TimerPromptInput {
  customerName: string | null;
  projectName: string | null;
  taskName: string | null;
  description: string;
  /** ISO start time */
  startTime: string;
  /** Local start time "09:12" */
  startTimeLocal: string;
  /** Local "now", e.g. "2026-12-14 10:45" */
  nowLocal: string;
  /** Local time of the previous run for this timer, if any */
  previousRunLocal: string | null;
}

export function buildTimerPrompt(input: TimerPromptInput, customInstructions: string): string {
  const customer = input.customerName || `project ${input.projectName ?? "unknown"}`;
  const current = input.description.trim() ? `"${input.description.trim()}"` : "(empty)";
  const since = input.previousRunLocal
    ? `It was last checked at ${input.previousRunLocal}; only look for what happened after that.`
    : "";
  return `You add to the description of a running timer in my time tracker (AgileDay). It's ${input.nowLocal} now. I log one entry per customer per day, and the description says what I did that day.

Timer: customer "${customer}", project "${input.projectName ?? "unknown"}", task "${input.taskName ?? "unknown"}", started ${input.startTimeLocal} (${input.startTime}).
Current description: ${current}

Find what I did for ${customer} from ${input.startTimeLocal} until now, using these sources if you have them:
1. Meetings with ${customer} in that window — meeting notes (e.g. Granola) or calendar (e.g. Google Calendar).
2. Linear and ClickUp tasks belonging to ${customer} that I worked on, commented on or moved in that window.
${since}
Be quick: a few targeted searches, not a full review.

Rules:
- ${INVOICE_RULES}
- Only add. Never repeat, reword or replace what the description already says; I keep that as it is.
- Each item is a short phrase (e.g. "Weekly sync with product team", "LIN-123 checkout fix"). At most 3.
- If the description already covers the work, or you found nothing for ${customer}, answer with no items.${instructionsBlock(customInstructions)}

Answer with: add (the new items, without leading dashes; empty if nothing new) and sources (short labels of the meetings/tasks you used, e.g. "Meeting: DHL weekly sync", "LIN-123").`;
}

export const TIMER_SCHEMA = {
  type: "object",
  properties: {
    add: { type: "array", items: { type: "string" } },
    sources: { type: "array", items: { type: "string" } },
  },
  required: ["add", "sources"],
  additionalProperties: false,
};

export type EntriesScope = "day" | "week";

export interface PromptEntry {
  id: string;
  date: string;
  customerName: string | null;
  projectName: string;
  taskName: string | null;
  minutes: number;
  description: string;
}

function hours(minutes: number): string {
  return `${Math.round((minutes / 60) * 100) / 100}h`;
}

export function buildEntriesPrompt(
  entries: PromptEntry[],
  scopeLabel: string,
  customInstructions: string
): string {
  const list = entries
    .map((e) => {
      const desc = e.description.trim() ? e.description.trim().replace(/\n/g, " / ") : "(empty)";
      return `- id ${e.id} | ${e.date} | customer "${e.customerName ?? "unknown"}" | project "${e.projectName}" | task "${e.taskName ?? "unknown"}" | ${hours(e.minutes)} | description: ${desc}`;
    })
    .join("\n");
  const dates = [...new Set(entries.map((e) => e.date))].sort();
  const range = dates.length > 1 ? `${dates[0]} to ${dates[dates.length - 1]}` : dates[0];
  return `You add to the descriptions of my time entries in AgileDay for ${scopeLabel}. I usually log one entry per customer per day; its description is a list of items saying what I did that day.

Entries:
${list}

For each entry, find what I did for that entry's customer on that date, using these sources if you have them:
1. Meetings with the customer — meeting notes (e.g. Granola) or calendar (e.g. Google Calendar).
2. Linear and ClickUp tasks belonging to the customer that I worked on, commented on or moved that day.
Search once for the whole range (${range}) per source, then match results to entries by customer and date — don't search per entry.

Rules:
- ${INVOICE_RULES}
- Only add. Never repeat, reword or replace what an entry already says; I keep that as it is.
- Each item is a short phrase (e.g. "Weekly sync with product team", "LIN-123 checkout fix"). At most 5 per entry.
- In the rare case a customer has more than one entry on a day, put each item on the entry it fits best, once.
- Leave entries alone when you find nothing for them; don't invent work to fill the hours.${instructionsBlock(customInstructions)}

Answer with suggestions: one per entry you'd change, with entryId, add (new description items, each a short line without a leading dash) and sources (short labels of the meetings/tasks used).`;
}

export const ENTRIES_SCHEMA = {
  type: "object",
  properties: {
    suggestions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          entryId: { type: "string" },
          add: { type: "array", items: { type: "string" } },
          sources: { type: "array", items: { type: "string" } },
        },
        required: ["entryId", "add", "sources"],
        additionalProperties: false,
      },
    },
  },
  required: ["suggestions"],
  additionalProperties: false,
};

// ---------------------------------------------------------------------------
// Entry selection
// ---------------------------------------------------------------------------

const LOCKED = new Set(["SUBMITTED", "APPROVED"]);
const NON_WORK = new Set(["ABSENCE", "IDLE"]);

/**
 * Entries Claude may complement: in range, editable (not submitted/approved),
 * real AgileDay entries (not timesheet summaries), and not absence/idle time.
 */
export function selectEditableEntries(
  entries: TimeEntry[],
  projects: Project[],
  from: string,
  to: string
): TimeEntry[] {
  const typeById = new Map(projects.map((p) => [p.id, p.projectType]));
  return entries.filter((e) => {
    if (e.date < from || e.date > to) return false;
    if (LOCKED.has(e.status)) return false;
    if (e.id.startsWith("summary-")) return false;
    const type = e.projectType ?? typeById.get(e.projectId);
    return !(type && NON_WORK.has(type));
  });
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export interface RunOutput {
  structured: unknown;
  isError: boolean;
  error: string | null;
  costUsd: number | null;
  deniedTools: string[];
}

/** Parse `claude -p --output-format json` output. */
export function parseRunOutput(raw: string): RunOutput {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {
      structured: null,
      isError: true,
      error: "Claude Code returned something that isn't JSON",
      costUsd: null,
      deniedTools: [],
    };
  }
  const denials = Array.isArray(parsed.permission_denials) ? parsed.permission_denials : [];
  const deniedTools = [
    ...new Set(
      denials
        .map((d) =>
          typeof d === "string"
            ? d
            : d && typeof d === "object"
              ? ((d as Record<string, unknown>).tool_name ??
                (d as Record<string, unknown>).toolName)
              : undefined
        )
        .filter((n): n is string => typeof n === "string" && n.length > 0)
    ),
  ];
  const isError = parsed.is_error === true || parsed.subtype !== "success";
  const structured = parsed.structured_output ?? null;
  let error: string | null = null;
  if (isError) {
    const subtype = typeof parsed.subtype === "string" ? parsed.subtype : "error";
    error =
      subtype === "error_max_budget_usd"
        ? "Stopped at the spending cap for one run"
        : typeof parsed.result === "string" && parsed.result
          ? parsed.result
          : `Claude Code stopped (${subtype})`;
  } else if (structured === null) {
    error = "Claude didn't return a structured answer";
  }
  return {
    structured,
    isError: isError || structured === null,
    error,
    costUsd: typeof parsed.total_cost_usd === "number" ? parsed.total_cost_usd : null,
    deniedTools,
  };
}

const MAX_TIMER_DESCRIPTION = 500;
const MAX_ITEM_CHARS = 200;
const MAX_ITEMS_PER_ENTRY = 5;

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function cleanSources(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((s): s is string => typeof s === "string")
    .map(oneLine)
    .filter(Boolean)
    .slice(0, 10);
}

export interface TimerSuggestion {
  /** Text to add to the timer's description, e.g. "Weekly sync; LIN-123 fix" */
  addition: string;
  sources: string[];
}

const TIMER_ITEM_SEPARATOR = "; ";
const MAX_TIMER_ITEMS = 3;

/** Whether `item` is already said in `description` (case- and space-insensitive). */
function alreadySaid(description: string, item: string): boolean {
  const haystack = oneLine(description).toLowerCase();
  return haystack.length > 0 && haystack.includes(oneLine(item).toLowerCase());
}

/** A usable timer suggestion, or null when Claude found nothing new. */
export function parseTimerResult(
  structured: unknown,
  currentDescription: string
): TimerSuggestion | null {
  if (!structured || typeof structured !== "object") return null;
  const r = structured as Record<string, unknown>;
  if (!Array.isArray(r.add)) return null;
  const items: string[] = [];
  for (const raw of r.add) {
    if (typeof raw !== "string") continue;
    const item = oneLine(raw)
      .replace(/^[-•*]\s*/, "")
      .replace(/[;.]+$/, "");
    if (!item || item.length > MAX_ITEM_CHARS) continue;
    if (alreadySaid(currentDescription, item)) continue;
    if (items.some((i) => i.toLowerCase() === item.toLowerCase())) continue;
    if (items.length < MAX_TIMER_ITEMS) items.push(item);
  }
  if (items.length === 0) return null;
  return { addition: items.join(TIMER_ITEM_SEPARATOR), sources: cleanSources(r.sources) };
}

/**
 * The timer description with `addition` appended. The existing text is kept
 * as it is; the result is capped at the API's 500 characters.
 */
export function appendToDescription(current: string, addition: string): string {
  const base = oneLine(current);
  const extra = oneLine(addition).replace(/^[;,]\s*/, "");
  if (!extra) return base;
  const joined = base ? `${base.replace(/[;,]$/, "")}${TIMER_ITEM_SEPARATOR}${extra}` : extra;
  return joined.slice(0, MAX_TIMER_DESCRIPTION);
}

export interface EntrySuggestion {
  entryId: string;
  /** New items, without leading dashes, not already in the description */
  add: string[];
  sources: string[];
}

const normalizeItem = (line: string) =>
  oneLine(line.startsWith("- ") ? line.slice(2) : line).toLowerCase();

/** Valid suggestions for known entries, with duplicates of existing items removed. */
export function parseEntriesResult(
  structured: unknown,
  entries: Pick<TimeEntry, "id" | "description">[]
): EntrySuggestion[] {
  if (!structured || typeof structured !== "object") return [];
  const raw = (structured as Record<string, unknown>).suggestions;
  if (!Array.isArray(raw)) return [];
  const byId = new Map(entries.map((e) => [e.id, e]));
  const result = new Map<string, EntrySuggestion>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const s = item as Record<string, unknown>;
    const entry = typeof s.entryId === "string" ? byId.get(s.entryId) : undefined;
    if (!entry || !Array.isArray(s.add)) continue;
    const existing = new Set(entry.description.split("\n").map(normalizeItem).filter(Boolean));
    const prev = result.get(entry.id);
    const add = prev?.add ?? [];
    for (const line of s.add) {
      if (typeof line !== "string") continue;
      const cleaned = oneLine(line).replace(/^[-•*]\s*/, "");
      const key = cleaned.toLowerCase();
      if (!cleaned || cleaned.length > MAX_ITEM_CHARS || existing.has(key)) continue;
      if (add.some((a) => a.toLowerCase() === key)) continue;
      if (add.length < MAX_ITEMS_PER_ENTRY) add.push(cleaned);
    }
    if (add.length === 0) continue;
    result.set(entry.id, {
      entryId: entry.id,
      add,
      sources: [...new Set([...(prev?.sources ?? []), ...cleanSources(s.sources)])],
    });
  }
  return [...result.values()];
}

/** The description after adding Claude's items, in the app's "- item" format. */
export function applyAdditions(existing: string, add: string[]): string {
  return add.reduce((desc, line) => mergeDescriptions(desc, line), existing);
}

/** Existing description items without their leading dashes, for display. */
export function descriptionItems(description: string): string[] {
  return description
    .split("\n")
    .map((l) => oneLine(l).replace(/^-\s*/, ""))
    .filter(Boolean);
}

/**
 * The user's editable version of what Claude wants to add to one entry. Lines
 * can be changed, removed or added before anything is saved.
 */
export interface EntryDraft {
  entryId: string;
  lines: string[];
  selected: boolean;
  sources: string[];
}

export type Drafts = Record<string, EntryDraft>;

export function draftsFromSuggestions(suggestions: EntrySuggestion[]): Drafts {
  return Object.fromEntries(
    suggestions.map((s) => [
      s.entryId,
      { entryId: s.entryId, lines: [...s.add], selected: true, sources: s.sources },
    ])
  );
}

/** The lines that will actually be added: trimmed, non-empty, not already there. */
export function draftAdditions(existingDescription: string, draft: EntryDraft): string[] {
  const existing = new Set(descriptionItems(existingDescription).map((l) => l.toLowerCase()));
  const result: string[] = [];
  for (const line of draft.lines) {
    const cleaned = oneLine(line).replace(/^[-•*]\s*/, "");
    const key = cleaned.toLowerCase();
    if (!cleaned || existing.has(key) || result.some((r) => r.toLowerCase() === key)) continue;
    result.push(cleaned);
  }
  return result;
}

/** Selected drafts that would add at least one line, with what they add. */
export function pendingChanges(
  drafts: Drafts,
  entries: Pick<PromptEntry, "id" | "description">[]
): { entryId: string; add: string[] }[] {
  return entries.flatMap((e) => {
    const draft = drafts[e.id];
    if (!draft?.selected) return [];
    const add = draftAdditions(e.description, draft);
    return add.length ? [{ entryId: e.id, add }] : [];
  });
}

// ---------------------------------------------------------------------------
// Schedule
// ---------------------------------------------------------------------------

/**
 * When the next automatic timer run is due. First run one interval after the
 * timer started; then one interval after the previous run, doubling (up to 4×)
 * after runs that found nothing new, so quiet periods cost less.
 */
export function nextTimerRunAt(
  startMs: number,
  intervalMinutes: number,
  lastRunAtMs: number | null,
  consecutiveEmpty: number
): number {
  const interval = intervalMinutes * 60_000;
  const backoff = 2 ** Math.min(Math.max(consecutiveEmpty, 0), 2);
  return (lastRunAtMs ?? startMs) + interval * (lastRunAtMs === null ? 1 : backoff);
}

export function formatLocalTime(d: Date): string {
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function formatLocalDateTime(d: Date): string {
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return `${date} ${formatLocalTime(d)}`;
}
