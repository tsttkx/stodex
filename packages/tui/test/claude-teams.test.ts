import { expect, test } from "bun:test"
import { normalizeTeams } from "../src-ink/claude-teams-panel"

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
