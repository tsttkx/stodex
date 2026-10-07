import { diffLines } from "diff"
import { Option, Schema } from "effect"
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises"
import { extname, join } from "node:path"
import { SessionV1 } from "../v1/session"
import { generateInsightsHtmlReport } from "./insights-report"
type Session = typeof SessionV1.SessionInfo.Encoded
type MessageBundle = typeof SessionV1.WithParts.Encoded

export type InsightsSessionMeta = {
  session_id: string
  session_updated_at: number
  project_path: string
  start_time: string
  duration_minutes: number
  user_message_count: number
  assistant_message_count: number
  tool_counts: Record<string, number>
  languages: Record<string, number>
  git_commits: number
  git_pushes: number
  input_tokens: number
  output_tokens: number
  first_prompt: string
  summary?: string
  user_interruptions: number
  user_response_times: number[]
  tool_errors: number
  tool_error_categories: Record<string, number>
  uses_task_agent: boolean
  uses_mcp: boolean
  uses_web_search: boolean
  uses_web_fetch: boolean
  lines_added: number
  lines_removed: number
  files_modified: number
  message_hours: number[]
  user_message_timestamps: string[]
}

export type SessionFacets = {
  session_id: string
  underlying_goal: string
  goal_categories: Record<string, number>
  outcome: string
  user_satisfaction_counts: Record<string, number>
  claude_helpfulness: string
  session_type: string
  friction_counts: Record<string, number>
  friction_detail: string
  primary_success: string
  brief_summary: string
  user_instructions_to_claude?: string[]
}

const InsightResultsSchema = Schema.Struct({
  at_a_glance: Schema.optional(Schema.Struct({
    whats_working: Schema.optional(Schema.String), whats_hindering: Schema.optional(Schema.String),
    quick_wins: Schema.optional(Schema.String), ambitious_workflows: Schema.optional(Schema.String),
  })),
  project_areas: Schema.optional(Schema.Struct({
    areas: Schema.optional(Schema.Array(Schema.Struct({
      name: Schema.String, session_count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), description: Schema.String,
    }))),
  })),
  interaction_style: Schema.optional(Schema.Struct({
    narrative: Schema.optional(Schema.String), key_pattern: Schema.optional(Schema.String),
  })),
  what_works: Schema.optional(Schema.Struct({
    intro: Schema.optional(Schema.String),
    impressive_workflows: Schema.optional(Schema.Array(Schema.Struct({ title: Schema.String, description: Schema.String }))),
  })),
  friction_analysis: Schema.optional(Schema.Struct({
    intro: Schema.optional(Schema.String),
    categories: Schema.optional(Schema.Array(Schema.Struct({
      category: Schema.String, description: Schema.String, examples: Schema.optional(Schema.Array(Schema.String)),
    }))),
  })),
  suggestions: Schema.optional(Schema.Struct({
    claude_md_additions: Schema.optional(Schema.Array(Schema.Struct({
      addition: Schema.String, why: Schema.String, where: Schema.optional(Schema.String), prompt_scaffold: Schema.optional(Schema.String),
    }))),
    features_to_try: Schema.optional(Schema.Array(Schema.Struct({
      feature: Schema.String, one_liner: Schema.String, why_for_you: Schema.String, example_code: Schema.optional(Schema.String),
    }))),
    usage_patterns: Schema.optional(Schema.Array(Schema.Struct({
      title: Schema.String, suggestion: Schema.String, detail: Schema.optional(Schema.String), copyable_prompt: Schema.optional(Schema.String),
    }))),
  })),
  on_the_horizon: Schema.optional(Schema.Struct({
    intro: Schema.optional(Schema.String),
    opportunities: Schema.optional(Schema.Array(Schema.Struct({
      title: Schema.String, whats_possible: Schema.String, how_to_try: Schema.optional(Schema.String), copyable_prompt: Schema.optional(Schema.String),
    }))),
  })),
  fun_ending: Schema.optional(Schema.Struct({ headline: Schema.optional(Schema.String), detail: Schema.optional(Schema.String) })),
})
export type InsightResults = { -readonly [K in keyof typeof InsightResultsSchema.Type]: (typeof InsightResultsSchema.Type)[K] }

export type AggregatedInsightsData = {
  total_sessions: number
  total_sessions_scanned?: number
  sessions_with_facets: number
  date_range: { start: string; end: string }
  total_messages: number
  total_duration_hours: number
  total_input_tokens: number
  total_output_tokens: number
  tool_counts: Record<string, number>
  languages: Record<string, number>
  git_commits: number
  git_pushes: number
  projects: Record<string, number>
  goal_categories: Record<string, number>
  outcomes: Record<string, number>
  satisfaction: Record<string, number>
  helpfulness: Record<string, number>
  session_types: Record<string, number>
  friction: Record<string, number>
  success: Record<string, number>
  session_summaries: Array<{ id: string; date: string; summary: string; goal?: string }>
  total_interruptions: number
  total_tool_errors: number
  tool_error_categories: Record<string, number>
  user_response_times: number[]
  median_response_time: number
  avg_response_time: number
  sessions_using_task_agent: number
  sessions_using_mcp: number
  sessions_using_web_search: number
  sessions_using_web_fetch: number
  total_lines_added: number
  total_lines_removed: number
  total_files_modified: number
  days_active: number
  messages_per_day: number
  message_hours: number[]
  multi_clauding: {
    overlap_events: number
    sessions_involved: number
    user_messages_during: number
  }
}

