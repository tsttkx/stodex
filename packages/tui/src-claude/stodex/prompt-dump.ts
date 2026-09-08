/** Prompt dumps are an internal provider diagnostic and are disabled locally. */
export function clearDumpState(_agentId?: string): void {}
export function getDumpPromptsPath(_agentId?: string): string {
  return ''
}
