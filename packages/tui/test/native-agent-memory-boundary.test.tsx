import { expect, test } from "bun:test"
import { instances, KeybindingSetup, parseBindings, renderSync, Text, ThemeProvider } from "@anthropic/ink"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import React from "react"
import stripAnsi from "strip-ansi"
import {
  getCwdState,
  getOriginalCwd,
  getProjectRoot,
  setCwdState,
  setOriginalCwd,
  setProjectRoot,
} from "../src-claude/bootstrap/state"
import type { AgentWizardData } from "../src-claude/components/agents/new-agent-creation/types"
import { ColorStep } from "../src-claude/components/agents/new-agent-creation/wizard-steps/ColorStep"
import { MemoryStep } from "../src-claude/components/agents/new-agent-creation/wizard-steps/MemoryStep"
import { MemoryFileSelector } from "../src-claude/components/memory/MemoryFileSelector"
import { WizardProvider } from "../src-claude/components/wizard"
import { getAutoMemPath } from "../src-claude/memdir/paths"
import { AppStoreContext, getDefaultAppState } from "../src-claude/state/AppState"
import { createStore } from "../src-claude/state/store"
import { installSettingsRuntimeBoundary } from "../src-claude/stodex/settings-runtime-boundary"
import { clearMemoryFileCaches } from "../src-claude/utils/claudemd"
import type { SettingsJson } from "../src-claude/utils/settings/types"

const prompt = "Review source and report only findings supported by evidence."
const agent: AgentWizardData = {
  agentType: "source-reviewer",
  whenToUse: "Review local changes",
  location: "projectSettings",
  systemPrompt: prompt,
  selectedTools: ["Read"],
  finalAgent: {
    agentType: "source-reviewer",
    whenToUse: "Review local changes",
    source: "projectSettings",
    getSystemPrompt: () => prompt,
    tools: ["Read"],
  },
}

for (const [name, step] of [
  ["color", ColorStep],
  ["memory", MemoryStep],
] as const) {
  test.each([undefined, "", "   "])(`${name} confirmation rejects missing or blank prompt %j`, async (systemPrompt) => {
    const completed: AgentWizardData[] = []
    const cancelled: boolean[] = []
    const harness = mount(
      <WizardProvider<AgentWizardData>
        steps={[step]}
        initialData={{ ...agent, systemPrompt }}
        title="Create new agent"
        onComplete={(data) => completed.push(data)}
        onCancel={() => cancelled.push(true)}
      />,
    )
    try {
      await frame(harness, name === "color" ? "Choosebackgroundcolor" : "Configureagentmemory")
      harness.stdin.write("\r")
      await frame(harness, "Systempromptisrequired")
      expect(completed).toHaveLength(0)
      harness.stdin.write("\u001b")
      await waitFor(() => cancelled.length > 0)
    } finally {
      harness.cleanup()
    }
  })
}

test("color and memory confirmations retain the actual prompt and selected tools", async () => {
  const completed: AgentWizardData[] = []
  const harness = mount(
    <WizardProvider<AgentWizardData>
      steps={[ColorStep, MemoryStep]}
      initialData={agent}
      title="Create new agent"
      onComplete={(data) => completed.push(data)}
      onCancel={() => {}}
    />,
  )
  try {
    await frame(harness, "Choosebackgroundcolor")
    harness.stdin.write("\r")
    await frame(harness, "Configureagentmemory")
    harness.stdin.write("\u001b[B")
    await frame(harness, "❯2.None")
    harness.stdin.write("\r")
    await waitFor(() => completed.length === 1)
    expect(completed[0]?.finalAgent?.getSystemPrompt()).toBe(prompt)
    expect(completed[0]?.finalAgent?.tools).toEqual(["Read"])
    expect(completed[0]?.finalAgent?.memory).toBeUndefined()
  } finally {
    harness.cleanup()
  }
})

test("memory confirmation rejects an absent final definition", async () => {
  const completed: AgentWizardData[] = []
  const harness = mount(
    <WizardProvider<AgentWizardData>
      steps={[MemoryStep]}
      initialData={{ ...agent, finalAgent: undefined }}
      title="Create new agent"
      onComplete={(data) => completed.push(data)}
      onCancel={() => {}}
    />,
  )
  try {
    await frame(harness, "Configureagentmemory")
    harness.stdin.write("\r")
    await frame(harness, "Agentdefinitionisrequired")
    expect(completed).toHaveLength(0)
  } finally {
    harness.cleanup()
  }
})

test("enabled agent memory appends its real scope instructions to the captured prompt", async () => {
  const fixture = await memoryFixture()
  const completed: AgentWizardData[] = []
  const harness = mount(
    <WizardProvider<AgentWizardData>
      steps={[MemoryStep]}
      initialData={agent}
      title="Create new agent"
      onComplete={(data) => completed.push(data)}
      onCancel={() => {}}
    />,
  )
  try {
    await mkdir(path.join(fixture.root, ".claude", "agent-memory", "source-reviewer"), { recursive: true })
    await frame(harness, "Configureagentmemory")
    harness.stdin.write("\r")
    await waitFor(() => completed.length === 1)
    const result = completed[0]?.finalAgent?.getSystemPrompt()
    expect(result?.startsWith(`${prompt}\n\n`)).toBe(true)
    expect(result).toContain("Persistent Agent Memory")
    expect(result).toContain("project-scope")
    expect(completed[0]?.finalAgent?.memory).toBe("project")
  } finally {
    harness.cleanup()
    await fixture.cleanup()
  }
})