export type InsightsQuery = (prompt: string, maxOutputTokens: number) => Promise<string | null>

const extensionToLanguage: Record<string, string> = {
  ".ts": "TypeScript",
  ".tsx": "TypeScript",
  ".js": "JavaScript",
  ".jsx": "JavaScript",
  ".py": "Python",
  ".rb": "Ruby",
  ".go": "Go",
  ".rs": "Rust",
  ".java": "Java",
  ".md": "Markdown",
  ".json": "JSON",
  ".yaml": "YAML",
  ".yml": "YAML",
  ".sh": "Shell",
  ".css": "CSS",
  ".html": "HTML",
}

const insightSections = [
  {
    name: "project_areas",
    prompt: `Analyze this Stodex usage data and identify project areas.

RESPOND WITH ONLY A VALID JSON OBJECT:
{
  "areas": [
    {"name": "Area name", "session_count": N, "description": "2-3 sentences about what was worked on and how Stodex was used."}
  ]
}

Include 4-5 areas. Skip internal Stodex operations.`,
  },
  {
    name: "interaction_style",
    prompt: `Analyze this Stodex usage data and describe the user's interaction style.

RESPOND WITH ONLY A VALID JSON OBJECT:
{
  "narrative": "2-3 paragraphs analyzing HOW the user interacts with Stodex. Use second person 'you'. Describe patterns: iterate quickly vs detailed upfront specs? Interrupt often or let Stodex run? Include specific examples. Use **bold** for key insights.",
  "key_pattern": "One sentence summary of most distinctive interaction style"
}`,
  },
  {
    name: "what_works",
    prompt: `Analyze this Stodex usage data and identify what's working well for this user. Use second person ("you").

RESPOND WITH ONLY A VALID JSON OBJECT:
{
  "intro": "1 sentence of context",
  "impressive_workflows": [
    {"title": "Short title (3-6 words)", "description": "2-3 sentences describing the impressive workflow or approach. Use 'you' not 'the user'."}
  ]
}

Include 3 impressive workflows.`,
  },
  {
    name: "friction_analysis",
    prompt: `Analyze this Stodex usage data and identify friction points for this user. Use second person ("you").

RESPOND WITH ONLY A VALID JSON OBJECT:
{
  "intro": "1 sentence summarizing friction patterns",
  "categories": [
    {"category": "Concrete category name", "description": "1-2 sentences explaining this category and what could be done differently. Use 'you' not 'the user'.", "examples": ["Specific example with consequence", "Another example"]}
  ]
}

Include 3 friction categories with 2 examples each.`,
  },
  {
    name: "suggestions",
    prompt: `Analyze this Stodex usage data and suggest improvements.

## STODEX FEATURES REFERENCE (pick from these for features_to_try):
1. **MCP Servers**: Connect Stodex to external tools, databases, and APIs via Model Context Protocol.
   - How to use: Run \`stodex mcp add <server-name> -- <command>\`
   - Good for: database queries, Slack integration, GitHub issue lookup, connecting to internal APIs

2. **Custom Skills**: Reusable prompts you define as markdown files that run with a single /command.
   - How to use: Create \`.stodex/skills/commit/SKILL.md\` with instructions. Then type \`/commit\` to run it.
   - Good for: repetitive workflows - /commit, /review, /test, /deploy, /pr, or complex multi-step workflows

3. **Hooks**: Shell commands that auto-run at specific lifecycle events.
   - How to use: Add to \`.stodex/stodex.json\` under the "hooks" key.
   - Good for: auto-formatting code, running type checks, enforcing conventions

4. **Headless Mode**: Run Stodex non-interactively from scripts and CI/CD.
   - How to use: \`stodex run "fix lint errors"\`
   - Good for: CI/CD integration, batch code fixes, automated reviews

5. **Task Agents**: Stodex spawns focused sub-agents for complex exploration or parallel work.
   - How to use: Stodex auto-invokes when helpful, or ask "use an agent to explore X"
   - Good for: codebase exploration, understanding complex systems

RESPOND WITH ONLY A VALID JSON OBJECT:
{
  "claude_md_additions": [
    {"addition": "A specific line or block to add to CLAUDE.md based on workflow patterns. E.g., 'Always run tests after modifying auth-related files'", "why": "1 sentence explaining why this would help based on actual sessions", "prompt_scaffold": "Instructions for where to add this in CLAUDE.md. E.g., 'Add under ## Testing section'"}
  ],
  "features_to_try": [
    {"feature": "Feature name from STODEX FEATURES REFERENCE above", "one_liner": "What it does", "why_for_you": "Why this would help YOU based on your sessions", "example_code": "Actual command or config to copy"}
  ],
  "usage_patterns": [
    {"title": "Short title", "suggestion": "1-2 sentence summary", "detail": "3-4 sentences explaining how this applies to YOUR work", "copyable_prompt": "A specific prompt to copy and try"}
  ]
}

IMPORTANT for claude_md_additions: PRIORITIZE instructions that appear MULTIPLE TIMES in the user data. If user told Stodex the same thing in 2+ sessions (e.g., 'always run tests', 'use TypeScript'), that's a PRIME candidate - they shouldn't have to repeat themselves.

IMPORTANT for features_to_try: Pick 2-3 from the STODEX FEATURES REFERENCE above. Include 2-3 items for each category.`,
  },
  {
    name: "on_the_horizon",
    prompt: `Analyze this Stodex usage data and identify future opportunities.

RESPOND WITH ONLY A VALID JSON OBJECT:
{
  "intro": "1 sentence about evolving AI-assisted development",
  "opportunities": [
    {"title": "Short title (4-8 words)", "whats_possible": "2-3 ambitious sentences about autonomous workflows", "how_to_try": "1-2 sentences mentioning relevant tooling", "copyable_prompt": "Detailed prompt to try"}
  ]
}

Include 3 opportunities. Think BIG - autonomous workflows, parallel agents, iterating against tests.`,
  },
  {
    name: "fun_ending",
    prompt: `Analyze this Stodex usage data and find a memorable moment.

RESPOND WITH ONLY A VALID JSON OBJECT:
{
  "headline": "A memorable QUALITATIVE moment from the transcripts - not a statistic. Something human, funny, or surprising.",
  "detail": "Brief context about when/where this happened"
}

Find something genuinely interesting or amusing from the session summaries.`,
  },
] as const

