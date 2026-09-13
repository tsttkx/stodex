import { expect, test } from "bun:test"
import { z } from "zod/v4"
import type { ReactNode } from "react"
import { buildTool, type Tools } from "../src-ccb/Tool"
import type { LocalJSXCommandContext, Command } from "../src-ccb/types/command"
import type { CanUseToolFn } from "../src-ccb/types/permissions"
import { getDefaultAppState } from "../src-ccb/state/AppStateStore"
import { createStore } from "../src-ccb/state/store"
import { FileStateCache } from "../src-ccb/utils/fileStateCache"
import { callContextShellTool } from "../src-ccb/utils/contextShellTool"
import { executeShellCommandsInPrompt } from "../src-ccb/utils/promptShellExecution"
import { processBashCommand } from "../src-ccb/utils/processUserInput/processBashCommand"
import { processSlashCommand } from "../src-ccb/utils/processUserInput/processSlashCommand"
import { call } from "../src-ccb/commands/fork/fork"
import { getSessionId } from "../src-ccb/bootstrap/state"
import { getSessionHooks } from "../src-ccb/utils/hooks/sessionHooks"

function context(tools: Tools = [], commands: Command[] = []): LocalJSXCommandContext {
  const store = createStore(getDefaultAppState())
  return {
    options: {
      commands,
      tools,
      debug: false,
      verbose: false,
      mainLoopModel: "test-model",
      thinkingConfig: { type: "disabled" },
      mcpClients: [],
      mcpResources: {},
      isNonInteractiveSession: false,
      agentDefinitions: { allAgents: [], activeAgents: [] },
      ideInstallationStatus: null,
      theme: "dark",
    },
    abortController: new AbortController(),
    readFileState: new FileStateCache(10, 1024),
    getAppState: store.getState,
    setAppState: store.setState,
    setInProgressToolUseIDs: () => {},
    setResponseLength: () => {},
    updateFileHistoryState: () => {},
    updateAttributionState: () => {},
    messages: [],
    setMessages: () => {},
    onChangeAPIKey: () => {},
    canUseTool: async () => ({ behavior: "allow" }),
  }
}

function shell(result: unknown = { stdout: "shell output", stderr: "", interrupted: false }) {
  const calls: Array<{
    input: Record<string, unknown>
    context: LocalJSXCommandContext | object
    canUseTool: CanUseToolFn
  }> = []
  const tool = buildTool({
    name: "Bash",
    aliases: ["PowerShell"],
    inputSchema: z.object({ command: z.string(), dangerouslyDisableSandbox: z.boolean().optional() }),
    maxResultSizeChars: 10000,
    description: async () => "Fixture shell",
    prompt: async () => "Fixture shell",
    call: async (input, context, canUseTool, _parent, onProgress) => {
      calls.push({ input, context, canUseTool })
      onProgress?.({ toolUseID: "fixture-call", data: { type: "bash_progress", output: 2, fullOutput: "" } })
      onProgress?.({ toolUseID: "fixture-call", data: { type: "bash_progress", output: "line", fullOutput: "line" } })
      return { data: result }
    },
    renderToolUseMessage: () => null,
    mapToolResultToToolResultBlockParam: (data: unknown, toolUseID: string) => ({
      type: "tool_result",
      tool_use_id: toolUseID,
      content:
        typeof data === "object" && data !== null && "stdout" in data && typeof data.stdout === "string"
          ? data.stdout
          : "",
    }),
  })
  return { tool, calls }
}

test("shell calls use only the registered tool, permission-updated input and original context", async () => {
  const fixture = shell()
  const ctx = context([fixture.tool])
  const approved: string[] = []
  const progress: string[] = []
  ctx.canUseTool = async (tool, input, receivedContext, parent, toolUseID) => {
    expect(tool).toBe(fixture.tool)
    expect(receivedContext).toBe(ctx)
    expect(parent.type).toBe("assistant")
    expect(toolUseID).not.toBe("")
    approved.push(String(input.command))
    return { behavior: "allow", updatedInput: { command: "approved command" } }
  }
  const result = await callContextShellTool(ctx, "Bash", { command: "original command" }, (data) =>
    progress.push(data.output),
  )
  expect(approved).toEqual(["original command"])
  expect(fixture.calls).toHaveLength(1)
  expect(fixture.calls[0]?.input).toEqual({ command: "approved command" })
  expect(fixture.calls[0]?.context).toBe(ctx)
  expect(fixture.calls[0]?.canUseTool).toBe(ctx.canUseTool)
  expect(progress).toEqual(["line"])
  expect(result.data.stdout).toBe("shell output")
})

test.each(["deny", "ask"] as const)("shell %s decisions prevent tool execution", async (behavior) => {
  const fixture = shell()
  const ctx = context([fixture.tool])
  ctx.canUseTool = async () => ({ behavior, message: "Permission unavailable" })
  await expect(callContextShellTool(ctx, "Bash", { command: "must not execute" })).rejects.toThrow(
    "Permission unavailable",
  )
  expect(fixture.calls).toHaveLength(0)
})

test("missing tools and cancellation never fall back to native shell execution", async () => {
  await expect(callContextShellTool(context(), "PowerShell", { command: "unregistered" })).rejects.toThrow(
    "PowerShell is unavailable",
  )
  const fixture = shell()
  const ctx = context([fixture.tool])
  ctx.abortController.abort()
  await expect(callContextShellTool(ctx, "Bash", { command: "cancelled" })).rejects.toMatchObject({
    name: "AbortError",
  })
  const pending = context([fixture.tool])
  pending.canUseTool = async () => {
    pending.abortController.abort()
    return { behavior: "allow" }
  }
  await expect(callContextShellTool(pending, "Bash", { command: "cancelled after approval" })).rejects.toMatchObject({
    name: "AbortError",
  })
  expect(fixture.calls).toHaveLength(0)
})

