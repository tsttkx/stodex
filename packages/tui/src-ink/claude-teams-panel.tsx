import { Box, Dialog, ScrollBox, Text, useInput, useTerminalSize } from "@anthropic/ink"
import type { ScrollBoxHandle } from "@anthropic/ink"
import { useEffect, useRef, useState } from "react"
import type { TeamInfo } from "./state"
import type { Session } from "@opencode-ai/sdk/v2"
import { teamMemberName, visibleTeamMember } from "./team-member"

export function ClaudeTeamsPanel({
  teams,
  sessions = [],
  onDone,
  onOpen,
  onStop,
  loadError,
}: {
  teams: TeamInfo[]
  sessions?: readonly Session[]
  onDone: () => void
  onOpen: (sessionID: string) => void
  onStop: (sessionID: string) => Promise<void>
  loadError?: string
}) {
  const [teamName, setTeamName] = useState<string>()
  const [selected, setSelected] = useState(0)
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const scroll = useRef<ScrollBoxHandle>(null)
  const { rows } = useTerminalSize()
  const team = teams.find((item) => item.name === teamName)
  const sessionByID = new Map(sessions.map((session) => [session.id, session]))
  const displayName = team ? teamDisplayName(team, sessionByID) : undefined
  const members = team?.members.filter((member) => member.sessionID !== team.leadSessionID &&
    visibleTeamMember(member, member.sessionID ? sessionByID.get(member.sessionID) : undefined)) ?? []
  const count = team ? members.length : teams.length
  useEffect(() => {
    setSelected((value) => Math.min(value, Math.max(0, count - 1)))
  }, [count])
  useEffect(() => {
    const viewport = scroll.current
    if (!viewport) return
    if (selected < viewport.getScrollTop()) viewport.scrollTo(selected)
    if (selected >= viewport.getScrollTop() + viewport.getViewportHeight())
      viewport.scrollTo(selected - viewport.getViewportHeight() + 1)
  }, [selected, rows])
  useInput((input, key, event) => {
    event.stopImmediatePropagation()
    if (key.escape || key.leftArrow) {
      if (!team) return onDone()
      setTeamName(undefined)
      setSelected(0)
      setError(undefined)
      return
    }
    if (busy) return
    if (key.upArrow || key.downArrow) {
      setSelected((value) => Math.max(0, Math.min(count - 1, value + (key.upArrow ? -1 : 1))))
      return
    }
    if ((key.return || key.rightArrow) && !team) {
      setTeamName(teams[selected]?.name)
      setSelected(0)
      return
    }
    const member = members[selected]
    if (!member) return
    if (key.return || key.rightArrow) {
      if (!member.sessionID) {
        setError("This teammate has no live session")
        return
      }
      onOpen(member.sessionID)
    }
    if (input === "x" && member.sessionID) {
      setBusy(true)
      setError(undefined)
      void onStop(member.sessionID)
        .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setBusy(false))
    }
  })
  return (
    <Dialog
      title={team ? "Team " + displayName : "Teams"}
      subtitle={String(count) + (team ? " teammates" : " teams")}
      onCancel={onDone}
      hideInputGuide
    >
      <Box flexDirection="column" height={Math.max(3, Math.min(count + 3, rows - 7))}>
        <ScrollBox ref={scroll} flexDirection="column" flexGrow={1} flexShrink={1}>
          {count === 0 ? (
            <Text dimColor>{team ? "No teammates" : "No teams in this session"}</Text>
          ) : team ? (
            members.map((member, i) => (
              <Box key={member.agentId} height={1} flexShrink={0}>
                <Text color={i === selected ? "suggestion" : undefined}>
                  {i === selected ? "❯ " : "  "}@{teamMemberName(member, member.sessionID ? sessionByID.get(member.sessionID) : undefined)} · {member.status}
                  {member.model ? " · " + member.model : ""}
                </Text>
              </Box>
            ))
          ) : (
            teams.map((item, i) => (
              <Box key={item.name} height={1} flexShrink={0}>
                <Text color={i === selected ? "suggestion" : undefined}>
                  {i === selected ? "❯ " : "  "}
                  {teamDisplayName(item, sessionByID)}
                  {item.description ? " · " + item.description : ""}
                </Text>
              </Box>
            ))
          )}
        </ScrollBox>
        {error ? <Text color="error">{error}</Text> : null}
        {loadError ? <Text color="error">{loadError}</Text> : null}
        <Text dimColor>
          {busy
            ? "Stopping teammate…"
            : team
              ? "↑↓ select · Enter transcript/message · x stop · ← back"
              : "↑↓ select · Enter open · Esc close"}
        </Text>
      </Box>
    </Dialog>
  )
}

export function normalizeTeams(value: readonly TeamInfo[]): TeamInfo[] {
  return value
    .toSorted((a, b) => Number(a.createdAt) - Number(b.createdAt) || a.name.localeCompare(b.name))
    .map((team) => ({
      ...team,
      members: team.members.toSorted((a, b) => a.name.localeCompare(b.name)),
    }))
}

export function teamDisplayName(team: TeamInfo, sessions = new Map<string, Session>()) {
  if (!/^session-ses_[a-zA-Z0-9_-]+$/.test(team.name)) return team.name
  return team.members
    .filter((member) => member.sessionID !== team.leadSessionID)
    .filter((member) => visibleTeamMember(member, member.sessionID ? sessions.get(member.sessionID) : undefined))
    .toSorted((a, b) => Number(a.joinedAt) - Number(b.joinedAt))
    .at(0)?.name ?? "agent-team"
}