export function buildInsightsSessionMeta(session: Session, messages: readonly MessageBundle[]): InsightsSessionMeta {
  const toolCounts: Record<string, number> = Object.create(null)
  const languages: Record<string, number> = Object.create(null)
  const toolErrorCategories: Record<string, number> = Object.create(null)
  const filesModified = new Set<string>()
  const responseTimes: number[] = []
  const messageHours: number[] = []
  const userMessageTimestamps: string[] = []
  let gitCommits = 0
  let gitPushes = 0
  let inputTokens = 0
  let outputTokens = 0
  let userInterruptions = 0
  let toolErrors = 0
  let usesTaskAgent = false
  let usesMcp = false
  let usesWebSearch = false
  let usesWebFetch = false
  let linesAdded = 0
  let linesRemoved = 0
  let lastAssistantTimestamp: number | undefined

  for (const message of messages) {
    if (message.info.role === "assistant") {
      lastAssistantTimestamp = message.info.time.created
      if (!("usageKnown" in message.info) || message.info.usageKnown !== false) {
        inputTokens += message.info.tokens.input
        outputTokens += message.info.tokens.output
      }
      for (const part of message.parts) {
        if (part.type !== "tool") continue
        const name = part.tool
        const normalized = name.toLowerCase()
        toolCounts[name] = (toolCounts[name] ?? 0) + 1
        if (normalized === "agent" || normalized === "task") usesTaskAgent = true
        if (normalized.startsWith("mcp__")) usesMcp = true
        if (normalized === "websearch" || normalized === "web_search") usesWebSearch = true
        if (normalized === "webfetch" || normalized === "web_fetch") usesWebFetch = true
        const input = part.state.input
        const file = stringValue(input.file_path) || stringValue(input.filePath) || stringValue(input.path)
        if (file) {
          const language = extensionToLanguage[extname(file).toLowerCase()]
          if (language) languages[language] = (languages[language] ?? 0) + 1
          if (normalized === "edit" || normalized === "write") filesModified.add(file)
        }
        if (normalized === "edit") {
          const before = stringValue(input.old_string) || stringValue(input.oldString)
          const after = stringValue(input.new_string) || stringValue(input.newString)
          for (const change of diffLines(before, after)) {
            if (change.added) linesAdded += change.count ?? 0
            if (change.removed) linesRemoved += change.count ?? 0
          }
        }
        if (normalized === "write") {
          const content = stringValue(input.content)
          if (content) linesAdded += content.split("\n").length
        }
        const command = stringValue(input.command)
        if (command.includes("git commit")) gitCommits++
        if (command.includes("git push")) gitPushes++
        if (part.state.status !== "error") continue
        toolErrors++
        const category = toolErrorCategory(part.state.error)
        toolErrorCategories[category] = (toolErrorCategories[category] ?? 0) + 1
      }
      continue
    }
    const text = message.parts
      .filter((part) => part.type === "text" && !part.synthetic && part.metadata?.claudeType !== "bash-output")
      .map((part) => part.type === "text" ? part.text : "")
      .join("\n")
    if (!text.trim()) continue
    const timestamp = message.info.time.created
    const iso = new Date(timestamp).toISOString()
    messageHours.push(new Date(timestamp).getHours())
    userMessageTimestamps.push(iso)
    if (lastAssistantTimestamp) {
      const seconds = (timestamp - lastAssistantTimestamp) / 1000
      if (seconds > 2 && seconds < 3600) responseTimes.push(seconds)
    }
    if (text.includes("[Request interrupted by user")) userInterruptions++
  }

  const userMessages = messages.filter((message) =>
    message.info.role === "user" && message.parts.some((part) =>
      part.type === "text" && !part.synthetic && part.metadata?.claudeType !== "bash-output" && part.text.trim()
    )
  )
  const firstPrompt = userMessages[0]?.parts
    .filter((part) => part.type === "text" && !part.synthetic && part.metadata?.claudeType !== "bash-output")
    .map((part) => part.type === "text" ? part.text : "")
    .join("\n") ?? ""
  return {
    session_id: session.id,
    session_updated_at: session.time.updated,
    project_path: session.directory,
    start_time: new Date(session.time.created).toISOString(),
    duration_minutes: Math.round((session.time.updated - session.time.created) / 60_000),
    user_message_count: userMessages.length,
    assistant_message_count: messages.filter((message) => message.info.role === "assistant").length,
    tool_counts: toolCounts,
    languages,
    git_commits: gitCommits,
    git_pushes: gitPushes,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    first_prompt: firstPrompt,
    summary: session.title,
    user_interruptions: userInterruptions,
    user_response_times: responseTimes,
    tool_errors: toolErrors,
    tool_error_categories: toolErrorCategories,
    uses_task_agent: usesTaskAgent,
    uses_mcp: usesMcp,
    uses_web_search: usesWebSearch,
    uses_web_fetch: usesWebFetch,
    lines_added: linesAdded,
    lines_removed: linesRemoved,
    files_modified: filesModified.size,
    message_hours: messageHours,
    user_message_timestamps: userMessageTimestamps,
  }
}

