import { expect, test } from "bun:test"
import { feature } from "bun:bundle"
import { randomUUID } from "node:crypto"
import type { ToolUseContext } from "../src-claude/Tool"
import { getDefaultAppState } from "../src-claude/state/AppState"
import { createStore } from "../src-claude/state/store"
import { installSettingsRuntimeBoundary } from "../src-claude/stodex/settings-runtime-boundary"
import { getBuiltInAgents } from "../src-claude/tools/AgentTool/builtInAgents"
import { filterIncompleteToolCalls } from "../src-claude/tools/AgentTool/runAgent"
import { ConfigTool } from "../src-claude/tools/ConfigTool/ConfigTool"
import { isSupported } from "../src-claude/tools/ConfigTool/supportedSettings"
import { SendMessageTool } from "../src-claude/tools/SendMessageTool/SendMessageTool"
import { SkillTool } from "../src-claude/tools/SkillTool/SkillTool"
import { isDeferredTool } from "../src-claude/tools/ToolSearchTool/prompt"
import type { LocalAgentTaskState } from "../src-claude/tasks/LocalAgentTask/guards"
import { asAgentId } from "../src-claude/types/ids"
import type { AssistantMessage, Message } from "../src-claude/types/message"
import { FileStateCache } from "../src-claude/utils/fileStateCache"
import "../src-claude/stodex/runtime"

function context() {
  const state = createStore(getDefaultAppState())
  const value: ToolUseContext = {
    options: {
      commands: [],
      debug: false,
      mainLoopModel: "fixture",
      tools: [],
      verbose: false,
      thinkingConfig: { type: "disabled" },
      mcpClients: [],
      mcpResources: {},
      isNonInteractiveSession: true,
      agentDefinitions: { activeAgents: [], allAgents: [] },
    },
    abortController: new AbortController(),
    readFileState: new FileStateCache(10, 1024),
    messages: [],
    getAppState: state.getState,
    setAppState: state.setState,
    setInProgressToolUseIDs() {},
    setResponseLength() {},
    updateFileHistoryState() {},
    updateAttributionState() {},
  }
  return value
}

const parent: AssistantMessage = {
  type: "assistant",
  uuid: randomUUID(),
  message: { content: [{ type: "text", text: "Fixture" }] },
}
const denyToolUse = async () => ({ behavior: "deny" as const, message: "Fixture does not execute tools" })

test("unsupported private engines are disabled without replacing ordinary built-in agents", () => {
  expect(feature("COORDINATOR_MODE") ? true : false).toBe(false)
  expect(feature("MONITOR_TOOL") ? true : false).toBe(false)
  expect(feature("VOICE_MODE") ? true : false).toBe(false)
  expect(feature("EXPERIMENTAL_SKILL_SEARCH") ? true : false).toBe(false)
  expect(feature("UDS_INBOX") ? true : false).toBe(false)
  expect(feature("PROACTIVE") ? true : false).toBe(false)
  expect(feature("KAIROS") ? true : false).toBe(false)
  const names = getBuiltInAgents().map((agent) => agent.agentType)
  expect(names).toContain("general-purpose")
  expect(names).toContain("statusline-setup")
})

test("running subagents still receive messages through their real pending-message queue", async () => {
  const ctx = context()
  const agentId = asAgentId("a0123456789abcdef")
  const task: LocalAgentTaskState = {
    id: agentId,
    type: "local_agent",
    status: "running",
    description: "Fixture agent",
    startTime: 1,
    outputFile: "",
    outputOffset: 0,
    notified: false,
    agentId,
    prompt: "Fixture",
    agentType: "general-purpose",
    retrieved: false,
    lastReportedToolCount: 0,
    lastReportedTokenCount: 0,
    isBackgrounded: true,
    pendingMessages: [],
    retain: false,
    diskLoaded: false,
  }
  ctx.setAppState((state) => ({
    ...state,
    tasks: { ...state.tasks, [agentId]: task },
    agentNameRegistry: new Map([["fixture-agent", agentId]]),
  }))
  for (const to of ["fixture-agent", agentId]) {
    const input = { to, message: "Continue fixture work", summary: "Continue fixture" }
    expect(await SendMessageTool.validateInput?.(input, ctx)).toEqual({ result: true })
    expect(await SendMessageTool.checkPermissions(input, ctx)).toMatchObject({ behavior: "allow", updatedInput: input })
    expect((await SendMessageTool.call(input, ctx, denyToolUse, parent)).data).toMatchObject({ success: true })
  }
  expect(ctx.getAppState().tasks[agentId]).toMatchObject({
    status: "running",
    pendingMessages: ["Continue fixture work", "Continue fixture work"],
  })
  expect(task.pendingMessages).toEqual([])
})

