import type { Part } from '@opencode-ai/sdk/v2'

/** Adapt local Exa/Parallel searches to Claude WebSearchTool's result groups. */
export function normalizeWebSearchResult(part: Extract<Part, { type: 'tool' }>, parsedOutput?: unknown) {
  const state = part.state
  const metadata = 'metadata' in state ? state.metadata : undefined
  const decoded = typeof parsedOutput === 'object' && parsedOutput !== null && !Array.isArray(parsedOutput)
    ? parsedOutput as Record<string, unknown>
    : undefined
  const result = Array.isArray(metadata?.results) ? metadata : decoded ?? metadata
  const elapsed = state.status === 'completed' ? (state.time.end - state.time.start) / 1000 : undefined
  const duration = typeof result?.durationSeconds === 'number' && Number.isFinite(result.durationSeconds) && result.durationSeconds >= 0
    ? result.durationSeconds
    : elapsed

  return {
    query: typeof result?.query === 'string' ? result.query : typeof state.input.query === 'string' ? state.input.query : '',
    // One local tool invocation performs one search, even with no hits. The
    // text response is preserved; it is not a count of individual search hits.
    results: Array.isArray(result?.results) ? result.results : [
      { tool_use_id: part.callID || part.id, content: [] },
      typeof result?.text === 'string' ? result.text : state.status === 'completed' ? state.output : '',
    ],
    durationSeconds: typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 ? duration : undefined,
  }
}