export function aggregateInsightsData(
  sessions: readonly InsightsSessionMeta[],
  facets = new Map<string, SessionFacets>(),
): AggregatedInsightsData {
  const result: AggregatedInsightsData = {
    total_sessions: sessions.length,
    sessions_with_facets: facets.size,
    date_range: { start: "", end: "" },
    total_messages: 0,
    total_duration_hours: 0,
    total_input_tokens: 0,
    total_output_tokens: 0,
    tool_counts: Object.create(null),
    languages: Object.create(null),
    git_commits: 0,
    git_pushes: 0,
    projects: Object.create(null),
    goal_categories: Object.create(null),
    outcomes: Object.create(null),
    satisfaction: Object.create(null),
    helpfulness: Object.create(null),
    session_types: Object.create(null),
    friction: Object.create(null),
    success: Object.create(null),
    session_summaries: [],
    total_interruptions: 0,
    total_tool_errors: 0,
    tool_error_categories: Object.create(null),
    user_response_times: [],
    median_response_time: 0,
    avg_response_time: 0,
    sessions_using_task_agent: 0,
    sessions_using_mcp: 0,
    sessions_using_web_search: 0,
    sessions_using_web_fetch: 0,
    total_lines_added: 0,
    total_lines_removed: 0,
    total_files_modified: 0,
    days_active: 0,
    messages_per_day: 0,
    message_hours: [],
    multi_clauding: { overlap_events: 0, sessions_involved: 0, user_messages_during: 0 },
  }
  const dates: string[] = []
  for (const session of sessions) {
    dates.push(session.start_time)
    result.total_messages += session.user_message_count
    result.total_duration_hours += session.duration_minutes / 60
    result.total_input_tokens += session.input_tokens
    result.total_output_tokens += session.output_tokens
    result.git_commits += session.git_commits
    result.git_pushes += session.git_pushes
    result.total_interruptions += session.user_interruptions
    result.total_tool_errors += session.tool_errors
    result.user_response_times.push(...session.user_response_times)
    result.total_lines_added += session.lines_added
    result.total_lines_removed += session.lines_removed
    result.total_files_modified += session.files_modified
    result.message_hours.push(...session.user_message_timestamps.map((timestamp) => {
      const date = new Date(timestamp)
      return date.getUTCHours() + date.getUTCMinutes() / 60
    }))
    if (session.uses_task_agent) result.sessions_using_task_agent++
    if (session.uses_mcp) result.sessions_using_mcp++
    if (session.uses_web_search) result.sessions_using_web_search++
    if (session.uses_web_fetch) result.sessions_using_web_fetch++
    mergeCounts(result.tool_counts, session.tool_counts)
    mergeCounts(result.languages, session.languages)
    mergeCounts(result.tool_error_categories, session.tool_error_categories)
    if (session.project_path) result.projects[session.project_path] = (result.projects[session.project_path] ?? 0) + 1
    const facet = facets.get(session.session_id)
    if (facet) {
      mergePositiveCounts(result.goal_categories, facet.goal_categories)
      result.outcomes[facet.outcome] = (result.outcomes[facet.outcome] ?? 0) + 1
      mergePositiveCounts(result.satisfaction, facet.user_satisfaction_counts)
      result.helpfulness[facet.claude_helpfulness] = (result.helpfulness[facet.claude_helpfulness] ?? 0) + 1
      result.session_types[facet.session_type] = (result.session_types[facet.session_type] ?? 0) + 1
      mergePositiveCounts(result.friction, facet.friction_counts)
      if (facet.primary_success !== "none") {
        result.success[facet.primary_success] = (result.success[facet.primary_success] ?? 0) + 1
      }
    }
    if (result.session_summaries.length < 50) {
      result.session_summaries.push({
        id: session.session_id.slice(0, 8),
        date: session.start_time.split("T")[0] ?? "",
        summary: session.summary || session.first_prompt.slice(0, 100),
        goal: facet?.underlying_goal,
      })
    }
  }
  dates.sort()
  result.date_range.start = dates[0]?.split("T")[0] ?? ""
  result.date_range.end = dates.at(-1)?.split("T")[0] ?? ""
  if (result.user_response_times.length > 0) {
    const sorted = result.user_response_times.toSorted((left, right) => left - right)
    result.median_response_time = sorted[Math.floor(sorted.length / 2)] ?? 0
    result.avg_response_time = result.user_response_times.reduce((total, value) => total + value, 0) / result.user_response_times.length
  }
  result.days_active = new Set(dates.map((date) => date.split("T")[0])).size
  result.messages_per_day = result.days_active > 0 ? Math.round((result.total_messages / result.days_active) * 10) / 10 : 0
  result.multi_clauding = detectMultiClauding(sessions)
  return result
}

