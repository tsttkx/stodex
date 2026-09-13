// The copied backend is not connected to Stodex's Server Workflow runtime.
import type { AgentAdapter, AgentAdapterContext, AgentRunParams, AgentRunResult } from '@claude-code-best/workflow-engine'
import type { AgentDefinition, BuiltInAgentDefinition } from '@claude-code-best/builtin-tools/tools/AgentTool/loadAgentsDir.js'
import type { ToolUseContext } from '../../Tool.js'

/** Fallback definition for workflow subagents (used when agentType does not match a real registry entry). */
export const WORKFLOW_AGENT: BuiltInAgentDefinition = {
  agentType: 'workflow-worker',
  whenToUse: 'subtask dispatched by the agent() hook inside a workflow script',
  tools: ['*'],
  source: 'built-in',
  baseDir: 'built-in',
  getSystemPrompt: () =>
    'You are a workflow sub-agent. Complete the task concisely; your final text is the return value relayed to the workflow.',
}

/** agentType -> real agent registry (use if activeAgents hits, otherwise fallback). Exported for unit test coverage. */
export function resolveAgentDefinition(
  agentType: string | undefined,
  toolUseContext: ToolUseContext,
): AgentDefinition {
  if (!agentType) return WORKFLOW_AGENT
  const found = toolUseContext.options.agentDefinitions.activeAgents.find(
    a => a.agentType === agentType,
  )
  return found ?? WORKFLOW_AGENT
}

/** model alias -> the actual model id of the current provider. v1 passes it through directly (keeps a mapping extension point). Exported for unit test coverage. */
export function mapWorkflowModel(
  model: string | undefined,
): string | undefined {
  return model
}

/**
 * Extract the JSON object produced under schema mode from the agent's final message; returns null on failure. Exported for unit test coverage.
 *
 * Robustness strategy (in priority order, returns the first that successfully parses):
 * 1. fenced code block (```json ... ``` or ``` ... ```) - agents often spontaneously add fences
 * 2. the first "brace-balanced" {...} fragment in the bare text - handles preceding/trailing narration / multi-segment output
 *
 * Uses a brace-stack scan instead of `indexOf('{')..lastIndexOf('}')`: correctly handles nested objects,
 * `{}` inside string literals, and escape characters. Will not concatenate multiple unrelated JSON fragments (the original version did).
 *
 * Does not do syntax repair (trailing commas, single quotes -> double quotes, comment removal) - agents do not produce non-standard JSON,
 * and fixing it may instead cause wrong edits inside strings (e.g. `"http://..."` getting eaten by a // comment regex).
 * On parse failure it directly skips to the next candidate.
 *
 * Only returns a plain object (typeof === 'object' && !null && !Array);
 * the schema mode contract is object, array/number/string are all treated as the agent going off-track.
 */
export function extractStructuredOutput(
  content: Array<{ type: string; text?: string }>,
): unknown | null {
  for (const block of content) {
    if (block.type !== 'text' || !block.text) continue
    const found = findFirstJsonObject(block.text)
    if (found !== null) return found
  }
  return null
}

/** Find the first JSON fragment in text that can be parsed as a plain object. */
function findFirstJsonObject(text: string): unknown | null {
  // 1. fenced code blocks - priority (agents naturally tend to add them; strip the fence and parse the whole block)
  for (const m of text.matchAll(
    /```[\t ]*[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n?```/g,
  )) {
    const parsed = tryParseObject(m[1] ?? '')
    if (parsed !== null) return parsed
  }
  // 2. bare text: scan each '{', find a balanced pair and try parse
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue
    const end = findBalancedObjectEnd(text, i)
    if (end < 0) continue
    const parsed = tryParseObject(text.slice(i, end + 1))
    if (parsed !== null) return parsed
  }
  return null
}

/**
 * Find the matching `}` index starting from start (which must be `{`); returns -1 when unbalanced.
 * Skips braces inside string literals and escape characters. Does not skip comments (the JSON standard does not allow comments,
 * agents do not produce them; doing so is a risk - see the function doc).
 */
function findBalancedObjectEnd(text: string, start: number): number {
  let depth = 0
  let inString = false
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      if (c === '\\')
        i++ // skip the escape char and the next character
      else if (c === '"') inString = false
      continue
    }
    if (c === '"') inString = true
    else if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/** try parse the candidate; only returns a plain object, others (array/number/null) return null. */
function tryParseObject(candidate: string): unknown | null {
  const trimmed = candidate.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  try {
    const v = JSON.parse(trimmed)
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? v : null
  } catch {
    return null
  }
}

export const claudeCodeBackend: AgentAdapter = {
  id: 'claude-code',
  capabilities: { structuredOutput: true, tools: true },
  async run(_params: AgentRunParams, _ctx: AgentAdapterContext): Promise<AgentRunResult> {
    throw new Error('The copied Claude workflow backend is unavailable in Stodex; use the Stodex host Workflow runtime')
  },
}
