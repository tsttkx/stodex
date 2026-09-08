import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Session } from "@opencode-ai/sdk/v2"
import {
  aggregateInsightsData,
  buildInsightsSessionMeta,
  detectMultiClauding,
  extractSessionFacets,
  generateInsightsUsageReport,
  generateNarrativeInsights,
} from "../src-ink/claude-insights"
import { generateInsightsHtmlReport } from "../src-ink/claude-insights-report"
import type { MessageBundle } from "../src-ink/state"

test("Claude insights maps Stodex messages into the source session metadata fields", () => {
  const start = Date.UTC(2026, 0, 1, 9)
  const session = {
    id: "session-insights",
    directory: "D:\\project",
    title: "Implement insights",
    time: { created: start, updated: start + 5 * 60_000 },
  } as Session
  const messages = [
    user(session.id, start, "Implement the report"),
    assistant(session.id, start + 10_000, [
      tool("Edit", { file_path: "src/app.ts", old_string: "a\n", new_string: "a\nb\n" }),
      tool("Write", { file_path: "src/new.ts", content: "one\ntwo" }),
      tool("bash", { command: "git commit -m report && git push" }, "exit code 1"),
      tool("Task", {}),
      tool("mcp__search__query", {}),
      tool("WebSearch", {}),
      tool("WebFetch", {}),
    ]),
    user(session.id, start + 30_000, "[Request interrupted by user] try again"),
  ]

  const meta = buildInsightsSessionMeta(session, messages)
  expect(meta).toMatchObject({
    session_id: session.id,
    project_path: "D:\\project",
    duration_minutes: 5,
    user_message_count: 2,
    assistant_message_count: 1,
    git_commits: 1,
    git_pushes: 1,
    input_tokens: 100,
    output_tokens: 25,
    first_prompt: "Implement the report",
    user_interruptions: 1,
    user_response_times: [20],
    tool_errors: 1,
    tool_error_categories: { "Command Failed": 1 },
    uses_task_agent: true,
    uses_mcp: true,
    uses_web_search: true,
    uses_web_fetch: true,
    files_modified: 2,
  })
  expect(meta.languages).toEqual({ TypeScript: 2 })
  expect(meta.lines_added).toBe(3)
  expect(meta.lines_removed).toBe(0)
  expect(meta.tool_counts).toMatchObject({ Edit: 1, Write: 1, bash: 1, Task: 1, WebSearch: 1, WebFetch: 1 })
})

test("Claude insights aggregates source totals and preserves multi-clauding detection", () => {
  const start = Date.UTC(2026, 0, 1, 9)
  const first = buildInsightsSessionMeta(
    { id: "s1", directory: "D:\\one", title: "One", time: { created: start, updated: start + 60_000 } } as Session,
    [user("s1", start, "one"), assistant("s1", start + 1_000, [])],
  )
  const second = buildInsightsSessionMeta(
    { id: "s2", directory: "D:\\two", title: "Two", time: { created: start + 5_000, updated: start + 65_000 } } as Session,
    [user("s2", start + 5_000, "two"), assistant("s2", start + 6_000, [])],
  )
  first.user_message_timestamps.push(new Date(start + 10_000).toISOString())
  const data = aggregateInsightsData([first, second])
  expect(data).toMatchObject({
    total_sessions: 2,
    total_messages: 2,
    total_input_tokens: 200,
    total_output_tokens: 50,
    days_active: 1,
    messages_per_day: 2,
    projects: { "D:\\one": 1, "D:\\two": 1 },
    multi_clauding: { overlap_events: 1, sessions_involved: 2, user_messages_during: 3 },
  })
  expect(detectMultiClauding([first, second])).toEqual(data.multi_clauding)
})

test("Claude insights uses the source facet prompt and aggregates validated facet fields", async () => {
  const start = Date.UTC(2026, 0, 1, 9)
  const session = {
    id: "facet-session",
    directory: "D:\\project",
    title: "Facet session",
    time: { created: start, updated: start + 5 * 60_000 },
  } as Session
  const messages = [
    user(session.id, start, "Please fix the bug"),
    assistant(session.id, start + 1_000, []),
    user(session.id, start + 10_000, "Great, that works"),
  ]
  const prompts: string[] = []
  const facets = await extractSessionFacets(session, messages, async (prompt) => {
    prompts.push(prompt)
    return JSON.stringify({
      underlying_goal: "Fix the bug",
      goal_categories: { fix_bug: 1 },
      outcome: "fully_achieved",
      user_satisfaction_counts: { happy: 1 },
      claude_helpfulness: "very_helpful",
      session_type: "single_task",
      friction_counts: { tool_failed: 0 },
      friction_detail: "",
      primary_success: "correct_code_edits",
      brief_summary: "The bug was fixed.",
      user_instructions_to_claude: ["Run tests"],
    })
  })
  expect(facets).toMatchObject({ session_id: session.id, underlying_goal: "Fix the bug" })
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain("Count ONLY what the USER explicitly asked for")
  expect(prompts[0]).toContain("[User]: Please fix the bug")

  const meta = buildInsightsSessionMeta(session, messages)
  const data = aggregateInsightsData([meta], new Map([[session.id, facets!]]))
  expect(data).toMatchObject({
    sessions_with_facets: 1,
    goal_categories: { fix_bug: 1 },
    outcomes: { fully_achieved: 1 },
    satisfaction: { happy: 1 },
    helpfulness: { very_helpful: 1 },
    session_types: { single_task: 1 },
    friction: {},
    success: { correct_code_edits: 1 },
  })
  expect(data.session_summaries[0]?.goal).toBe("Fix the bug")
})