const facetExtractionPrompt = `Analyze this Stodex session and extract structured facets.

CRITICAL GUIDELINES:

1. **goal_categories**: Count ONLY what the USER explicitly asked for.
   - DO NOT count Stodex's autonomous codebase exploration
   - DO NOT count work Claude decided to do on its own
   - ONLY count when user says "can you...", "please...", "I need...", "let's..."

2. **user_satisfaction_counts**: Base ONLY on explicit user signals.
   - "Yay!", "great!", "perfect!" → happy
   - "thanks", "looks good", "that works" → satisfied
   - "ok, now let's..." (continuing without complaint) → likely_satisfied
   - "that's not right", "try again" → dissatisfied
   - "this is broken", "I give up" → frustrated

3. **friction_counts**: Be specific about what went wrong.
   - misunderstood_request: Claude interpreted incorrectly
   - wrong_approach: Right goal, wrong solution method
   - buggy_code: Code didn't work correctly
   - user_rejected_action: User said no/stop to a tool call
   - excessive_changes: Over-engineered or changed too much

4. If very short or just warmup, use warmup_minimal for goal_category

SESSION:
`

const summarizeChunkPrompt = `Summarize this portion of a Stodex session transcript. Focus on:
1. What the user asked for
2. What Claude did (tools used, files modified)
3. Any friction or issues
4. The outcome

Keep it concise - 3-5 sentences. Preserve specific details like file names, error messages, and user feedback.

TRANSCRIPT CHUNK:
`

export async function extractSessionFacets(
  session: Session,
  messages: readonly MessageBundle[],
  query: InsightsQuery,
) {
  const meta = buildInsightsSessionMeta(session, messages)
  const transcript = formatTranscript(meta, messages)
  const formatted = transcript.length <= 30_000
    ? transcript
    : [
        `Session: ${meta.session_id.slice(0, 8)}`,
        `Date: ${meta.start_time}`,
        `Project: ${meta.project_path}`,
        `Duration: ${meta.duration_minutes} min`,
        `[Long session - ${Math.ceil(transcript.length / 25_000)} parts summarized]`,
        "",
        ...(await Promise.all(
          Array.from({ length: Math.ceil(transcript.length / 25_000) }, (_, index) =>
            query(summarizeChunkPrompt + transcript.slice(index * 25_000, (index + 1) * 25_000), 500)
              .then((summary) => summary || transcript.slice(index * 25_000, index * 25_000 + 2_000))
              .catch(() => transcript.slice(index * 25_000, index * 25_000 + 2_000))
          ),
        )).flatMap((summary, index) => index === 0 ? [summary] : ["\n---\n", summary]),
      ].join("\n")
  const response = await query(`${facetExtractionPrompt}${formatted}

RESPOND WITH ONLY A VALID JSON OBJECT matching this schema:
{
  "underlying_goal": "What the user fundamentally wanted to achieve",
  "goal_categories": {"category_name": count, ...},
  "outcome": "fully_achieved|mostly_achieved|partially_achieved|not_achieved|unclear_from_transcript",
  "user_satisfaction_counts": {"level": count, ...},
  "claude_helpfulness": "unhelpful|slightly_helpful|moderately_helpful|very_helpful|essential",
  "session_type": "single_task|multi_task|iterative_refinement|exploration|quick_question",
  "friction_counts": {"friction_type": count, ...},
  "friction_detail": "One sentence describing friction or empty",
  "primary_success": "none|fast_accurate_search|correct_code_edits|good_explanations|proactive_help|multi_file_changes|good_debugging",
  "brief_summary": "One sentence: what user wanted and whether they got it"
}`, 4096)
  const parsed = parseJSONObject(response)
  if (!isSessionFacets(parsed)) return null
  return { ...parsed, session_id: session.id }
}

export async function extractInsightsFacets(
  sessions: readonly Session[],
  messages: Record<string, readonly MessageBundle[]>,
  query: InsightsQuery,
) {
  const substantive = sessions
    .filter((session) => !session.parentID)
    .map((session) => ({ session, meta: buildInsightsSessionMeta(session, messages[session.id] ?? []) }))
    .filter((item) => item.meta.user_message_count >= 2 && item.meta.duration_minutes >= 1)
    .slice(0, 50)
  const facets = await Promise.all(
    substantive.map(async (item) => ({
      id: item.session.id,
      facets: await extractSessionFacets(item.session, messages[item.session.id] ?? [], query).catch(() => null),
    })),
  )
  return new Map(facets.flatMap((item): Array<[string, SessionFacets]> => item.facets ? [[item.id, item.facets]] : []))
}

