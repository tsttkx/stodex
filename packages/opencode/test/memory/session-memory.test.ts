import { describe, expect, test } from "bun:test"
import { SessionMemory } from "@/memory/session-memory"
import path from "node:path"

describe("SessionMemory CCB tool permissions", () => {
  const memoryPath = path.resolve("session-memory", "summary.md")
  const decide = SessionMemory.canUseTool(memoryPath)

  test("allows only Edit on the exact session memory file", async () => {
    expect((await decide({ name: "edit" }, { filePath: memoryPath })).behavior).toBe("allow")
    expect((await decide({ name: "edit" }, { file_path: memoryPath })).behavior).toBe("allow")
    expect((await decide({ name: "write" }, { filePath: memoryPath })).behavior).toBe("deny")
    expect(
      (
        await decide(
          { name: "edit" },
          { filePath: `${path.dirname(memoryPath)}${path.sep}.${path.sep}summary.md` },
        )
      ).behavior,
    ).toBe("deny")
    expect((await decide({ name: "read" }, { filePath: memoryPath })).behavior).toBe("deny")
  })
})
