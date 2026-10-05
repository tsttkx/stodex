import { describe, expect, test } from "bun:test"
import path from "node:path"
import { MemoryPaths } from "@/memory/paths"

const instance = {
  directory: path.resolve("project"),
  worktree: path.resolve("project"),
  project: { worktree: path.resolve("project") },
} as Parameters<typeof MemoryPaths.agent>[0]["instance"]

describe("MemoryPaths.agent", () => {
  test("keeps CCB plugin namespace sanitization", () => {
    expect(MemoryPaths.agent({ instance, name: "plugin:reviewer", scope: "project" }))
      .toBe(path.join(instance.directory, ".stodex", "agent-memory", "plugin-reviewer"))
  })

  test.each(["..", "../escape", "..\\escape", "/absolute", "C:\\absolute", "bad\0name"])(
    "rejects an escaping agent name: %s",
    (name) => {
      expect(() => MemoryPaths.agent({ instance, name, scope: "user" })).toThrow("Invalid agent name")
    },
  )
})
