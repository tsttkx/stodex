import type { AppState, DynamicWorkflowRun } from "../state"

export function sessionWorkflowRuns(
  runs: DynamicWorkflowRun[],
  sessionID: string | undefined,
  sessions: AppState["sessions"],
  messages: AppState["messages"],
) {
  if (!sessionID) return []
  // Older snapshots predate hostSessionID. Recover ownership only from real
  // child metadata or the host's Workflow tool result, never from the directory.
  const known = new Set(sessions.flatMap((session) => {
    const metadata = session.metadata?.dynamicWorkflow
    if (!metadata || typeof metadata !== "object") return []
    if (!("workflowID" in metadata) || typeof metadata.workflowID !== "string") return []
    if (("hostSessionID" in metadata ? metadata.hostSessionID : session.parentID) !== sessionID) return []
    return [metadata.workflowID]
  }))
  for (const message of messages[sessionID] ?? []) {
    for (const part of message.parts) {
      if (part.type !== "tool" || part.tool.toLowerCase() !== "workflow" || !("metadata" in part.state)) continue
      const id = part.state.metadata?.runId
      if (typeof id === "string") known.add(id)
    }
  }
  return runs.filter((run) => run.hostSessionID ? run.hostSessionID === sessionID : known.has(run.runId) || run.agents.some((agent) =>
    sessions.some((session) => session.id === agent.sessionId && session.parentID === sessionID),
  ))
}
