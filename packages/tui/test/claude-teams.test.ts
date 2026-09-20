import { expect, test } from "bun:test"
import { normalizeTeams, teamDisplayName } from "../src-ink/claude-teams-panel"

test("Claude team boundary keeps source fields and orders teams and members", () => {
  const teams = normalizeTeams([
    {
      name: "later",
      createdAt: 20,
      leadAgentId: "lead-2",
      leadSessionID: "session-2",
      members: [
        { agentId: "b", name: "zeta", agentType: "general", cwd: "/z", joinedAt: 2, status: "idle" },
        { agentId: "a", name: "alpha", agentType: "explore", cwd: "/a", joinedAt: 1, status: "active" },
      ],
    },
    {
      name: "first",
      createdAt: 10,
      leadAgentId: "lead-1",
      leadSessionID: "session-1",
      members: [{ agentId: "lead-1", name: "team-lead", agentType: "plan", cwd: "/", joinedAt: 0, status: "active" }],
    },
  ])

  expect(teams.map((team) => team.name)).toEqual(["first", "later"])
  expect(teams[1].members.map((member) => member.name)).toEqual(["alpha", "zeta"])
  expect(teams[1].members[0].agentType).toBe("explore")
})

test("automatic Team labels use the first real task name instead of the Session ID", () => {
  const team = {
    name: "session-ses_example",
    createdAt: 10,
    leadAgentId: "lead",
    leadSessionID: "ses_example",
    members: [
      { agentId: "lead", name: "team-lead", agentType: "general", sessionID: "ses_example",
        cwd: "/", joinedAt: 1, status: "active" as const },
      { agentId: "structure", name: "ts3-structure", agentType: "explore", sessionID: "ses_structure",
        cwd: "/", joinedAt: 3, status: "active" as const },
      { agentId: "inventory", name: "ts3-inventory", agentType: "explore", sessionID: "ses_inventory",
        cwd: "/", joinedAt: 2, status: "active" as const },
    ],
  }

  expect(teamDisplayName(team)).toBe("ts3-inventory")
  expect(teamDisplayName({ ...team, name: "explicit-review" })).toBe("explicit-review")
  expect(teamDisplayName({ ...team, members: [team.members[0]!] })).toBe("agent-team")
})
