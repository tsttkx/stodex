export function isBetaTracingEnabled(): boolean { return false }
export function startHookSpan(_name: string, _metadata?: unknown): null { return null }
export function endHookSpan(_span: null, _metadata?: unknown): void {}
export type Span = null
export function isEnhancedTelemetryEnabled(): boolean { return false }
export function startInteractionSpan(_userPrompt: string): Span { return null }
export function endInteractionSpan(): void {}
export function startLLMRequestSpan(_model: string, _newContext?: unknown, _messages?: unknown, _fastMode?: boolean): Span { return null }
export function endLLMRequestSpan(_span?: Span, _metadata?: unknown): void {}
export function startToolSpan(_toolName?: string, _toolUseId?: string): Span { return null }
export function startToolBlockedOnUserSpan(): Span { return null }
export function endToolBlockedOnUserSpan(_span?: Span, _metadata?: unknown): void {}
export function startToolExecutionSpan(): Span { return null }
export function endToolExecutionSpan(_metadata?: unknown): void {}
export function endToolSpan(_toolResult?: string, _resultTokens?: number): void {}
export function addToolContentEvent(_content?: unknown): void {}
export function getCurrentSpan(): Span { return null }
