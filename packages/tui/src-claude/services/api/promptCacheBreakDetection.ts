/** Prompt-cache telemetry is an official service and is intentionally absent. */
export function notifyCompaction(_querySource?: string, _agentId?: string): void {}

export function notifyCacheDeletion(_querySource?: string, _agentId?: string): void {}

export function cleanupAgentTracking(_agentId: string): void {}

export function resetPromptCacheBreakDetection(): void {}