test.each([false, true])(
  "native memory controls read consolidation metadata without loading a runner (lock=%s)",
  async (withLock) => {
    const fixture = await memoryFixture()
    const lock = path.join(fixture.memory, ".consolidate-lock")
    if (withLock) await Bun.write(lock, "fixture-only")
    const selected: string[] = []
    const cancelled: boolean[] = []
    const harness = mount(
      <MemoryFileSelector onSelect={(value) => selected.push(value)} onCancel={() => cancelled.push(true)} />,
    )
    try {
      const text = await frame(harness, withLock ? "lastran" : "never")
      expect(text).toContain("Auto-dream:on")
      expect(text).toContain("Usermemory")
      expect(text).toContain("Projectmemory")
      harness.stdin.write("\u001b[A")
      await frame(harness, "❯Auto-dream:on")
      harness.stdin.write("\r")
      await frame(harness, "Auto-dream:off")
      expect(await Bun.file(fixture.settingsFile).json()).toMatchObject({ autoDreamEnabled: false })
      expect(await Bun.file(lock).exists()).toBe(withLock)
      if (withLock) expect(await Bun.file(lock).text()).toBe("fixture-only")
      harness.stdin.write("\u001b[B")
      await frame(harness, "❯1.Usermemory")
      harness.stdin.write("\r")
      await waitFor(() => selected.length === 1)
      expect(selected[0]).toBe(path.join(fixture.config, "CLAUDE.md"))
      harness.stdin.write("\u001b")
      await waitFor(() => cancelled.length > 0)
    } finally {
      harness.cleanup()
      await fixture.cleanup()
    }
  },
)

async function memoryFixture() {
  const root = await mkdtemp(path.join(tmpdir(), "stodex-native-memory-"))
  const memory = path.join(root, "memory")
  const config = path.join(root, "config")
  const settingsFile = path.join(config, "settings.json")
  await Promise.all([mkdir(memory), mkdir(config)])
  const settings: SettingsJson = { autoMemoryEnabled: true, autoDreamEnabled: true, autoMemoryDirectory: memory }
  await Promise.all([
    Bun.write(settingsFile, JSON.stringify(settings)),
    Bun.write(path.join(config, "CLAUDE.md"), "User instructions"),
    Bun.write(path.join(root, "CLAUDE.md"), "Project instructions"),
  ])
  const previous = {
    original: getOriginalCwd(),
    project: getProjectRoot(),
    cwd: getCwdState(),
    config: process.env.CLAUDE_CONFIG_DIR,
    disabled: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY,
  }
  process.env.CLAUDE_CONFIG_DIR = config
  process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "0"
  setOriginalCwd(root)
  setProjectRoot(root)
  setCwdState(root)
  const uninstall = installSettingsRuntimeBoundary({
    getInitialSettings: () => settings,
    getSettingsForSource: (source) => (source === "userSettings" ? settings : null),
    getSettingsFilePathForSource: (source) => (source === "userSettings" ? settingsFile : undefined),
    getSettingsSourceDescription: () => undefined,
  })
  getAutoMemPath.cache.clear()
  clearMemoryFileCaches()
  return {
    root,
    memory,
    config,
    settingsFile,
    async cleanup() {
      uninstall()
      setOriginalCwd(previous.original)
      setProjectRoot(previous.project)
      setCwdState(previous.cwd)
      if (previous.config === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = previous.config
      if (previous.disabled === undefined) delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY
      else process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = previous.disabled
      getAutoMemPath.cache.clear()
      clearMemoryFileCaches()
      if (!path.resolve(root).startsWith(path.join(tmpdir(), "stodex-native-memory-")))
        throw new Error("Unexpected fixture path")
      await rm(root, { recursive: true, force: true })
    },
  }
}

function mount(node: React.ReactNode) {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "0"
  const stdout = Object.assign(new PassThrough(), { columns: 115, rows: 35, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const instance = renderSync(
    <KeybindingSetup
      loadBindings={() => ({
        bindings: parseBindings([
          { context: "Confirmation", bindings: { enter: "confirm:yes", escape: "confirm:no" } },
          {
            context: "Select",
            bindings: { up: "select:previous", down: "select:next", enter: "select:accept", escape: "select:cancel" },
          },
        ]),
        warnings: [],
      })}
      subscribeToChanges={() => () => {}}
    >
      <ThemeProvider initialState="dark">
        <AppStoreContext value={createStore(getDefaultAppState())}>
          <React.Suspense fallback={<Text>Loading memory</Text>}>{node}</React.Suspense>
        </AppStoreContext>
      </ThemeProvider>
    </KeybindingSetup>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  return {
    stdin,
    stdout,
    chunks,
    cleanup() {
      instance.unmount()
      instance.cleanup()
      if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
    },
  }
}

async function frame(harness: ReturnType<typeof mount>, expected: string) {
  let text = ""
  for (let attempts = 0; attempts < 80; attempts++) {
    await Bun.sleep(10)
    const start = harness.chunks.length
    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.forceRedraw()
    await waitFor(() => harness.chunks.length > start)
    text = stripAnsi(harness.chunks.slice(start).join("")).replace(/\s/g, "")
    if (text.includes(expected)) return text
    await Bun.sleep(25)
  }
  throw new Error(`Missing ${expected}: ${text}`)
}

async function waitFor(check: () => boolean) {
  for (let attempts = 0; attempts < 150; attempts++) {
    if (check()) return
    await Bun.sleep(20)
  }
  throw new Error("Agent/memory UI did not update")
}
