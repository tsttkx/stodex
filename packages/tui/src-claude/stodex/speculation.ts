export type ActiveSpeculationState = {
  status: 'active'
  id: string
  abort: () => void
  startTime: number
  messagesRef: { current: unknown[] }
  writtenPathsRef: { current: Set<string> }
  boundary: unknown
  suggestionLength: number
  toolUseCount: number
  isPipelined: boolean
  contextRef: { current: unknown }
}

export function isSpeculationEnabled(): boolean {
  return false
}

export function abortSpeculation<State>(
  setAppState: (f: (prev: State) => State) => void,
): void {
  setAppState(prev => prev)
}

export async function handleSpeculationAccept<State>(
  _state: ActiveSpeculationState,
  _timeSavedMs: number,
  _setAppState: (f: (prev: State) => State) => void,
  _input: string,
  _deps: unknown,
): Promise<{ queryRequired: boolean }> {
  return { queryRequired: true }
}
