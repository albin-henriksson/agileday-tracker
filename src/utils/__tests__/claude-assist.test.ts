import { describe, it, expect } from "vitest";
import {
  DEFAULT_ASSIST_SETTINGS,
  ENTRIES_SCHEMA,
  TIMER_SCHEMA,
  allowedTools,
  appendToDescription,
  applyAdditions,
  buildEntriesPrompt,
  descriptionItems,
  draftAdditions,
  draftsFromSuggestions,
  pendingChanges,
  buildTimerPrompt,
  defaultAllowedTools,
  isReadOnlyTool,
  nextTimerRunAt,
  parseEntriesResult,
  parseRunOutput,
  parseTimerResult,
  selectEditableEntries,
  type PromptEntry,
  type TimerPromptInput,
} from "../claude-assist";
import type { Project, TimeEntry } from "../../api/types";

const timerInput: TimerPromptInput = {
  customerName: "DHL",
  projectName: "DHL - PIL",
  taskName: "Development",
  description: "Release planning",
  startTime: "2026-12-14T08:00:00.000Z",
  startTimeLocal: "09:00",
  nowLocal: "2026-12-14 10:30",
  previousRunLocal: null,
};

function entry(overrides: Partial<TimeEntry> = {}): TimeEntry {
  return {
    id: "e1",
    description: "- Release planning",
    projectId: "p1",
    date: "2026-12-14",
    startTime: "2026-12-14T08:00:00Z",
    minutes: 90,
    status: "SAVED",
    syncStatus: "synced",
    ...overrides,
  };
}

describe("allowlist", () => {
  it("covers read tools of each connector under claude.ai naming", () => {
    const tools = defaultAllowedTools();
    expect(tools).toContain("mcp__claude_ai_Granola__search_meetings");
    expect(tools).toContain("mcp__claude_ai_Google_Calendar__list_events");
    expect(tools).toContain("mcp__claude_ai_Linear__list_issues");
    expect(tools).toContain("mcp__claude_ai_ClickUp__clickup_filter_tasks");
  });

  it("contains only read-only tools", () => {
    for (const tool of defaultAllowedTools()) expect(isReadOnlyTool(tool), tool).toBe(true);
  });

  it("adds the user's extra tools without duplicates", () => {
    const tools = allowedTools({
      ...DEFAULT_ASSIST_SETTINGS,
      extraAllowedTools: ["mcp__x__get_thing", "mcp__claude_ai_Linear__list_issues"],
    });
    expect(tools).toContain("mcp__x__get_thing");
    expect(tools.filter((t) => t === "mcp__claude_ai_Linear__list_issues")).toHaveLength(1);
  });

  it("classifies tools by verb", () => {
    expect(isReadOnlyTool("mcp__claude_ai_Linear__get_issue")).toBe(true);
    expect(isReadOnlyTool("mcp__claude_ai_ClickUp__clickup_search")).toBe(true);
    expect(isReadOnlyTool("mcp__claude_ai_Linear__save_issue")).toBe(false);
    expect(isReadOnlyTool("mcp__claude_ai_ClickUp__clickup_create_task")).toBe(false);
    expect(isReadOnlyTool("mcp__claude_ai_Granola__update_private_notes")).toBe(false);
    expect(isReadOnlyTool("Bash")).toBe(false);
  });
});

describe("buildTimerPrompt", () => {
  it("scopes the search to the customer and the timer window", () => {
    const p = buildTimerPrompt(timerInput, "");
    expect(p).toContain('customer "DHL"');
    expect(p).toContain("Find what I did for DHL from 09:00 until now");
    expect(p).toContain("Meetings with DHL");
    expect(p).toContain("Linear and ClickUp tasks belonging to DHL");
    expect(p).toContain('Current description: "Release planning"');
    expect(p).toContain("Never create, change or comment on anything");
    expect(p).toContain("one entry per customer per day");
    expect(p).toContain("Only add. Never repeat, reword or replace");
    expect(p).not.toContain("My own instructions");
  });

  it("includes custom instructions and the previous run", () => {
    const p = buildTimerPrompt(
      { ...timerInput, previousRunLocal: "10:00" },
      "  Write in Swedish.\nDHL = Linear team PIL  "
    );
    expect(p).toContain(
      "My own instructions (follow them):\nWrite in Swedish.\nDHL = Linear team PIL"
    );
    expect(p).toContain("last checked at 10:00; only look for what happened after that");
  });

  it("falls back to the project when the customer is unknown", () => {
    expect(buildTimerPrompt({ ...timerInput, customerName: null }, "")).toContain(
      'customer "project DHL - PIL"'
    );
  });
});

