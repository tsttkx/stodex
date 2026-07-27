export interface Snapshot {
  step: number
  components: {
    agent_prompt: number
    environment: number
    instructions: number
    mcp_instructions: number
    skills: number
    messages: number
    tool_schema: number
  }
  tools: Record<string, number>
}

const enabled = new Set<string>()
const profiles = new Map<string, Snapshot[]>()

export function enable(sessionID: string) {
  enabled.add(sessionID)
  profiles.delete(sessionID)
}

export function record(sessionID: string, snapshot: Snapshot) {
  if (!enabled.has(sessionID)) return
  profiles.set(sessionID, [...(profiles.get(sessionID) ?? []), snapshot])
}

export function take(sessionID: string) {
  enabled.delete(sessionID)
  const result = profiles.get(sessionID) ?? []
  profiles.delete(sessionID)
  return result
}

export function active(sessionID: string) {
  return enabled.has(sessionID)
}

export * as ContextProfile from "./context-profile"