test.each([
  undefined,
  null,
  {},
  { stdout: 1, stderr: "", interrupted: false },
  { stdout: "", stderr: "", interrupted: "false" },
])("shell result boundary rejects malformed data %j", async (result) => {
  const fixture = shell(result === undefined ? { stdout: undefined } : result)
  await expect(callContextShellTool(context([fixture.tool]), "Bash", { command: "fixture" })).rejects.toThrow(
    "Invalid Bash result",
  )
})

test("prompt shell interpolation preserves literal output and refuses denied execution", async () => {
  const output = "$& $$ $` $'"
  const fixture = shell({ stdout: output, stderr: "", interrupted: false, persistedOutputPath: "/fixture/output" })
  const ctx = context([fixture.tool])
  expect(await executeShellCommandsInPrompt("Before !`fixture` after", ctx, "check")).toBe(`Before ${output} after`)
  expect(await executeShellCommandsInPrompt("Before\n```!\nfixture\n```\nafter", ctx, "check")).toBe(
    `Before\n${output}\nafter`,
  )
  expect(await executeShellCommandsInPrompt("Plain prompt without commands", context(), "check")).toBe(
    "Plain prompt without commands",
  )
  ctx.canUseTool = async () => ({ behavior: "deny", message: "Explicit deny" })
  await expect(executeShellCommandsInPrompt("!`blocked`", ctx, "check")).rejects.toThrow("Explicit deny")
  expect(fixture.calls).toHaveLength(2)
})

test("interactive Bash keeps stdout/stderr, progress and final JSX cleanup", async () => {
  const fixture = shell({ stdout: "literal $& output", stderr: "error <tag>", interrupted: false })
  const jsx: Array<ReactNode> = []
  const result = await processBashCommand("fixture", [], [], context([fixture.tool]), (state) => jsx.push(state?.jsx))
  expect(result.shouldQuery).toBe(false)
  expect(JSON.stringify(result.messages)).toContain("<bash-stdout>literal $& output</bash-stdout>")
  expect(JSON.stringify(result.messages)).toContain("<bash-stderr>error &lt;tag&gt;</bash-stderr>")
  expect(fixture.calls[0]?.input.dangerouslyDisableSandbox).toBe(true)
  expect(jsx).toHaveLength(3)
  expect(jsx.at(-1)).toBeUndefined()
})

test("local and JSX commands retain mirror callbacks and context", async () => {
  const commands: Command[] = [
    {
      type: "local",
      name: "local-fixture",
      description: "Fixture",
      supportsNonInteractive: true,
      load: async () => ({
        call: async (args, ctx) => ({ type: "text", value: `${args}:${ctx.options.mainLoopModel}` }),
      }),
    },
    {
      type: "local-jsx",
      name: "jsx-fixture",
      description: "Fixture",
      load: async () => ({
        call: async (onDone, ctx, args) => {
          onDone(`${args}:${ctx.options.mainLoopModel}`, { display: "system" })
          return null
        },
      }),
    },
  ]
  const ctx = context([], commands)
  const local = await processSlashCommand("/local-fixture hello", [], [], [], ctx, () => {})
  expect(JSON.stringify(local.messages)).toContain("hello:test-model")
  expect(local.shouldQuery).toBe(false)
  const jsx = await processSlashCommand("/jsx-fixture world", [], [], [], ctx, () => {})
  expect(JSON.stringify(jsx.messages)).toContain("world:test-model")
  expect(jsx.shouldQuery).toBe(false)
})

test("forked skills and the fork command cannot claim execution through the empty native runner", async () => {
  const prompts: string[] = []
  const command: Command = {
    type: "prompt",
    name: "fork-fixture",
    description: "Fixture",
    context: "fork",
    source: "builtin",
    progressMessage: "Working",
    contentLength: 10,
    getPromptForCommand: async () => {
      prompts.push("called")
      return [{ type: "text", text: "Do work" }]
    },
  }
  const ctx = context([], [command])
  const result = await processSlashCommand("/fork-fixture", [], [], [], ctx, () => {})
  expect(JSON.stringify(result.messages)).toContain("Forked skills are unavailable")
  expect(JSON.stringify(result.messages)).not.toContain("Command completed")
  expect(result.shouldQuery).toBe(false)
  expect(prompts).toHaveLength(0)
  const messages: Array<string | undefined> = []
  await call((message) => messages.push(message), ctx, "Inspect source")
  expect(messages).toHaveLength(1)
  expect(messages[0]).toMatch(/not enabled|unavailable/)
  expect(messages[0]).not.toContain("started with directive")
})

test("ordinary prompt skills retain content, allowed tools and hooks in the calling store", async () => {
  const hook = { type: "command", command: "fixture hook" } as const
  const command: Command = {
    type: "prompt",
    name: "inline-fixture",
    description: "Fixture",
    source: "builtin",
    progressMessage: "Loading fixture",
    contentLength: 10,
    allowedTools: ["Read"],
    hooks: { PostToolUse: [{ matcher: "Read", hooks: [hook] }] },
    getPromptForCommand: async (args, receivedContext) => {
      expect(receivedContext).toBe(ctx)
      return [{ type: "text", text: `Review local source: ${args}` }]
    },
  }
  const ctx = context([], [command])
  const result = await processSlashCommand("/inline-fixture evidence", [], [], [], ctx, () => {})
  expect(result.shouldQuery).toBe(true)
  expect(JSON.stringify(result.messages)).toContain("Review local source: evidence")
  expect(result.allowedTools).toEqual(["Read"])
  expect(getSessionHooks(ctx.getAppState(), getSessionId()).get("PostToolUse")?.[0]?.hooks).toEqual([hook])
})
