import { expect, test } from "bun:test"
import { instances, KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import { PassThrough } from "node:stream"
import React from "react"
import stripAnsi from "strip-ansi"
import { AgentDetail } from "../src-ccb/components/agents/AgentDetail"
import { AgentEditor } from "../src-ccb/components/agents/AgentEditor"
import { ToolSelector } from "../src-ccb/components/agents/ToolSelector"
import { validateAgent } from "../src-ccb/components/agents/validateAgent"
import { ToolsStep } from "../src-ccb/components/agents/new-agent-creation/wizard-steps/ToolsStep"
import type { AgentWizardData } from "../src-ccb/components/agents/new-agent-creation/types"
import { WizardProvider } from "../src-ccb/components/wizard"
import {
  filterToolsForAgent,
  resolveAgentTools,
} from "../src-ccb/_packages/builtin-tools/src/tools/AgentTool/agentToolUtils"
import { HooksConfigMenu } from "../src-ccb/components/hooks/HooksConfigMenu"
import {
  buildPermissionUpdates,
  buildPlanApprovalOptions,
} from "../src-ccb/components/permissions/ExitPlanModePermissionRequest/ExitPlanModePermissionRequest"
import { GoalReplaceConfirmDialog } from "../src-ccb/commands/goal/GoalReplaceConfirmDialog"
import { setGoal, clearGoal } from "../src-ccb/services/goal/goalState"
import { call } from "../src-ccb/commands/artifacts/artifacts"
import { AppStoreContext, getDefaultAppState } from "../src-claude/state/AppState"
import { createStore } from "../src-claude/state/store"
import { installSettingsRuntimeBoundary } from "../src-claude/stodex/settings-runtime-boundary"
import type { SettingsJson } from "../src-claude/utils/settings/types"

const agent = {
  agentType: "source-reviewer",
  whenToUse: "Review local source changes",
  source: "projectSettings" as const,
  tools: ["Read"],
  getSystemPrompt: () => "Review source changes and report findings supported by evidence.",
}

test("tool metadata filtering retains object identity, denies and plan-mode aliases", () => {
  const read = { name: "Read", marker: { source: "registered" } }
  const bash = { name: "Bash", marker: { source: "registered" } }
  const plan = { name: "PlanAlias", aliases: ["ExitPlanMode"], marker: { source: "registered" } }
  const tools = [read, bash, { name: "ExitPlanMode" }, { name: "mcp__fixture__read" }]
  const result = resolveAgentTools({ ...agent, tools: ["Read", "Bash", "Missing"], disallowedTools: ["Bash"] }, tools)
  expect(result.validTools).toEqual(["Read"])
  expect(result.invalidTools).toEqual(["Bash", "Missing"])
  expect(result.resolvedTools).toEqual([read])
  expect(result.resolvedTools[0]).toBe(read)
  expect(filterToolsForAgent({ tools, isBuiltIn: false, isAsync: true }).map((tool) => tool.name)).toEqual([
    "Read",
    "Bash",
    "mcp__fixture__read",
  ])
  expect(filterToolsForAgent({ tools: [plan], isBuiltIn: false, isAsync: true, permissionMode: "plan" })[0]).toBe(plan)
  expect(validateAgent(agent, [], []).errors).toContain("Invalid tools: Read")
})

test("copied tool selection keeps explicit none and all-tools semantics", async () => {
  const selected: Array<string[] | undefined> = []
  const cancelled: boolean[] = []
  const harness = mount(
    <ToolSelector
      tools={[{ name: "Read" }, { name: "mcp__fixture__read" }, { name: "ExitPlanMode" }]}
      initialTools={undefined}
      onComplete={(value) => selected.push(value)}
      onCancel={() => cancelled.push(true)}
    />,
  )
  try {
    expect(await frame(harness, "Alltoolsselected")).toContain("MCPtools")
    harness.stdin.write("\r")
    await waitFor(() => selected.length === 1)
    expect(selected[0]).toBeUndefined()
    harness.stdin.write("\u001b[B")
    await frame(harness, "Alltoolsselected")
    harness.stdin.write("\r")
    await frame(harness, "0of2toolsselected")
    harness.stdin.write("\u001b[A")
    await frame(harness, "❯[Continue]")
    harness.stdin.write("\r")
    await waitFor(() => selected.length === 2)
    expect(selected[1]).toEqual([])
    harness.stdin.write("\u001b")
    await waitFor(() => cancelled.length === 1)
  } finally {
    harness.cleanup()
  }
})

test("copied Agent details and editor preserve validation display and back navigation", async () => {
  const back: string[] = []
  const detail = mount(<AgentDetail agent={agent} tools={[]} onBack={() => back.push("detail")} />)
  try {
    expect(await frame(detail, "Unrecognized:Read")).toContain("Reviewlocalsourcechanges")
    detail.stdin.write("\u001b")
    await waitFor(() => back.includes("detail"))
  } finally {
    detail.cleanup()
  }
  const editor = mount(
    <AgentEditor agent={agent} tools={[]} onSaved={() => back.push("saved")} onBack={() => back.push("editor")} />,
  )
  try {
    await frame(editor, "Openineditor")
    editor.stdin.write("\u001b[B")
    await frame(editor, "❯Edittools")
    editor.stdin.write("\r")
    await frame(editor, "[Continue]")
    editor.stdin.write("\u001b")
    await frame(editor, "Openineditor")
    editor.stdin.write("\u001b")
    await waitFor(() => back.includes("editor"))
    expect(back).not.toContain("saved")
  } finally {
    editor.cleanup()
  }
})

test("copied tool wizard advances with the selected tool metadata", async () => {
  const completed: AgentWizardData[] = []
  const harness = mount(
    <WizardProvider<AgentWizardData>
      steps={[() => <ToolsStep tools={[]} />]}
      initialData={{ selectedTools: [] }}
      onComplete={(data) => completed.push(data)}
      onCancel={() => {}}
    />,
  )
  try {
    await frame(harness, "Selecttools")
    harness.stdin.write("\r")
    await waitFor(() => completed.length === 1)
    expect(completed[0]?.selectedTools).toBeUndefined()
  } finally {
    harness.cleanup()
  }
})

test("copied hooks entry reads native configured hooks and retains Escape ownership", async () => {
  const settings: SettingsJson = {
    disableAllHooks: true,
    hooks: { Stop: [{ hooks: [{ type: "command", command: "fixture only" }] }] },
  }
  const closed: boolean[] = []
  const harness = mount(<HooksConfigMenu toolNames={["Read"]} onExit={() => closed.push(true)} />, settings)
  try {
    const text = await frame(harness, "HookConfiguration-Disabled")
    expect(text).toContain("1configuredhook")
    harness.stdin.write("\u001b")
    await waitFor(() => closed.length === 1)
  } finally {
    harness.cleanup()
  }
})

test("goal replacement confirmation renders the actual goal and preserves cancel/confirm", async () => {
  const id = "copied-goal-ui-fixture"
  const currentGoal = setGoal("Keep this goal", { sessionId: id, tokenBudget: 100 })
  const calls: string[] = []
  const harness = mount(
    <GoalReplaceConfirmDialog
      currentGoal={currentGoal}
      newObjective="Replacement objective"
      onConfirm={() => calls.push("confirm")}
      onCancel={() => calls.push("cancel")}
    />,
  )
  try {
    const text = await frame(harness, "Replaceactivegoal?")
    expect(text).toContain("Keepthisgoal")
    expect(text).toContain("Tokens:0/100")
    harness.stdin.write("\u001b")
    await waitFor(() => calls.includes("cancel"))
    harness.stdin.write("\r")
    await waitFor(() => calls.includes("confirm"))
    expect(calls).toEqual(["cancel", "confirm"])
  } finally {
    harness.cleanup()
    clearGoal(id)
  }
})

test("artifact command renders without requiring a Tool context or opening a browser", async () => {
  const closed: boolean[] = []
  const harness = mount(await call(() => closed.push(true), { messages: [] }))
  try {
    const text = await frame(harness, "Artifacts(0)")
    expect(text).toContain("Noartifactsuploadedthissession")
    harness.stdin.write("q")
    await waitFor(() => closed.length === 1)
  } finally {
    harness.cleanup()
  }
})

test("copied plan approval keeps session-only updates and manual-approval choice", () => {
  expect(buildPermissionUpdates("acceptEdits")).toEqual([
    { type: "setMode", mode: "acceptEdits", destination: "session" },
  ])
  const options = buildPlanApprovalOptions({
    showClearContext: false,
    showUltraplan: false,
    usedPercent: 30,
    isAutoModeAvailable: false,
    isBypassPermissionsModeAvailable: false,
    onFeedbackChange: () => {},
  })
  expect(options.map((option) => option.value)).toEqual([
    "yes-accept-edits-keep-context",
    "yes-default-keep-context",
    "no",
  ])
})

function mount(node: React.ReactNode, settings: SettingsJson = {}) {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "0"
  const restoreSettings = installSettingsRuntimeBoundary({
    getInitialSettings: () => settings,
    getSettingsFilePathForSource: () => undefined,
    getSettingsForSource: (source) => (source === "projectSettings" ? settings : null),
    getSettingsSourceDescription: () => undefined,
  })
  const stdout = Object.assign(new PassThrough(), { columns: 110, rows: 40, isTTY: true })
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
          {
            context: "Confirmation",
            bindings: { up: "confirm:previous", down: "confirm:next", enter: "confirm:yes", escape: "confirm:no" },
          },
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
        <AppStoreContext value={createStore({ ...getDefaultAppState(), settings })}>{node}</AppStoreContext>
      </ThemeProvider>
    </KeybindingSetup>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  const errors: unknown[] = []
  void instance.waitUntilExit().catch((error: unknown) => errors.push(error))
  return {
    stdin,
    stdout,
    chunks,
    errors,
    cleanup() {
      instance.unmount()
      instance.cleanup()
      restoreSettings()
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
    await waitFor(() => {
      if (harness.errors.length > 0) throw harness.errors[0]
      return harness.chunks.length > start
    })
    text = stripAnsi(harness.chunks.slice(start).join("")).replace(/\s/g, "")
    if (text.includes(expected)) return text
    await Bun.sleep(25)
  }
  throw new Error(`Missing ${expected}: ${text}`)
}

async function waitFor(check: () => boolean) {
  for (let attempts = 0; attempts < 100; attempts++) {
    if (check()) return
    await Bun.sleep(20)
  }
  throw new Error("Copied settings interaction timed out")
}
