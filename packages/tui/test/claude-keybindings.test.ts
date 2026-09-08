import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { generateKeybindingsTemplate } from "../src-ink/claude-keybindings"
import { createKeybindingRuntime } from "../src-ink/claude/keybindings"

test("Claude keybindings template preserves default contexts and hardcoded shortcuts", () => {
  const template = JSON.parse(generateKeybindingsTemplate()) as {
    $schema: string
    $docs: string
    bindings: Array<{ context: string; bindings: Record<string, string> }>
  }
  expect(template.$schema).toBe("https://www.schemastore.org/claude-code-keybindings.json")
  expect(template.$docs).toContain("/keybindings")
  expect(template.bindings.some((block) => block.context === "Global")).toBe(true)
  const keys = template.bindings.flatMap((block) => Object.keys(block.bindings))
  expect(keys).not.toContain("ctrl+c")
  expect(keys).not.toContain("ctrl+d")
  expect(keys).not.toContain("ctrl+m")
})

test("EffortPanel keeps CCB navigation and cancel bindings", () => {
  const runtime = createKeybindingRuntime({ configDirectory: "", overrides: {} })
  const effort = runtime.load().bindings.filter((binding) => binding.context === "EffortPanel")
  runtime.dispose()
  expect(effort.map((binding) => binding.action)).toEqual(expect.arrayContaining([
    "effortPanel:decrease",
    "effortPanel:increase",
    "effortPanel:cancel",
  ]))
})

test("Stodex keybindings load only from the Stodex user and project paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "stodex-keybindings-"))
  const configDirectory = join(root, "config", "stodex")
  const directory = join(root, "project")
  try {
    await Promise.all([
      mkdir(configDirectory, { recursive: true }),
      mkdir(join(directory, ".stodex"), { recursive: true }),
      mkdir(join(directory, ".claude"), { recursive: true }),
    ])
    await Promise.all([
      writeFile(join(configDirectory, "keybindings.json"), "{}"),
      writeFile(join(directory, ".stodex", "keybindings.json"), "{}"),
      writeFile(join(directory, ".claude", "keybindings.json"), JSON.stringify({ bindings: [] })),
    ])
    const runtime = createKeybindingRuntime({ configDirectory, directory, overrides: {} })
    const warnings = runtime.load().warnings.map((warning) => warning.message)
    runtime.dispose()
    expect(warnings).toHaveLength(2)
    expect(warnings.every((warning) => warning.includes("must contain a bindings array"))).toBe(true)
    expect(warnings.some((warning) => warning.includes(".claude"))).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
