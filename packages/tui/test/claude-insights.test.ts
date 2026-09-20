import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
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

test("insights time-of-day aggregation derives UTC time including minutes from stored timestamps", () => {
  const start = Date.UTC(2026, 0, 1, 6, 45)
  const session = { id: "timezone", directory: "D:\\project", title: "Review", time: { created: start, updated: start + 120_000 } } as Session
  const meta = buildInsightsSessionMeta(session, [user(session.id, start, "Review")])
  // Older caches contain local whole hours; timestamps remain authoritative.
  expect(aggregateInsightsData([{ ...meta, message_hours: [22] }]).message_hours).toEqual([6.75])
})

test.each(["constructor", "__proto__", "toString"])("insights counts and renders the literal tool and category name %s", (name) => {
  const start = Date.UTC(2026, 0, 1, 9)
  const session = { id: "literal-names", directory: "D:\\project", title: "Review", time: { created: start, updated: start + 120_000 } } as Session
  const meta = buildInsightsSessionMeta(session, [assistant(session.id, start, [tool(name, {}), tool(name, {})])])
  expect(meta.tool_counts[name]).toBe(2)
  const facets = new Map([[session.id, {
    session_id: session.id, underlying_goal: "Review", goal_categories: { [name]: 2 }, outcome: name,
    user_satisfaction_counts: { [name]: 1 }, claude_helpfulness: name, session_type: name,
    friction_counts: { [name]: 1 }, friction_detail: "", primary_success: name, brief_summary: "Reviewed",
  }]])
  const data = aggregateInsightsData([meta, meta], facets)
  for (const counts of [data.tool_counts, data.goal_categories]) expect(counts[name]).toBe(4)
  for (const counts of [data.outcomes, data.helpfulness, data.session_types, data.satisfaction, data.friction, data.success]) {
    expect(counts[name]).toBe(2)
  }
  expect(() => generateInsightsHtmlReport(data, {})).not.toThrow()
})

test.each(["constructor", "__proto__", "toString"])("insights report renders the literal chart label %s", (name) => {
  const data = aggregateInsightsData([])
  data.tool_counts = { [name]: 2 }
  expect(() => generateInsightsHtmlReport(data, {})).not.toThrow()
})

test("insights report embeds valid JavaScript for its copy and timezone controls", () => {
  const html = generateInsightsHtmlReport(aggregateInsightsData([]), {})
  const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1]
  expect(script).toBeDefined()
  expect(() => new Function(script!)).not.toThrow()
})

test("model-generated session counts cannot inject markup into an insights report", async () => {
  const data = aggregateInsightsData([])
  const insights = await generateNarrativeInsights(data, new Map(), async () => JSON.stringify({
    areas: [{ name: "Review", description: "Parser", session_count: '<img src=x onerror="alert(1)">' }],
  }))
  const html = generateInsightsHtmlReport(data, insights)
  expect(html).not.toContain("<img src=x")
})

test("invalid model section shapes cannot crash insights summary or report rendering", async () => {
  const data = aggregateInsightsData([])
  const insights = await generateNarrativeInsights(data, new Map(), async () => JSON.stringify({
    areas: "invalid", narrative: 3, impressive_workflows: [null], categories: [false],
    features_to_try: {}, opportunities: [5], headline: { invalid: true },
  }))
  expect(() => generateInsightsHtmlReport(data, insights)).not.toThrow()
  expect(insights.project_areas).toBeUndefined()
  expect(insights.what_works).toBeUndefined()
})