describe("buildEntriesPrompt", () => {
  const entries: PromptEntry[] = [
    {
      id: "a",
      date: "2026-12-14",
      customerName: "DHL",
      projectName: "DHL - PIL",
      taskName: "Development",
      minutes: 150,
      description: "- Release planning\n- Bug fixes",
    },
    {
      id: "b",
      date: "2026-12-15",
      customerName: "Acme",
      projectName: "Acme Web",
      taskName: null,
      minutes: 60,
      description: "",
    },
  ];

  it("lists entries with ids, customers and current descriptions", () => {
    const p = buildEntriesPrompt(entries, "this week", "Use ticket IDs");
    expect(p).toContain(
      'id a | 2026-12-14 | customer "DHL" | project "DHL - PIL" | task "Development" | 2.5h | description: - Release planning / - Bug fixes'
    );
    expect(p).toContain('id b | 2026-12-15 | customer "Acme"');
    expect(p).toContain("description: (empty)");
    expect(p).toContain("Search once for the whole range (2026-12-14 to 2026-12-15)");
    expect(p).toContain("Use ticket IDs");
    expect(p).toContain("one entry per customer per day");
    expect(p).toContain("Only add. Never repeat, reword or replace");
  });
});

describe("selectEditableEntries", () => {
  const projects: Project[] = [
    { id: "p1", name: "DHL", color: "#000", projectType: "EXTERNAL" },
    { id: "vac", name: "Vacation", color: "#000", projectType: "ABSENCE" },
  ];

  it("keeps editable work entries in range", () => {
    const list = [
      entry({ id: "ok" }),
      entry({ id: "old", date: "2026-12-01" }),
      entry({ id: "submitted", status: "SUBMITTED" }),
      entry({ id: "approved", status: "APPROVED" }),
      entry({ id: "summary-p1-2026-12-14" }),
      entry({ id: "vacation", projectId: "vac" }),
      entry({ id: "idle", projectType: "IDLE" }),
      entry({ id: "change", status: "CHANGE_REQUESTED" }),
    ];
    expect(
      selectEditableEntries(list, projects, "2026-12-14", "2026-12-20").map((e) => e.id)
    ).toEqual(["ok", "change"]);
  });
});

describe("parseRunOutput", () => {
  it("reads structured output, cost and blocked tools", () => {
    const out = parseRunOutput(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "{}",
        structured_output: { changed: false },
        total_cost_usd: 0.042,
        permission_denials: [
          { tool_name: "mcp__claude_ai_Linear__list_issues", tool_use_id: "1", tool_input: {} },
          { tool_name: "mcp__claude_ai_Linear__list_issues", tool_use_id: "2", tool_input: {} },
        ],
      })
    );
    expect(out.isError).toBe(false);
    expect(out.structured).toEqual({ changed: false });
    expect(out.costUsd).toBe(0.042);
    expect(out.deniedTools).toEqual(["mcp__claude_ai_Linear__list_issues"]);
  });

  it("explains budget stops and other errors", () => {
    const budget = parseRunOutput(
      JSON.stringify({ subtype: "error_max_budget_usd", is_error: true, total_cost_usd: 0.51 })
    );
    expect(budget.isError).toBe(true);
    expect(budget.error).toContain("spending cap");
    expect(parseRunOutput("not json").error).toContain("isn't JSON");
    const noStructured = parseRunOutput(JSON.stringify({ subtype: "success", is_error: false }));
    expect(noStructured.isError).toBe(true);
  });
});

describe("parseTimerResult", () => {
  it("joins new, cleaned items into one addition", () => {
    expect(
      parseTimerResult(
        {
          add: [" - Weekly sync with DHL. ", "release planning", "LIN-123  checkout fix", 3],
          sources: ["Meeting: DHL sync", 3],
        },
        "Release planning"
      )
    ).toEqual({
      addition: "Weekly sync with DHL; LIN-123 checkout fix",
      sources: ["Meeting: DHL sync"],
    });
  });

  it("returns null when nothing new is found", () => {
    expect(parseTimerResult({ add: [], sources: [] }, "")).toBeNull();
    expect(parseTimerResult({ add: ["Same thing"], sources: [] }, "did same  THING")).toBeNull();
    expect(parseTimerResult({ add: ["  ", "a".repeat(201)], sources: [] }, "")).toBeNull();
    expect(parseTimerResult({ changed: true, description: "old shape" }, "")).toBeNull();
    expect(parseTimerResult(null, "")).toBeNull();
  });

  it("caps the number of items", () => {
    const r = parseTimerResult({ add: ["a", "b", "c", "d"], sources: [] }, "");
    expect(r?.addition).toBe("a; b; c");
  });
});

describe("appendToDescription", () => {
  it("keeps the existing text and appends the addition", () => {
    expect(appendToDescription("Release planning", "Weekly sync")).toBe(
      "Release planning; Weekly sync"
    );
    expect(appendToDescription("Release planning;", " ; Weekly sync ")).toBe(
      "Release planning; Weekly sync"
    );
    expect(appendToDescription("", "Weekly sync")).toBe("Weekly sync");
    expect(appendToDescription("Keep", "   ")).toBe("Keep");
    expect(appendToDescription("x".repeat(490), "y".repeat(50))).toHaveLength(500);
  });
});

