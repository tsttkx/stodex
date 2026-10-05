import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { SessionMemoryPrompt } from "@/memory/session-prompt"

describe("SessionMemoryPrompt.update", () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "stodex-session-memory-prompt-"))
    process.env.STODEX_REMOTE_MEMORY_DIR = root
    mkdirSync(path.join(root, "session-memory", "config"), { recursive: true })
  })

  afterEach(() => {
    delete process.env.STODEX_REMOTE_MEMORY_DIR
    rmSync(root, { recursive: true, force: true })
  })

  const input = () => ({
    currentNotes: "notes",
    notesPath: "/notes.md",
    model: "claude-opus-4-7",
    effort: "high",
    cwd: process.cwd(),
  })

  test("substitutes {{CLAUDE_MODEL}} with the current model", async () => {
    writeFileSync(path.join(root, "session-memory", "config", "prompt.md"), "Model: {{CLAUDE_MODEL}}")
    const result = await SessionMemoryPrompt.update(input())
    expect(result).toContain("Model: claude-opus-4-7")
    expect(result).not.toContain("{{CLAUDE_MODEL}}")
  })

  test("substitutes {{CLAUDE_EFFORT}} with the current effort level", async () => {
    writeFileSync(path.join(root, "session-memory", "config", "prompt.md"), "Effort: {{CLAUDE_EFFORT}}")
    const result = await SessionMemoryPrompt.update(input())
    expect(result).toContain("Effort: high")
    expect(result).not.toContain("{{CLAUDE_EFFORT}}")
  })

  test("substitutes {{CLAUDE_CWD}} with the current working directory", async () => {
    writeFileSync(path.join(root, "session-memory", "config", "prompt.md"), "CWD: {{CLAUDE_CWD}}")
    const result = await SessionMemoryPrompt.update(input())
    expect(result).toContain(`CWD: ${process.cwd()}`)
    expect(result).not.toContain("{{CLAUDE_CWD}}")
  })

  test("substitutes all three dynamic variables in one template", async () => {
    writeFileSync(
      path.join(root, "session-memory", "config", "prompt.md"),
      "effort={{CLAUDE_EFFORT}} model={{CLAUDE_MODEL}} cwd={{CLAUDE_CWD}}",
    )
    const result = await SessionMemoryPrompt.update({ ...input(), model: "claude-sonnet-4-6", effort: "medium" })
    expect(result).toContain("effort=medium")
    expect(result).toContain("model=claude-sonnet-4-6")
    expect(result).toContain(`cwd=${process.cwd()}`)
  })

  test("leaves unknown template variables unchanged", async () => {
    writeFileSync(path.join(root, "session-memory", "config", "prompt.md"), "{{UNKNOWN_VAR}} {{CLAUDE_MODEL}}")
    const result = await SessionMemoryPrompt.update(input())
    expect(result).toContain("{{UNKNOWN_VAR}}")
    expect(result).toContain("claude-opus-4-7")
  })

  test("existing notesPath substitution still works alongside new variables", async () => {
    writeFileSync(
      path.join(root, "session-memory", "config", "prompt.md"),
      "{{notesPath}} effort={{CLAUDE_EFFORT}} model={{CLAUDE_MODEL}}",
    )
    const result = await SessionMemoryPrompt.update({ ...input(), model: "claude-haiku", effort: "low" })
    expect(result).toContain("/notes.md")
    expect(result).toContain("effort=low")
    expect(result).toContain("model=claude-haiku")
  })
})