test("ordinary teammate validation retains summary and structured-message constraints", async () => {
  const ctx = context()
  expect(await SendMessageTool.validateInput?.({ to: "peer", message: "Hi" }, ctx)).toMatchObject({
    result: false,
    message: "summary is required when message is a string",
  })
  expect(await SendMessageTool.validateInput?.({ to: "*", message: { type: "shutdown_request" } }, ctx)).toMatchObject({
    result: false,
  })
  expect(
    await SendMessageTool.validateInput?.(
      { to: "team-lead", message: { type: "shutdown_response", request_id: "shutdown", approve: false } },
      ctx,
    ),
  ).toMatchObject({ result: false, message: "reason is required when rejecting a shutdown request" })
  expect(
    await SendMessageTool.validateInput?.(
      {
        to: "team-lead",
        message: { type: "shutdown_response", request_id: "shutdown", approve: false, reason: "Still working" },
      },
      ctx,
    ),
  ).toEqual({ result: true })
})

test("Config retains settings reads and write approval while voice remains unsupported", async () => {
  const restore = installSettingsRuntimeBoundary({
    getInitialSettings: () => ({ autoMemoryEnabled: true }),
    getSettingsFilePathForSource: () => undefined,
    getSettingsForSource: () => ({}),
    getSettingsSourceDescription: () => undefined,
  })
  try {
    const ctx = context()
    expect(isSupported("voiceEnabled")).toBe(false)
    expect((await ConfigTool.call({ setting: "voiceEnabled", value: true }, ctx, denyToolUse, parent)).data).toEqual({
      success: false,
      error: 'Unknown setting: "voiceEnabled"',
    })
    expect((await ConfigTool.call({ setting: "autoMemoryEnabled" }, ctx, denyToolUse, parent)).data).toMatchObject({
      success: true,
      operation: "get",
      value: true,
    })
    expect(await ConfigTool.checkPermissions({ setting: "autoMemoryEnabled" }, ctx)).toMatchObject({
      behavior: "allow",
    })
    expect(await ConfigTool.checkPermissions({ setting: "autoMemoryEnabled", value: false }, ctx)).toMatchObject({
      behavior: "ask",
    })
    expect(
      (await ConfigTool.call({ setting: "autoMemoryEnabled", value: "invalid" }, ctx, denyToolUse, parent)).data,
    ).toMatchObject({ success: false, operation: "set", error: "autoMemoryEnabled requires true or false." })
  } finally {
    restore()
  }
})

test("ordinary skill inputs, inline results and deferred tool rules retain their public behavior", async () => {
  const ctx = context()
  expect(SkillTool.inputSchema.parse({ skill: "review", args: "src/index.ts" })).toEqual({
    skill: "review",
    args: "src/index.ts",
  })
  expect(await SkillTool.validateInput?.({ skill: " " }, ctx)).toMatchObject({ result: false, errorCode: 1 })
  const result = SkillTool.mapToolResultToToolResultBlockParam(
    { success: true, commandName: "review", status: "inline" },
    "skill",
  )
  expect(result.type).toBe("tool_result")
  expect(JSON.stringify(result)).toContain("review")
  expect(isDeferredTool(ConfigTool)).toBe(true)
  expect(isDeferredTool({ ...ConfigTool, alwaysLoad: true })).toBe(false)
  expect(isDeferredTool({ ...ConfigTool, name: "ToolSearch" })).toBe(false)
})

test("runAgent still retains complete tool exchanges and removes orphaned assistant calls", () => {
  const messages: Message[] = [
    {
      type: "assistant",
      uuid: randomUUID(),
      message: { content: [{ type: "tool_use", id: "complete", name: "Read", input: {} }] },
    },
    {
      type: "user",
      uuid: randomUUID(),
      message: { content: [{ type: "tool_result", tool_use_id: "complete", content: "Read result" }] },
    },
    {
      type: "assistant",
      uuid: randomUUID(),
      message: { content: [{ type: "tool_use", id: "orphan", name: "Read", input: {} }] },
    },
    parent,
  ]
  expect(filterIncompleteToolCalls(messages)).toEqual([messages[0], messages[1], parent])
})
