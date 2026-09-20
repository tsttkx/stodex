import type { Session } from "@opencode-ai/sdk/v2"
import type { TeamInfo } from "./state"

export function visibleTeamMember(member: TeamInfo["members"][number], session?: Session) {
  if (!session) return !member.sessionID || member.name !== member.sessionID
  const source = session.metadata?.forkTranscript
  if (source && typeof source === "object" && "querySource" in source &&
    typeof source.querySource === "string" && source.querySource && !source.querySource.startsWith("agent:")) return false
  return !["dynamicWorkflow", "staticWorkflow"].some((key) => {
    const value = session.metadata?.[key]
    return value && typeof value === "object" &&
      (("workflowID" in value && typeof value.workflowID === "string") ||
        ("executionID" in value && typeof value.executionID === "string"))
  })
}

export function teamMemberName(member: TeamInfo["members"][number], session?: Session, projectedName?: string) {
  return member.name === member.sessionID || member.name.startsWith("ses_")
    ? projectedName ?? session?.agent ?? member.agentType
    : member.name
}