test("Claude insights preserves the complete source suggestions and at-a-glance prompts", async () => {
  const prompts: string[] = []
  await generateNarrativeInsights(aggregateInsightsData([]), new Map(), async (prompt) => {
    prompts.push(prompt)
    return "{}"
  })
  const suggestions = prompts.find((prompt) => prompt.includes("STODEX FEATURES REFERENCE"))
  expect(suggestions).toContain("stodex mcp add <server-name> -- <command>")
  expect(suggestions).toContain(".stodex/skills/commit/SKILL.md")
  expect(suggestions).toContain("PRIORITIZE instructions that appear MULTIPLE TIMES")
  const atAGlance = prompts.find((prompt) => prompt.includes("Ambitious workflows for better models"))
  expect(atAGlance).toContain("Don't overwhelm the user")
  expect(atAGlance).toContain("What workflows that seem impossible now will become possible?")
})

test("Claude insights writes the source local report, escapes generated content, and reuses facet caches", async () => {
  const directory = await mkdtemp(join(tmpdir(), "stodex-insights-"))
  try {
    const start = Date.UTC(2026, 0, 1, 9)
    const current = {
      id: "report-session",
      directory: "D:\\project",
      title: "Report session",
      time: { created: start, updated: start + 5 * 60_000 },
    } as Session
    const messages = [
      user(current.id, start, "Please analyze this"),
      assistant(current.id, start + 1_000, []),
      user(current.id, start + 10_000, "Great, continue"),
    ]
    const prompts: string[] = []
    const query = async (prompt: string) => {
      prompts.push(prompt)
      if (prompt.includes("underlying_goal")) {
        return JSON.stringify({
          underlying_goal: "Analyze usage",
          goal_categories: { analyze_data: 1 },
          outcome: "fully_achieved",
          user_satisfaction_counts: { happy: 1 },
          claude_helpfulness: "very_helpful",
          session_type: "single_task",
          friction_counts: {},
          friction_detail: "",
          primary_success: "good_explanations",
          brief_summary: "Usage was analyzed.",
        })
      }
      if (prompt.includes('"whats_working"')) return JSON.stringify({ whats_working: "<script>alert(1)</script>" })
      return "{}"
    }
    const first = await generateInsightsUsageReport({
      sessions: [current],
      messages: { [current.id]: messages },
      query,
      dataDirectory: directory,
    })
    const html = await readFile(first.htmlPath, "utf8")
    expect(first.htmlPath).toBe(join(directory, "report.html"))
    expect(html).toContain("Stodex Insights")
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;")
    expect(html).not.toContain("<script>alert(1)</script>")
    expect(await Bun.file(join(directory, "facets", `${current.id}.json`)).exists()).toBe(true)

    const firstPromptCount = prompts.length
    await generateInsightsUsageReport({
      sessions: [current],
      messages: { [current.id]: messages },
      query,
      dataDirectory: directory,
    })
    expect(prompts.length - firstPromptCount).toBe(8)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("Claude insights HTML escapes copyable attribute content", () => {
  const html = generateInsightsHtmlReport(aggregateInsightsData([]), {
    suggestions: {
      claude_md_additions: [{ addition: `run tests\" onclick=\"alert(1)`, why: "<unsafe>" }],
    },
  })
  expect(html).toContain("run tests&quot; onclick=&quot;alert(1)")
  expect(html).not.toContain('onclick="alert(1)"')
  expect(html).toContain("&lt;unsafe&gt;")
})

test("Claude insights degrades failed facet and narrative queries to a usable local report", async () => {
  const directory = await mkdtemp(join(tmpdir(), "stodex-insights-failure-"))
  try {
    const start = Date.UTC(2026, 0, 1, 9)
    const current = {
      id: "failed-insights-session",
      directory: "D:\\project",
      title: "Failed insights session",
      time: { created: start, updated: start + 5 * 60_000 },
    } as Session
    const report = await generateInsightsUsageReport({
      sessions: [current],
      messages: {
        [current.id]: [
          user(current.id, start, "Please inspect usage"),
          assistant(current.id, start + 1_000, []),
          user(current.id, start + 10_000, "Continue"),
        ],
      },
      query: async () => { throw new Error("model unavailable") },
      dataDirectory: directory,
    })
    expect(report.insights).toEqual({})
    expect(await Bun.file(report.htmlPath).exists()).toBe(true)
    expect(await readFile(report.htmlPath, "utf8")).toContain("Stodex Insights")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

function user(sessionID: string, created: number, text: string) {
  return {
    info: { id: `user-${created}`, sessionID, role: "user", time: { created } },
    parts: [{ id: `text-${created}`, sessionID, messageID: `user-${created}`, type: "text", text }],
  } as unknown as MessageBundle
}

function assistant(sessionID: string, created: number, parts: unknown[]) {
  return {
    info: {
      id: `assistant-${created}`,
      sessionID,
      role: "assistant",
      time: { created },
      tokens: { input: 100, output: 25, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts,
  } as unknown as MessageBundle
}

function tool(name: string, input: Record<string, unknown>, error?: string) {
  return {
    id: `${name}-${Math.random()}`,
    type: "tool",
    tool: name,
    state: error
      ? { status: "error", input, error }
      : { status: "completed", input, output: "", title: name, metadata: {}, time: { start: 0, end: 1 } },
  }
}
