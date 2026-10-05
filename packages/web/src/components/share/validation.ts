import type { Session, SessionMessageResponse } from "@opencode-ai/sdk/v2"

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// Check the fields consumed by the viewer before replacing any live state.
export function isShareSession(value: unknown): value is Session {
  return (
    isRecord(value) &&
    ["id", "title"].every((key) => typeof value[key] === "string") &&
    ["slug", "projectID", "directory", "version"].every(
      (key) => value[key] === undefined || typeof value[key] === "string",
    ) &&
    isRecord(value.time) &&
    Number.isFinite(value.time.created) &&
    Number.isFinite(value.time.updated)
  )
}

export function isShareMessage(value: unknown): value is SessionMessageResponse["info"] {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.sessionID !== "string") return false
  if (!isRecord(value.time) || !Number.isFinite(value.time.created)) return false
  if (value.role === "user") return true
  if (value.role !== "assistant") return false
  return (
    typeof value.providerID === "string" &&
    typeof value.modelID === "string" &&
    Number.isFinite(value.cost) &&
    (value.time.completed === undefined || Number.isFinite(value.time.completed)) &&
    isRecord(value.path) &&
    typeof value.path.cwd === "string" &&
    typeof value.path.root === "string" &&
    isRecord(value.tokens) &&
    [value.tokens.input, value.tokens.output, value.tokens.reasoning].every(Number.isFinite)
  )
}

export function isSharePart(value: unknown): value is SessionMessageResponse["parts"][number] {
  if (!isRecord(value) || !["id", "messageID", "sessionID"].every((key) => typeof value[key] === "string")) return false
  if (value.type === "text" || value.type === "reasoning") return typeof value.text === "string"
  if (value.type === "file") return value.filename === undefined || typeof value.filename === "string"
  if (value.type !== "tool") {
    return (
      typeof value.type === "string" &&
      ["step-start", "step-finish", "snapshot", "patch", "agent", "retry", "compaction", "subtask"].includes(value.type)
    )
  }
  if (typeof value.tool !== "string" || !isRecord(value.state)) return false
  const state = value.state
  if (state.status === "pending" || state.status === "running") return true
  if (state.status === "error") return typeof state.error === "string"
  return (
    state.status === "completed" &&
    typeof state.output === "string" &&
    isRecord(state.input) &&
    isRecord(state.metadata) &&
    isRecord(state.time) &&
    Number.isFinite(state.time.start) &&
    Number.isFinite(state.time.end)
  )
}