describe("parseEntriesResult", () => {
  const entries = [
    { id: "a", description: "- Release planning\n- Bug fixes" },
    { id: "b", description: "" },
  ];

  it("keeps new items for known entries only", () => {
    const result = parseEntriesResult(
      {
        suggestions: [
          {
            entryId: "a",
            add: ["- Weekly sync with DHL", "release planning", "  "],
            sources: ["Meeting"],
          },
          { entryId: "b", add: ["Checkout redesign (ACME-12)"], sources: ["ACME-12"] },
          { entryId: "unknown", add: ["Something"], sources: [] },
          { entryId: "b", add: ["Checkout redesign (ACME-12)", "Deploy"], sources: ["ACME-13"] },
        ],
      },
      entries
    );
    expect(result).toEqual([
      { entryId: "a", add: ["Weekly sync with DHL"], sources: ["Meeting"] },
      {
        entryId: "b",
        add: ["Checkout redesign (ACME-12)", "Deploy"],
        sources: ["ACME-12", "ACME-13"],
      },
    ]);
  });

  it("drops suggestions with nothing new and caps items", () => {
    const result = parseEntriesResult(
      {
        suggestions: [
          { entryId: "a", add: ["Bug fixes"], sources: [] },
          { entryId: "b", add: ["1", "2", "3", "4", "5", "6", "x".repeat(201)], sources: [] },
        ],
      },
      entries
    );
    expect(result).toHaveLength(1);
    expect(result[0].add).toEqual(["1", "2", "3", "4", "5"]);
  });
});

describe("applyAdditions", () => {
  it("adds items in the app's bullet format", () => {
    expect(applyAdditions("Release planning", ["Weekly sync"])).toBe(
      "- Release planning\n- Weekly sync"
    );
    expect(applyAdditions("", ["A", "B"])).toBe("- A\n- B");
  });
});

describe("drafts", () => {
  const suggestions = [
    { entryId: "a", add: ["Weekly sync", "Deploy"], sources: ["Meeting"] },
    { entryId: "b", add: ["Checkout"], sources: [] },
  ];

  it("start selected with Claude's lines", () => {
    const drafts = draftsFromSuggestions(suggestions);
    expect(drafts.a).toEqual({
      entryId: "a",
      lines: ["Weekly sync", "Deploy"],
      selected: true,
      sources: ["Meeting"],
    });
    // Editing a draft doesn't touch the suggestion
    drafts.a.lines[0] = "Edited";
    expect(suggestions[0].add[0]).toBe("Weekly sync");
  });

  it("add only edited, non-empty lines that aren't there yet", () => {
    const draft = {
      entryId: "a",
      lines: ["- Weekly sync with DHL ", "", "Release planning", "weekly sync with dhl", "New"],
      selected: true,
      sources: [],
    };
    expect(draftAdditions("- Release planning\n- Bug fixes", draft)).toEqual([
      "Weekly sync with DHL",
      "New",
    ]);
  });

  it("collect changes for selected drafts only", () => {
    const drafts = draftsFromSuggestions(suggestions);
    drafts.b.selected = false;
    drafts.a.lines = ["Weekly sync", ""];
    const entries = [
      { id: "a", description: "- Release planning" },
      { id: "b", description: "" },
      { id: "c", description: "" },
    ];
    expect(pendingChanges(drafts, entries)).toEqual([{ entryId: "a", add: ["Weekly sync"] }]);
    drafts.a.lines = ["release planning"];
    expect(pendingChanges(drafts, entries)).toEqual([]);
  });

  it("split descriptions into items for display", () => {
    expect(descriptionItems("- A\n\n  - B  \nC")).toEqual(["A", "B", "C"]);
    expect(descriptionItems("")).toEqual([]);
  });
});

describe("nextTimerRunAt", () => {
  const start = 1_000_000;
  const min = 60_000;
  it("runs one interval after start, then after each run", () => {
    expect(nextTimerRunAt(start, 30, null, 0)).toBe(start + 30 * min);
    expect(nextTimerRunAt(start, 30, start + 31 * min, 0)).toBe(start + 61 * min);
  });

  it("backs off after empty runs, up to 4x", () => {
    const last = start + 30 * min;
    expect(nextTimerRunAt(start, 30, last, 1)).toBe(last + 60 * min);
    expect(nextTimerRunAt(start, 30, last, 2)).toBe(last + 120 * min);
    expect(nextTimerRunAt(start, 30, last, 7)).toBe(last + 120 * min);
  });
});

describe("schemas", () => {
  it("require the fields the parsers read", () => {
    expect(TIMER_SCHEMA.required).toEqual(["add", "sources"]);
    expect(ENTRIES_SCHEMA.properties.suggestions.items.required).toEqual([
      "entryId",
      "add",
      "sources",
    ]);
  });
});