export async function generateNarrativeInsights(
  data: AggregatedInsightsData,
  facets: ReadonlyMap<string, SessionFacets>,
  query: InsightsQuery,
): Promise<InsightResults> {
  const facetSummaries = [...facets.values()]
    .slice(0, 50)
    .map((facet) => `- ${facet.brief_summary} (${facet.outcome}, ${facet.claude_helpfulness})`)
    .join("\n")
  const frictionDetails = [...facets.values()]
    .filter((facet) => facet.friction_detail)
    .slice(0, 20)
    .map((facet) => `- ${facet.friction_detail}`)
    .join("\n")
  const userInstructions = [...facets.values()]
    .flatMap((facet) => facet.user_instructions_to_claude ?? [])
    .slice(0, 15)
    .map((instruction) => `- ${instruction}`)
    .join("\n")
  const dataContext = JSON.stringify({
    sessions: data.total_sessions,
    analyzed: data.sessions_with_facets,
    date_range: data.date_range,
    messages: data.total_messages,
    hours: Math.round(data.total_duration_hours),
    commits: data.git_commits,
    top_tools: Object.entries(data.tool_counts).toSorted((left, right) => right[1] - left[1]).slice(0, 8),
    top_goals: Object.entries(data.goal_categories).toSorted((left, right) => right[1] - left[1]).slice(0, 8),
    outcomes: data.outcomes,
    satisfaction: data.satisfaction,
    friction: data.friction,
    success: data.success,
    languages: data.languages,
  }, null, 2)
  const fullContext = `${dataContext}\n\nSESSION SUMMARIES:\n${facetSummaries}\n\nFRICTION DETAILS:\n${frictionDetails}\n\nUSER INSTRUCTIONS TO CLAUDE:\n${userInstructions || "None captured"}`
  const results = await Promise.all(
    insightSections.map(async (section) => ({
      name: section.name,
      result: await query(`${section.prompt}\n\nDATA:\n${fullContext}`, 8192).then(parseJSONObject, () => null),
    })),
  )
  const insights: InsightResults = {}
  results.forEach((result) => {
    const decoded = Schema.decodeUnknownOption(InsightResultsSchema)({ [result.name]: result.result })
    if (Option.isSome(decoded)) Object.assign(insights, decoded.value)
  })
  const projectAreas = insights.project_areas?.areas?.map((area) => `- ${area.name}: ${area.description}`).join("\n") ?? ""
  const wins = insights.what_works?.impressive_workflows?.map((item) => `- ${item.title}: ${item.description}`).join("\n") ?? ""
  const friction = insights.friction_analysis?.categories?.map((item) => `- ${item.category}: ${item.description}`).join("\n") ?? ""
  const features = insights.suggestions?.features_to_try?.map((item) => `- ${item.feature}: ${item.one_liner}`).join("\n") ?? ""
  const patterns = insights.suggestions?.usage_patterns?.map((item) => `- ${item.title}: ${item.suggestion}`).join("\n") ?? ""
  const horizon = insights.on_the_horizon?.opportunities?.map((item) => `- ${item.title}: ${item.whats_possible}`).join("\n") ?? ""
  const atAGlance = await query(`You're writing an "At a Glance" summary for a Stodex usage insights report for Stodex users. The goal is to help them understand their usage and improve how they can use Stodex better, especially as models improve.

Use this 4-part structure:

1. **What's working** - What is the user's unique style of interacting with Stodex and what are some impactful things they've done? You can include one or two details, but keep it high level since things might not be fresh in the user's memory. Don't be fluffy or overly complimentary. Also, don't focus on the tool calls they use.

2. **What's hindering you** - Split into (a) Stodex's fault (misunderstandings, wrong approaches, bugs) and (b) user-side friction (not providing enough context, environment issues -- ideally more general than just one project). Be honest but constructive.

3. **Quick wins to try** - Specific Stodex features they could try from the examples below, or a workflow technique if you think it's really compelling. (Avoid stuff like "Ask Stodex to confirm before taking actions" or "Type out more context up front" which are less compelling.)

4. **Ambitious workflows for better models** - As we move to much more capable models over the next 3-6 months, what should they prepare for? What workflows that seem impossible now will become possible? Draw from the appropriate section below.

Keep each section to 2-3 not-too-long sentences. Don't overwhelm the user. Don't mention specific numerical stats or underlined_categories from the session data below. Use a coaching tone.

RESPOND WITH ONLY A VALID JSON OBJECT:
{
  "whats_working": "...",
  "whats_hindering": "...",
  "quick_wins": "...",
  "ambitious_workflows": "..."
}

SESSION DATA:
${fullContext}

## Project Areas (what user works on)
${projectAreas}

## Big Wins (impressive accomplishments)
${wins}

## Friction Categories (where things go wrong)
${friction}

## Features to Try
${features}

## Usage Patterns to Adopt
${patterns}

## On the Horizon (ambitious workflows for better models)
${horizon}`, 8192).then(parseJSONObject, () => null)
  if (isAtAGlance(atAGlance)) insights.at_a_glance = atAGlance
  return insights
}

