import { describe, expect, test } from "bun:test"
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { MemoryPrompt } from "@/memory/prompt"
import type { InstanceContext } from "@/project/instance-context"

describe("MemoryPrompt", () => {
  test("keeps CCB's two-step MEMORY.md index contract", () => {
    const prompt = MemoryPrompt.buildMemoryLines("auto memory", "/memory", undefined, false, "/transcripts").join("\n")

    expect(prompt).toContain("Saving a memory is a two-step process")
    expect(prompt).toContain("**Step 2** — add a pointer to that file in `MEMORY.md`")
    expect(prompt).toContain("`MEMORY.md` is always loaded into your conversation context")
    expect(prompt).toContain("Never write memory content directly into `MEMORY.md`")
  })

  test("does not initialize auto-memory when it is disabled", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "stodex-memory-prompt-"))
    const memory = path.join(root, "memory")
    const instance = {
      directory: path.join(root, "project"),
      worktree: path.join(root, "project"),
      project: { worktree: path.join(root, "project") },
    } as InstanceContext

    try {
      expect(
        await MemoryPrompt.load({
          instance,
          globalConfig: { autoMemoryEnabled: false, autoMemoryDirectory: memory },
        }),
      ).toBeNull()
      expect(
        await access(memory)
          .then(() => true)
          .catch(() => false),
      ).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("uses CCB's 200-line MEMORY.md truncation in the full prompt", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "stodex-memory-prompt-"))
    const memory = path.join(root, "memory")
    await mkdir(memory)
    await writeFile(
      path.join(memory, "MEMORY.md"),
      Array.from({ length: 201 }, (_, index) => `line-${index + 1}`).join("\n"),
    )

    try {
      const prompt = await MemoryPrompt.buildMemoryPrompt({
        displayName: "auto memory",
        memoryDir: memory,
        transcriptDir: path.join(root, "transcripts"),
      })
      expect(prompt).toContain("line-200\n\n> WARNING: MEMORY.md is 201 lines (limit: 200)")
      expect(prompt).not.toContain("line-201")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
