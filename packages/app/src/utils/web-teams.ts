import type { Session, TeamListResponse } from "@stodex-ai/sdk/v2"

export type WebTeam = TeamListResponse[number]

// Keep the same membership boundary as the CLI Teams panel. Workflow and
// interactive fork sessions have their own existing panels.
export function visibleWebTeamMember(member: WebTeam["members"][number], session?: Session) {
  if (!session) return !member.sessionID || member.name !== member.sessionID
  const source = session.metadata?.forkTranscript
  if (
    source &&
    typeof source === "object" &&
    "querySource" in source &&
    typeof source.querySource === "string" &&
    source.querySource &&
    !source.querySource.startsWith("agent:")
  )
    return false
  return !["dynamicWorkflow", "staticWorkflow"].some((key) => {
    const value = session.metadata?.[key]
    return (
      value &&
      typeof value === "object" &&
      (("workflowID" in value && typeof value.workflowID === "string") ||
        ("executionID" in value && typeof value.executionID === "string"))
    )
  })
}

export function webTeamMemberName(member: WebTeam["members"][number], session?: Session) {
  return member.name === member.sessionID || member.name.startsWith("ses_")
    ? (session?.agent ?? member.agentType)
    : member.name
}

export function webTeamName(team: WebTeam, sessions: Record<string, Session | undefined>) {
  if (!/^session-ses_[a-zA-Z0-9_-]+$/.test(team.name)) return team.name
  return (
    team.members
      .filter((member) => member.sessionID !== team.leadSessionID)
      .filter((member) => visibleWebTeamMember(member, member.sessionID ? sessions[member.sessionID] : undefined))
      .toSorted((left, right) => Number(left.joinedAt) - Number(right.joinedAt))
      .at(0)?.name ?? "agent-team"
  )
}
