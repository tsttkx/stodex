import type { AgentRunMetadata } from '../types.js'

/** Engine-level expected errors (script errors, caps, nesting). */
export class WorkflowError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkflowError'
  }
}

/** workflow was aborted (killed). */
export class WorkflowAbortedError extends Error {
  /** Output consumed by the cancelled adapter before its work settled. */
  constructor(readonly outputTokens = 0, readonly metadata?: AgentRunMetadata) {
    super('workflow has been aborted')
    this.name = 'WorkflowAbortedError'
  }
}
