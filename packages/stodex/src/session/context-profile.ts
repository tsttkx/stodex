import { asSchema, type Tool } from "ai"
import { Token } from "@/util/token"

export interface Snapshot {
  step: number
  tool_schema_stage?: "registered" | "prepared"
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

// Permission filtering and provider compatibility tools are applied after the prompt profile.
// These are JSON-size estimates of the prepared schemas, not provider-billed token counts.
export function prepared(sessionID: string, tools: Record<string, Tool>) {
  const snapshots = profiles.get(sessionID)
  const snapshot = snapshots?.at(-1)
  if (!enabled.has(sessionID) || !snapshot) return
  const estimates = Object.fromEntries(
    Object.entries(tools).map(([name, item]) => [
      name,
      Token.estimate(
        JSON.stringify({ name, description: item.description, parameters: asSchema(item.inputSchema).jsonSchema }),
      ),
    ]),
  )
  snapshot.tools = estimates
  snapshot.components.tool_schema = Object.values(estimates).reduce((sum, value) => sum + value, 0)
  snapshot.tool_schema_stage = "prepared"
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
