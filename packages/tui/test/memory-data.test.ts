import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { buildMemoryPanelData, resolveAutoMemoryEnabled } from "../src-ink/memory/data"

describe("resolveAutoMemoryEnabled", () => {
  test("uses the configured value when the environment is unset", () => {
    expect(resolveAutoMemoryEnabled(false, undefined)).toBe(false)
    expect(resolveAutoMemoryEnabled(true, undefined)).toBe(true)
    expect(resolveAutoMemoryEnabled(undefined, undefined)).toBe(true)
  })

  test("copies CCB's disabling environment precedence", () => {
    expect(resolveAutoMemoryEnabled(true, "1")).toBe(false)
    expect(resolveAutoMemoryEnabled(true, "TRUE")).toBe(false)
  })

  test("copies CCB's explicit environment enable override", () => {
    expect(resolveAutoMemoryEnabled(false, "0")).toBe(true)
    expect(resolveAutoMemoryEnabled(false, "False")).toBe(true)
  })
})

test.each([
  [false, true],
  [true, false],
] as const)("memory panel reflects global=%s with project=%s", async (globalEnabled, projectEnabled) => {
  const root = await mkdtemp(path.join(tmpdir(), "stodex-memory-precedence-"))
  const memory = path.join(root, "memory")
  await mkdir(memory)
  await writeFile(path.join(memory, "MEMORY.md"), "PROJECT_MEMORY")
  try {
    const data = await buildMemoryPanelData({
      paths: { home: root, config: root, state: root, data: root, plans: root, worktree: root, directory: root },
      canonicalProjectRoot: root,
      globalConfig: { autoMemoryEnabled: globalEnabled, autoDreamEnabled: globalEnabled, autoMemoryDirectory: memory },
      projectConfig: { autoMemoryEnabled: projectEnabled, autoDreamEnabled: projectEnabled },
      agents: [],
    })
    expect(data.autoMemoryEnabled).toBe(projectEnabled)
    expect(data.autoDreamEnabled).toBe(projectEnabled)
    expect(data.files.some((file) => file.type === "AutoMem")).toBe(projectEnabled)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("memory data reuses CCB discovery for STODEX.md and MEMORY.md", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "stodex-memory-"))
  const config = path.join(root, "config")
  const project = path.join(root, "project")
  const directory = path.join(project, "src")
  const autoMemory = path.join(root, "auto-memory")
  await Promise.all([mkdir(config), mkdir(directory, { recursive: true }), mkdir(autoMemory)])
  await Promise.all([
    writeFile(path.join(config, "STODEX.md"), "global instructions"),
    writeFile(path.join(project, "STODEX.md"), "project instructions"),
    writeFile(path.join(directory, "STODEX.local.md"), "local instructions"),
    writeFile(path.join(autoMemory, "MEMORY.md"), "  persistent project memory  \n"),
  ])

  try {
    const data = await buildMemoryPanelData({
      paths: { home: root, state: path.join(root, "state"), config, worktree: project, directory },
      canonicalProjectRoot: project,
      globalConfig: { autoMemoryDirectory: autoMemory },
      projectConfig: {},
      agents: [],
    })

    expect(data.files.filter((file) => file.exists).map((file) => [file.type, file.path, file.content])).toEqual([
      ["User", path.join(config, "STODEX.md"), "global instructions"],
      ["Project", path.join(project, "STODEX.md"), "project instructions"],
      ["Local", path.join(directory, "STODEX.local.md"), "local instructions"],
      ["AutoMem", path.join(autoMemory, "MEMORY.md"), "persistent project memory"],
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("disabled auto-memory is omitted even when MEMORY.md exists", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "stodex-memory-disabled-"))
  const config = path.join(root, "config")
  const project = path.join(root, "project")
  const autoMemory = path.join(root, "auto-memory")
  await Promise.all([mkdir(config), mkdir(project), mkdir(autoMemory)])
  await writeFile(path.join(autoMemory, "MEMORY.md"), "must stay hidden")

  try {
    const data = await buildMemoryPanelData({
      paths: { home: root, state: path.join(root, "state"), config, worktree: project, directory: project },
      canonicalProjectRoot: project,
      globalConfig: { autoMemoryEnabled: false, autoMemoryDirectory: autoMemory },
      projectConfig: {},
      agents: [],
    })

    expect(data.autoMemoryEnabled).toBe(false)
    expect(data.files.some((file) => file.type === "AutoMem")).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("memory data uses CCB's 200-line MEMORY.md truncation", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "stodex-memory-truncation-"))
  const config = path.join(root, "config")
  const project = path.join(root, "project")
  const autoMemory = path.join(root, "auto-memory")
  await Promise.all([mkdir(config), mkdir(project), mkdir(autoMemory)])
  await writeFile(
    path.join(autoMemory, "MEMORY.md"),
    Array.from({ length: 201 }, (_, index) => `line-${index + 1}`).join("\n"),
  )

  try {
    const data = await buildMemoryPanelData({
      paths: { home: root, state: path.join(root, "state"), config, worktree: project, directory: project },
      canonicalProjectRoot: project,
      globalConfig: { autoMemoryDirectory: autoMemory },
      projectConfig: {},
      agents: [],
    })
    const content = data.files.find((file) => file.type === "AutoMem")?.content

    expect(content).toContain("line-200\n\n> WARNING: MEMORY.md is 201 lines (limit: 200)")
    expect(content).not.toContain("line-201")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
