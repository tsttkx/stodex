import { Box, Dialog, Text, useInput } from "@anthropic/ink"
import { useEffect, useMemo, useState } from "react"
import type { TeamInfo } from "./state"

type Page =
  | { type: "teams" }
  | { type: "members"; team: TeamInfo }
  | { type: "member"; team: TeamInfo; memberIndex: number }

export function ClaudeTeamsPanel({ teams, onDone }: { teams: TeamInfo[]; onDone: () => void }) {
  const [page, setPage] = useState<Page>({ type: "teams" })
  const [selectedIndex, setSelectedIndex] = useState(0)
  const members = page.type === "members" || page.type === "member"
    ? page.team.members.filter((member) => member.name !== "team-lead")
    : []

  useEffect(() => {
    setSelectedIndex((current) => Math.min(current, Math.max(0, (page.type === "teams" ? teams.length : members.length) - 1)))
  }, [members.length, page.type, teams.length])

  useInput((input, key) => {
    if (key.escape) {
      if (page.type === "teams") onDone()
      else {
        setPage(page.type === "member" ? { type: "members", team: page.team } : { type: "teams" })
        setSelectedIndex(0)
      }
      return
    }
    if (key.leftArrow) {
      if (page.type !== "teams") {
        setPage(page.type === "member" ? { type: "members", team: page.team } : { type: "teams" })
        setSelectedIndex(0)
      }
      return
    }
    if (key.upArrow || key.downArrow) {
      const count = page.type === "teams" ? teams.length : members.length
      setSelectedIndex((current) => key.upArrow ? Math.max(0, current - 1) : Math.min(Math.max(0, count - 1), current + 1))
      return
    }
    if (!key.return) return
    if (page.type === "teams") {
      const team = teams[selectedIndex]
      if (team) {
        setPage({ type: "members", team })
        setSelectedIndex(0)
      }
      return
    }
    if (page.type === "members" && members[selectedIndex]) {
      setPage({ type: "member", team: page.team, memberIndex: selectedIndex })
      setSelectedIndex(0)
    }
  })

  if (page.type === "teams") return <TeamListView teams={teams} selectedIndex={selectedIndex} onDone={onDone} />
  if (page.type === "members") return <MemberListView team={page.team} members={members} selectedIndex={selectedIndex} onDone={onDone} />
  const member = members[page.memberIndex]
  return member ? <MemberDetailView team={page.team} member={member} onBack={() => {
    setPage({ type: "members", team: page.team })
    setSelectedIndex(0)
  }} /> : null
}

function TeamListView({ teams, selectedIndex, onDone }: { teams: TeamInfo[]; selectedIndex: number; onDone: () => void }) {
  return (
    <Dialog title="Teams" subtitle={`${teams.length} ${teams.length === 1 ? "team" : "teams"}`} onCancel={onDone} hideInputGuide>
      <Box flexDirection="column">
        {teams.length === 0 ? <Text dimColor>No teams</Text> : teams.map((team, index) => {
          const members = team.members.filter((member) => member.name !== "team-lead")
          const active = members.filter((member) => member.status === "active").length
          return (
            <Text key={team.name} color={index === selectedIndex ? "suggestion" : undefined}>
              {index === selectedIndex ? "❯ " : "  "}@{team.name} ({active}/{members.length} active){team.description ? ` · ${team.description}` : ""}
            </Text>
          )
        })}
        <Text dimColor>↑/↓ select · Enter view · Esc close</Text>
      </Box>
    </Dialog>
  )
}

function MemberListView({ team, members, selectedIndex, onDone }: { team: TeamInfo; members: TeamInfo["members"]; selectedIndex: number; onDone: () => void }) {
  return (
    <Dialog title={`Team ${team.name}`} subtitle={`${members.length} ${members.length === 1 ? "teammate" : "teammates"}`} onCancel={onDone} hideInputGuide>
      <Box flexDirection="column">
        {members.length === 0 ? <Text dimColor>No teammates</Text> : members.map((member, index) => (
          <Text key={member.agentId} color={index === selectedIndex ? "suggestion" : undefined} dimColor={member.status === "idle" && index !== selectedIndex}>
            {index === selectedIndex ? "❯ " : "  "}@{member.name} · {member.status}{member.model ? ` (${member.model})` : ""}
          </Text>
        ))}
        <Text dimColor>↑/↓ select · Enter view · ← back · Esc close</Text>
        <Text dimColor>Read-only team boundary; management actions are unavailable.</Text>
      </Box>
    </Dialog>
  )
}

function MemberDetailView({ team, member, onBack }: { team: TeamInfo; member: TeamInfo["members"][number]; onBack: () => void }) {
  const rows = useMemo(() => [
    ["Status", member.status],
    ["Agent type", member.agentType],
    ["Model", member.model ?? "—"],
    ["cwd", member.cwd],
    ["Session ID", member.sessionID ?? "—"],
  ] as const, [member])
  return (
    <Dialog title={`@${member.name}`} subtitle={`Team ${team.name}`} onCancel={onBack} hideInputGuide>
      <Box flexDirection="column" gap={1}>
        {rows.map(([label, value]) => <Box key={label} flexDirection="row" gap={1}><Text bold>{label}:</Text><Text wrap="truncate-end">{value}</Text></Box>)}
        <Text dimColor>← back · Esc close</Text>
      </Box>
    </Dialog>
  )
}

export function normalizeTeams(value: readonly TeamInfo[]): TeamInfo[] {
  return value.toSorted((left, right) => (Number(left.createdAt) - Number(right.createdAt)) || left.name.localeCompare(right.name)).map((team) => ({
    ...team,
    members: team.members.toSorted((left, right) => left.name.localeCompare(right.name)),
  }))
}