export async function generateInsightsUsageReport<T extends Session>(input: {
  sessions: readonly T[]
  messages?: Readonly<Record<string, readonly MessageBundle[]>>
  loadMessages?: (session: T) => Promise<readonly MessageBundle[]>
  query: InsightsQuery
  dataDirectory: string
  reportPath?: string
}): Promise<{
  insights: InsightResults
  htmlPath: string
  data: AggregatedInsightsData
  facets: Map<string, SessionFacets>
}> {
  const sessionMetaDirectory = join(input.dataDirectory, "session-meta")
  const facetsDirectory = join(input.dataDirectory, "facets")
  await Promise.all([
    mkdir(sessionMetaDirectory, { recursive: true }),
    mkdir(facetsDirectory, { recursive: true }),
  ])
  const rootSessions = input.sessions.filter((session) => !session.parentID)
  const cached = await Promise.all(rootSessions.map(async (session) => {
    const meta = await readCachedSessionMeta(join(sessionMetaDirectory, `${session.id}.json`))
    return { session, meta: meta?.session_id === session.id && meta.session_updated_at === session.time.updated ? meta : null }
  }))
  const uncached = cached.filter((item) => !item.meta).slice(0, 200)
  const loadedMessages = new Map<string, readonly MessageBundle[]>()
  const loaded: Array<InsightsSessionMeta | null> = cached.flatMap((item) => item.meta ? [item.meta] : [])
  for (let index = 0; index < uncached.length; index += 10) {
    const batch = await Promise.all(uncached.slice(index, index + 10).map(async (item) => {
      const messages = input.messages?.[item.session.id] ?? await input.loadMessages?.(item.session) ?? []
      loadedMessages.set(item.session.id, messages)
      if (isInsightsMetaSession(messages)) return null
      const meta = buildInsightsSessionMeta(item.session, messages)
      await writePrivateJson(join(sessionMetaDirectory, `${item.session.id}.json`), meta)
      return meta
    }))
    loaded.push(...batch)
  }
  const bestBySession = new Map<string, InsightsSessionMeta>()
  loaded.filter((meta): meta is InsightsSessionMeta => Boolean(meta)).forEach((meta) => {
    const current = bestBySession.get(meta.session_id)
    if (
      !current ||
      meta.user_message_count > current.user_message_count ||
      (meta.user_message_count === current.user_message_count && meta.duration_minutes > current.duration_minutes)
    ) bestBySession.set(meta.session_id, meta)
  })
  const metas = [...bestBySession.values()].toSorted((left, right) => right.start_time.localeCompare(left.start_time))
  const substantive = metas.filter((meta) => meta.user_message_count >= 2 && meta.duration_minutes >= 1)
  const cachedFacets = await Promise.all(substantive.map(async (meta) => ({
    id: meta.session_id,
    facets: await readCachedFacets(join(facetsDirectory, `${meta.session_id}.json`), meta),
  })))
  const facets = new Map(cachedFacets.flatMap((item): Array<[string, SessionFacets]> => item.facets ? [[item.id, item.facets]] : []))
  const toExtract = substantive.filter((meta) => !facets.has(meta.session_id)).slice(0, 50)
  const extracted = await Promise.all(toExtract.map(async (meta) => {
    const session = rootSessions.find((candidate) => candidate.id === meta.session_id)
    if (!session) return null
    const messages = loadedMessages.get(meta.session_id) ?? input.messages?.[session.id] ?? await input.loadMessages?.(session)
    if (!messages) return null
    const value = await extractSessionFacets(session, messages, input.query).catch(() => null)
    if (value) await writePrivateJson(join(facetsDirectory, `${meta.session_id}.json`), { ...value, session_updated_at: meta.session_updated_at })
    return value
  }))
  extracted.forEach((facet) => {
    if (facet) facets.set(facet.session_id, facet)
  })
  const isMinimal = (sessionID: string) => {
    const categories = facets.get(sessionID)?.goal_categories
    const keys = categories ? Object.keys(categories).filter((key) => (categories[key] ?? 0) > 0) : []
    return keys.length === 1 && keys[0] === "warmup_minimal"
  }
  const substantiveMetas = substantive.filter((meta) => !isMinimal(meta.session_id))
  const substantiveFacets = new Map([...facets].filter(([sessionID]) => !isMinimal(sessionID)))
  const data = aggregateInsightsData(substantiveMetas, substantiveFacets)
  data.total_sessions_scanned = rootSessions.length
  const insights = await generateNarrativeInsights(data, facets, input.query)
  const htmlPath = input.reportPath ?? join(input.dataDirectory, "report.html")
  await writeFile(htmlPath, generateInsightsHtmlReport(data, insights), { encoding: "utf8", mode: 0o600 })
  return { insights, htmlPath, data, facets: substantiveFacets }
}

export function detectMultiClauding(sessions: readonly Pick<InsightsSessionMeta, "session_id" | "user_message_timestamps">[]) {
  const messages = sessions
    .flatMap((session) => session.user_message_timestamps.map((timestamp) => ({
      ts: new Date(timestamp).getTime(),
      sessionId: session.session_id,
    })))
    .filter((message) => Number.isFinite(message.ts))
    .toSorted((left, right) => left.ts - right.ts)
  const pairs = new Set<string>()
  const messagesDuring = new Set<string>()
  const lastIndex = new Map<string, number>()
  let windowStart = 0
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!
    while (windowStart < index && message.ts - messages[windowStart]!.ts > 30 * 60_000) {
      const expiring = messages[windowStart]!
      if (lastIndex.get(expiring.sessionId) === windowStart) lastIndex.delete(expiring.sessionId)
      windowStart++
    }
    const previous = lastIndex.get(message.sessionId)
    if (previous !== undefined) {
      const between = messages.slice(previous + 1, index).find((candidate) => candidate.sessionId !== message.sessionId)
      if (between) {
        pairs.add([message.sessionId, between.sessionId].toSorted().join(":"))
        messagesDuring.add(`${messages[previous]!.ts}:${message.sessionId}`)
        messagesDuring.add(`${between.ts}:${between.sessionId}`)
        messagesDuring.add(`${message.ts}:${message.sessionId}`)
      }
    }
    lastIndex.set(message.sessionId, index)
  }
  const involved = new Set([...pairs].flatMap((pair) => pair.split(":")))
  return {
    overlap_events: pairs.size,
    sessions_involved: involved.size,
    user_messages_during: messagesDuring.size,
  }
}

function mergeCounts(target: Record<string, number>, source: Record<string, number>) {
  Object.entries(source).forEach(([key, value]) => {
    target[key] = (target[key] ?? 0) + value
  })
}

function mergePositiveCounts(target: Record<string, number>, source: Record<string, number>) {
  Object.entries(source).forEach(([key, value]) => {
    if (value > 0) target[key] = (target[key] ?? 0) + value
  })
}

