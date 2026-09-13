import { expect, test } from "bun:test"
import { getAllTasks, getTaskByType } from "../src-claude/tasks"
import { DreamTask } from "../src-claude/tasks/DreamTask/DreamTask"
import { LocalAgentTask } from "../src-claude/tasks/LocalAgentTask/LocalAgentTask"
import { LocalShellTask } from "../src-claude/tasks/LocalShellTask/LocalShellTask"
import { checkRemoteAgentEligibility, registerRemoteAgentTask } from "../src-claude/stodex/remote-agent"

test("native task registry preserves local implementations and excludes remote execution", () => {
  const tasks = getAllTasks()
  expect(tasks).toContain(LocalShellTask)
  expect(tasks).toContain(LocalAgentTask)
  expect(tasks).toContain(DreamTask)
  expect(new Set(tasks.map((task) => task.type)).size).toBe(tasks.length)
  expect(getTaskByType("local_bash")).toBe(LocalShellTask)
  expect(getTaskByType("local_agent")).toBe(LocalAgentTask)
  expect(getTaskByType("dream")).toBe(DreamTask)
  expect(getTaskByType("remote_agent")).toBeUndefined()
  expect(tasks.some((task) => task.type === "remote_agent")).toBe(false)
})

test("remote registration agrees with the existing disabled eligibility boundary", async () => {
  expect(await checkRemoteAgentEligibility()).toEqual({
    eligible: false,
    errors: ["Remote agents are disabled in Stodex"],
  })
  expect(registerRemoteAgentTask).toThrow("Remote agents are disabled in Stodex")
  expect(getTaskByType("remote_agent")).toBeUndefined()
})