test("incomplete cached metadata is rebuilt from the real transcript", async () => {
  const directory = await mkdtemp(join(tmpdir(), "stodex-insights-meta-"))
  try {
    const start = Date.UTC(2026, 0, 1, 9)
    const session = { id: "incomplete-cache", directory, title: "Cache", time: { created: start, updated: start + 120_000 } } as Session
    await mkdir(join(directory, "session-meta"))
    await writeFile(join(directory, "session-meta", `${session.id}.json`), JSON.stringify({
      session_id: session.id, session_updated_at: session.time.updated, project_path: directory, start_time: new Date(start).toISOString(),
      duration_minutes: 2, user_message_count: 2, assistant_message_count: 0,
    }))
    const report = await generateInsightsUsageReport({
      sessions: [session], dataDirectory: directory, query: async () => null,
      messages: { [session.id]: [user(session.id, start, "Review"), user(session.id, start + 60_000, "Verify")] },
    })
    expect(report.data.total_messages).toBe(2)
    expect(report.data.total_input_tokens).toBe(0)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("updated sessions refresh statistics and their cached analysis", async () => {
  const directory = await mkdtemp(join(tmpdir(), "stodex-insights-updated-"))
  try {
    const start = Date.UTC(2026, 0, 1, 9)
    const session = { id: "updated-cache", directory, title: "Cache", time: { created: start, updated: start + 120_000 } } as Session
    const prompts: string[] = []
    const messages = [user(session.id, start, "Review"), user(session.id, start + 60_000, "Verify")]
    const query = async (prompt: string) => {
      if (!prompt.includes("underlying_goal")) return "{}"
      prompts.push(prompt)
      return JSON.stringify({ underlying_goal: "Review", goal_categories: {}, outcome: "fully_achieved",
        user_satisfaction_counts: {}, claude_helpfulness: "helpful", session_type: "single_task",
        friction_counts: {}, friction_detail: "", primary_success: "review", brief_summary: "Reviewed" })
    }
    await generateInsightsUsageReport({ sessions: [session], messages: { [session.id]: messages }, dataDirectory: directory, query })
    const updated = { ...session, time: { ...session.time, updated: start + 180_000 } }
    const report = await generateInsightsUsageReport({ sessions: [updated], dataDirectory: directory, query,
      messages: { [session.id]: [...messages, user(session.id, start + 150_000, "Also verify the scheduler")] },
    })
    expect(report.data.total_messages).toBe(3)
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain("Also verify the scheduler")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test.each(["missing", "corrupt"])("insights retries %s facets for a session with cached metadata", async (cache) => {
  const directory = await mkdtemp(join(tmpdir(), "stodex-insights-retry-"))
  try {
    const start = Date.UTC(2026, 0, 1, 9)
    const session = { id: "retry-session", directory, title: "Retry", time: { created: start, updated: start + 120_000 } } as Session
    const messages = [user(session.id, start, "Review parser"), user(session.id, start + 60_000, "Check errors")]
    await generateInsightsUsageReport({ sessions: [session], messages: { [session.id]: messages }, query: async () => null, dataDirectory: directory })
    if (cache === "corrupt") await writeFile(join(directory, "facets", `${session.id}.json`), '{"unfinished":')
    const prompts: string[] = []
    const loads: string[] = []
    const report = await generateInsightsUsageReport({
      sessions: [session], dataDirectory: directory,
      loadMessages: async (session) => { loads.push(session.id); return messages },
      query: async (prompt) => {
        prompts.push(prompt)
        if (!prompt.includes("underlying_goal")) return "{}"
        return JSON.stringify({ underlying_goal: "Review parser", goal_categories: { review: 1 }, outcome: "fully_achieved",
          user_satisfaction_counts: {}, claude_helpfulness: "helpful", session_type: "single_task",
          friction_counts: {}, friction_detail: "", primary_success: "review", brief_summary: "Reviewed parser" })
      },
    })
    expect(prompts.filter((prompt) => prompt.includes("underlying_goal"))).toHaveLength(1)
    expect(loads).toEqual([session.id])
    expect(report.data.sessions_with_facets).toBe(1)
    expect(JSON.parse(await readFile(join(directory, "facets", `${session.id}.json`), "utf8")).session_id).toBe(session.id)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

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

test("Claude insights excludes explicitly unknown token placeholders and keeps legacy usage", () => {
  const start = Date.UTC(2026, 0, 1, 9)
  const session = {
    id: "insights-usage",
    directory: "D:\\project",
    title: "Review usage",
    time: { created: start, updated: start + 3_000 },
  } as Session
  const known = assistant(session.id, start, [])
  known.info.tokens = { input: 100, output: 25, reasoning: 0, cache: { read: 0, write: 0 } }
  known.info.usageKnown = true
  const legacy = assistant(session.id, start + 1_000, [])
  legacy.info.tokens = { input: 40, output: 15, reasoning: 0, cache: { read: 0, write: 0 } }
  const unknown = assistant(session.id, start + 2_000, [])
  unknown.info.tokens = { input: 900_000, output: 800_000, reasoning: 0, cache: { read: 0, write: 0 } }
  unknown.info.usageKnown = false
  expect(buildInsightsSessionMeta(session, [known, legacy, unknown])).toMatchObject({
    input_tokens: 140,
    output_tokens: 40,
  })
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