function formatTranscript(meta: InsightsSessionMeta, messages: readonly MessageBundle[]) {
  const lines = [
    `Session: ${meta.session_id.slice(0, 8)}`,
    `Date: ${meta.start_time}`,
    `Project: ${meta.project_path}`,
    `Duration: ${meta.duration_minutes} min`,
    "",
  ]
  messages.forEach((message) => {
    if (message.info.role === "user") {
      message.parts.forEach((part) => {
        if (part.type === "text" && !part.synthetic && part.metadata?.claudeType !== "bash-output") {
          lines.push(`[User]: ${part.text.slice(0, 500)}`)
        }
      })
      return
    }
    message.parts.forEach((part) => {
      if (part.type === "text") lines.push(`[Assistant]: ${part.text.slice(0, 300)}`)
      if (part.type === "tool") lines.push(`[Tool: ${part.tool}]`)
    })
  })
  return lines.join("\n")
}

function parseJSONObject(value: string | null) {
  const json = value?.match(/\{[\s\S]*\}/)?.[0]
  if (!json) return null
  try {
    return JSON.parse(json) as unknown
  } catch {
    return null
  }
}

function isSessionFacets(value: unknown): value is Omit<SessionFacets, "session_id"> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  return typeof item.underlying_goal === "string" &&
    isNumberRecord(item.goal_categories) &&
    typeof item.outcome === "string" &&
    isNumberRecord(item.user_satisfaction_counts) &&
    typeof item.claude_helpfulness === "string" &&
    typeof item.session_type === "string" &&
    isNumberRecord(item.friction_counts) &&
    typeof item.friction_detail === "string" &&
    typeof item.primary_success === "string" &&
    typeof item.brief_summary === "string" &&
    (item.user_instructions_to_claude === undefined ||
      (Array.isArray(item.user_instructions_to_claude) && item.user_instructions_to_claude.every((entry) => typeof entry === "string")))
}

function isNumberRecord(value: unknown): value is Record<string, number> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) &&
    Object.values(value as Record<string, unknown>).every((entry) => typeof entry === "number" && Number.isFinite(entry))
}

function isAtAGlance(value: unknown): value is NonNullable<InsightResults["at_a_glance"]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  return Object.values(value as Record<string, unknown>).every((entry) => entry === undefined || typeof entry === "string")
}

function toolErrorCategory(error: string) {
  const value = error.toLowerCase()
  if (value.includes("exit code")) return "Command Failed"
  if (value.includes("rejected") || value.includes("doesn't want")) return "User Rejected"
  if (value.includes("string to replace not found") || value.includes("no changes")) return "Edit Failed"
  if (value.includes("modified since read")) return "File Changed"
  if (value.includes("exceeds maximum") || value.includes("too large")) return "File Too Large"
  if (value.includes("file not found") || value.includes("does not exist")) return "File Not Found"
  return "Other"
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value : ""
}

async function readCachedSessionMeta(file: string) {
  return readFile(file, "utf8")
    .then((value) => JSON.parse(value) as unknown)
    .then((value) => isInsightsSessionMeta(value) ? value : null, () => null)
}

async function readCachedFacets(file: string, meta: InsightsSessionMeta) {
  const parsed = await readFile(file, "utf8")
    .then((value) => JSON.parse(value) as unknown)
    .catch(() => null)
  if (
    isSessionFacets(parsed) &&
    (parsed as Record<string, unknown>).session_id === meta.session_id &&
    (parsed as Record<string, unknown>).session_updated_at === meta.session_updated_at
  ) return parsed as SessionFacets
  if (parsed) await unlink(file).catch(() => undefined)
  return null
}

function writePrivateJson(file: string, value: unknown) {
  return writeFile(file, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 })
}

function isInsightsSessionMeta(value: unknown): value is InsightsSessionMeta {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  return typeof item.session_id === "string" &&
    typeof item.project_path === "string" &&
    typeof item.start_time === "string" && Number.isFinite(Date.parse(item.start_time)) &&
    typeof item.first_prompt === "string" &&
    (item.summary === undefined || typeof item.summary === "string") &&
    ["session_updated_at", "duration_minutes", "user_message_count", "assistant_message_count", "git_commits", "git_pushes",
      "input_tokens", "output_tokens", "user_interruptions", "tool_errors", "lines_added", "lines_removed", "files_modified"]
      .every((key) => typeof item[key] === "number" && Number.isFinite(item[key])) &&
    ["uses_task_agent", "uses_mcp", "uses_web_search", "uses_web_fetch"].every((key) => typeof item[key] === "boolean") &&
    ["tool_counts", "languages", "tool_error_categories"].every((key) => isNumberRecord(item[key])) &&
    Array.isArray(item.user_response_times) && item.user_response_times.every((value) => typeof value === "number" && Number.isFinite(value)) &&
    Array.isArray(item.message_hours) && item.message_hours.every((value) => Number.isInteger(value) && value >= 0 && value <= 23) &&
    Array.isArray(item.user_message_timestamps) && item.user_message_timestamps.every((value) => typeof value === "string" && Number.isFinite(Date.parse(value)))
}

function isInsightsMetaSession(messages: readonly MessageBundle[]) {
  return messages.slice(0, 5).some((message) => message.info.role === "user" && message.parts.some((part) =>
    part.type === "text" &&
    (part.text.includes("RESPOND WITH ONLY A VALID JSON OBJECT") || part.text.includes("record_facets"))
  ))
}
