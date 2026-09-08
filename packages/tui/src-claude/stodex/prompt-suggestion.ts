/**
 * Prompt suggestions in Claude Code are produced by an Anthropic-side model
 * service. Stodex keeps the copied input UI and suggestion state, but does not
 * start that service. A local Stodex producer may populate the state later.
 */
export function shouldEnablePromptSuggestion(): boolean {
  return false
}

export function abortPromptSuggestion(): void {}

export function logSuggestionSuppressed(
  _reason: string,
  _suggestion?: string,
  _promptId?: string | null,
): void {}
