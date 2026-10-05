import { beforeEach, describe, expect, test } from "bun:test"
import { MemoryExtraction } from "@/memory/extraction"
import { SessionID } from "@/session/schema"
import path from "node:path"

function context(label: string) {
  return {
    extraction: {
      sessionID: SessionID.make("ses_test"),
      messages: [],
      memoryDir: `memory-${label}`,
      worktree: `worktree-${label}`,
    },
    instance: { directory: `directory-${label}` },
    user: { agent: `agent-${label}`, model: { providerID: "provider", modelID: `model-${label}` } },
  } as unknown as MemoryExtraction.Context
}

describe("MemoryExtraction queue", () => {
  beforeEach(() => MemoryExtraction.reset())

  test("coalesces to the latest complete extraction context", () => {
    const first = context("first")
    const second = context("second")
    const latest = context("latest")

    expect(MemoryExtraction.enqueue(first)).toBe(true)
    expect(MemoryExtraction.enqueue(second)).toBe(false)
    expect(MemoryExtraction.enqueue(latest)).toBe(false)
    expect(MemoryExtraction.next(first.extraction.sessionID)).toBe(latest)
  })

  test("releases the queue after the pending context is consumed", () => {
    const first = context("first")
    expect(MemoryExtraction.enqueue(first)).toBe(true)
    expect(MemoryExtraction.next(first.extraction.sessionID)).toBeUndefined()
    expect(MemoryExtraction.enqueue(context("next"))).toBe(true)
  })
})

describe("MemoryExtraction CCB tool permissions", () => {
  const worktree = path.resolve("worktree")
  const memoryDir = path.join(worktree, "memory")
  const decide = MemoryExtraction.canUseTool(worktree, memoryDir)

  test("keeps read tools and read-only shell available", async () => {
    expect((await decide({ name: "read" }, { filePath: path.join(worktree, "file.ts") })).behavior).toBe("allow")
    expect((await decide({ name: "grep" }, { pattern: "memory" })).behavior).toBe("allow")
    expect((await decide({ name: "glob" }, { pattern: "*.md" })).behavior).toBe("allow")
    expect((await decide({ name: "bash" }, { command: "rg -n memory ." })).behavior).toBe("allow")
  })

  test("allows memory writes and denies every other side effect", async () => {
    const memoryFile = path.join(memoryDir, "feedback.md")
    expect((await decide({ name: "write" }, { filePath: memoryFile })).behavior).toBe("allow")
    expect((await decide({ name: "edit" }, { filePath: memoryFile })).behavior).toBe("allow")
    expect((await decide({ name: "write" }, { filePath: path.join(worktree, "outside.md") })).behavior).toBe("deny")
    expect((await decide({ name: "bash" }, { command: "Set-Content outside.md nope" })).behavior).toBe("deny")
    expect((await decide({ name: "task" }, {})).behavior).toBe("deny")
  })

  test("allows double-dot-prefixed memory filenames while rejecting parent and sibling paths", async () => {
    for (const name of ["write", "edit"]) {
      for (const filePath of [path.join(memoryDir, "..notes.md"), path.join("memory", "..archive", "note.md")]) {
        expect((await decide({ name }, { filePath })).behavior).toBe("allow")
      }
      for (const filePath of [
        path.join(memoryDir, "..", "outside.md"),
        path.join(worktree, "memory-sibling", "note.md"),
        path.join("memory", "..", "outside.md"),
      ]) {
        expect((await decide({ name }, { filePath })).behavior).toBe("deny")
      }
    }
  })
})
