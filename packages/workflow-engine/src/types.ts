// Pure type definitions. No runtime dependencies.
// WorkflowInput has been migrated to tool/schema.ts and derived via z.infer to avoid drift from the schema.

/** Shape of the script's `export const meta = {...}` (must be a plain literal). */
export type WorkflowMeta = {
  name: string
  description: string
  whenToUse?: string
  phases?: Array<{ title: string; detail?: string }>
  requiredCapabilities?: {
    tools?: string[]
    shellCommands?: string[]
    webDomains?: string[]
    mcpServers?: string[]
  }
}

/** Parameters passed by agent() to the AgentRunner. */
export type AgentRunParams = {
  prompt: string
  /** JSON Schema; when provided, agent returns a validated object instead of text. */
  schema?: object
  model?: string
  effort?: string
  systemPrompt?: string
  images?: ({ name?: string; mime: string; base64: string } |
    { kind: "image" | "video"; name: string; mime: string; path: string; bytes?: number })[]
  sampling?: { temperature?: number; topP?: number; frequencyPenalty?: number; presencePenalty?: number }
  /** Output token cap (passed through to the agent backend, e.g. LLM max_tokens). */
  maxTokens?: number
  /** Custom subagent type (resolved from the registry). */
  agentType?: string
  isolation?: 'worktree'
  allowedTools?: string[]
  /** Display-only; not part of the journal key. */
  label?: string
  /** Display-only; not part of the journal key. */
  phase?: string
}

/** Known child identity and display usage, independent of its success or failure. */
export type AgentRunMetadata = {
  /** The actually-resolved model id (display-only). */
  model?: string
  /** Number of tool calls during the agent run. */
  toolCount?: number
  /** Total context tokens at completion (display-only; same basis as agent_progress). */
  tokenCount?: number
  /** Real host child-session identity used to open the Agent detail view. */
  sessionId?: string
}

/** Progress snapshot while the agent is running (onProgress callback payload; backend loop accumulates tokens/tools). */
export type AgentProgressUpdate = AgentRunMetadata & {
  tokenCount: number
  toolCount: number
}

/**
 * Returned by AgentRunner. Successes and failures carry known child metadata for the panel (optional for standalone backends).
 *
 * dead carries optional reason/detail: the journal history only records `{kind:"dead"}` with no info,
 * so during debugging you cannot distinguish "agent finished but produced no StructuredOutput" from "runAgent threw".
 * reason lets the hooks retry log, the panel, and post-hoc auditing see the cause of death immediately.
 */
export type AgentRunResult =
  | (AgentRunMetadata & {
      kind: 'ok'
      output: string | object
      usage: { outputTokens: number }
    })
  | { kind: 'skipped' }
  | (AgentRunMetadata & {
      kind: 'dead'
      /** Known provider output consumed before the attempt failed. */
      usage?: { outputTokens: number }
      /**
       * Cause-of-death classification for log aggregation / post-hoc auditing. Optional for backward compatibility with old journals.
       * - no-structured-output: agent finished but finalize content has no StructuredOutput (neither called tools nor produced JSON in text)
       * - output-verification: the host failed to verify/register a completed result; replaying the paid model call cannot repair the host operation
       * - runagent-threw: runAgent threw a non-abort error (API failure / context overflow / runtime error)
       * - worktree-failed: isolation:'worktree' creation failed (fail-closed degradation)
       * - unknown: unclassified (compatible with old backends / third-party adapters)
       */
      reason?:
        | 'no-structured-output'
        | 'output-verification'
        | 'runagent-threw'
        | 'worktree-failed'
        | 'unknown'
        | 'stopped'
      /** Detail (error message / text preview) for logs; not shown to end users. */
      detail?: string
    })

/** A journal record. A later record with the same seq replaces the result and includes prior attempts' usage. */
export type JournalEntry = {
  key: string
  /** agent() call order (from agentIdSeq; monotonically increasing across sub-workflows). */
  seq: number
  result: AgentRunResult
}

/** Progress events. All variants carry runId so the adapter can route to the corresponding task (multiple concurrent workflows). */
export type ProgressEvent =
  | { type: 'run_paused'; runId: string; paused: boolean }
  | {
      type: 'run_started'
      runId: string
      workflowName: string
      meta: WorkflowMeta | null
    }
  | { type: 'phase_started'; runId: string; phase: string }
  | { type: 'phase_done'; runId: string; phase: string }
  | {
      type: 'agent_started'
      runId: string
      agentId: number
      label?: string
      phase?: string
      agentType?: string
    }
  | {
      type: 'agent_done'
      runId: string
      traceAddress?: string
      agentId: number
      label?: string
      phase?: string
      agentType?: string
      result: AgentRunResult
    }
  | (AgentProgressUpdate & {
      type: 'agent_progress'
      runId: string
      agentId: number
      label?: string
      phase?: string
      agentType?: string
    })
  | { type: 'log'; runId: string; message: string }
  | {
      type: 'run_done'
      runId: string
      status: 'completed' | 'failed' | 'killed'
      returnValue?: unknown
      error?: string
    }

/** Engine run result. */
export type WorkflowRunResult = {
  status: 'completed' | 'failed' | 'killed'
  returnValue?: unknown
  error?: string
}
