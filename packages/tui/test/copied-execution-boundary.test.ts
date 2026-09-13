import { expect, test } from "bun:test"
import { createHostHandle } from "@claude-code-best/workflow-engine"
import type { ToolUseContext } from "../src-ccb/Tool"
import { InProcessBackend } from "../src-ccb/utils/swarm/backends/InProcessBackend"
import {
  runInProcessTeammate,
  startInProcessTeammate,
  type InProcessRunnerConfig,
} from "../src-ccb/utils/swarm/inProcessRunner"
import {
  claudeCodeBackend,
  extractStructuredOutput,
  mapWorkflowModel,
} from "../src-ccb/workflow/backends/claudeCodeBackend"
import { buildToolIndex, searchTools } from "../src-ccb/services/searchExtraTools/toolIndex"
import {
  formatDeferredToolLine,
  isDeferredTool,
} from "../src-ccb/_packages/builtin-tools/src/tools/SearchExtraToolsTool/prompt"
import { runAgent, filterIncompleteToolCalls } from "../src-claude/tools/AgentTool/runAgent"
import { SendMessageTool } from "../src-claude/tools/SendMessageTool/SendMessageTool"
import { TeamDeleteTool } from "../src-claude/tools/TeamDeleteTool/TeamDeleteTool"
import {
  spawnTeammate,
  resolveTeammateModel,
  generateUniqueTeammateName,
} from "../src-claude/tools/shared/spawnMultiAgent"
import { decodeWebFetchText } from "../src-claude/tools/WebFetchTool/utils"
import "../src-claude/stodex/runtime"

test("copied tool entries reuse the actual native execution functions", async () => {
  const agent = await import("../src-ccb/_packages/builtin-tools/src/tools/AgentTool/runAgent")
  const send = await import("../src-ccb/_packages/builtin-tools/src/tools/SendMessageTool/SendMessageTool")
  const remove = await import("../src-ccb/_packages/builtin-tools/src/tools/TeamDeleteTool/TeamDeleteTool")
  const spawn = await import("../src-ccb/_packages/builtin-tools/src/tools/shared/spawnMultiAgent")
  expect(agent.runAgent).toBe(runAgent)
  expect(agent.filterIncompleteToolCalls).toBe(filterIncompleteToolCalls)
  expect(send.SendMessageTool).toBe(SendMessageTool)
  expect(remove.TeamDeleteTool).toBe(TeamDeleteTool)
  expect(spawn.spawnTeammate).toBe(spawnTeammate)
  expect(spawn.resolveTeammateModel).toBe(resolveTeammateModel)
  expect(spawn.generateUniqueTeammateName).toBe(generateUniqueTeammateName)
  expect(spawn.resolveTeammateModel("inherit", "fixture-model")).toBe("fixture-model")
})

test("tool discovery needs only its real metadata and indexes native tool prompts", async () => {
  const metadata = Object.freeze({ name: "mcp__fixture__search", alwaysLoad: false })
  expect(isDeferredTool(metadata)).toBe(true)
  expect(formatDeferredToolLine(metadata)).toBe(metadata.name)
  expect(isDeferredTool({ name: "Read" })).toBe(false)
  expect(isDeferredTool({ ...metadata, alwaysLoad: true })).toBe(false)
  const index = await buildToolIndex([SendMessageTool, TeamDeleteTool])
  expect(index.map((entry) => entry.name).sort()).toEqual(["SendMessage", "TeamDelete"])
  expect(index.every((entry) => entry.description.length > 0)).toBe(true)
  expect(searchTools("send message teammate", index, 5).map((entry) => entry.name)).toContain("SendMessage")
})

test("copied HTTP boundary preserves real response bytes for the shared HTML decoder", async () => {
  const web = await import("../src-ccb/_packages/builtin-tools/src/tools/WebFetchTool/utils")
  const html = '<h1>Fixture</h1><p>正文 <a href="https://example.test">link</a></p>'
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })
    },
  })
  try {
    const response = await web.getWithPermittedRedirects(
      `http://127.0.0.1:${server.port}`,
      new AbortController().signal,
      web.isPermittedRedirect,
    )
    if ("type" in response) throw new Error("Unexpected fixture redirect")
    expect(Buffer.from(response.data).toString()).toBe(html)
    const decoded = await decodeWebFetchText(Buffer.from(response.data), "text/html; charset=utf-8")
    expect(decoded.content).toContain("# Fixture")
    expect(decoded.content).toContain("正文 [link](https://example.test)")
    expect(decoded.bytes).toBe(Buffer.byteLength(decoded.content))
    expect(web.validateURL("file:///fixture")).toBe(false)
  } finally {
    await server.stop(true)
  }
})

test("unconnected Workflow backend fails before host access, progress, or agent registration", async () => {
  const events: string[] = []
  await expect(
    claudeCodeBackend.run(
      { prompt: "Fixture", isolation: "worktree" },
      {
        host: createHostHandle({
          get toolUseContext() {
            events.push("host")
            throw new Error("Unexpected host access")
          },
        }),
        signal: new AbortController().signal,
        runId: "fixture-run",
        agentId: 1,
        onProgress() {
          events.push("progress")
        },
        registerAgentAbort() {
          events.push("register")
        },
        unregisterAgentAbort() {
          events.push("unregister")
        },
      },
    ),
  ).rejects.toThrow("use the Stodex host Workflow runtime")
  expect(events).toEqual([])
  expect(
    extractStructuredOutput([{ type: "text", text: 'Summary\n```json\n{"nested":{"text":"brace }"}}\n```' }]),
  ).toEqual({ nested: { text: "brace }" } })
  expect(extractStructuredOutput([{ type: "text", text: "No object" }])).toBeNull()
  expect(mapWorkflowModel("fixture/model")).toBe("fixture/model")
})

test("copied teammate spawn and both runner entrypoints fail without touching task state", async () => {
  const events: string[] = []
  const unexpected = () => {
    events.push("state")
    throw new Error("Unexpected task state access")
  }
  const context: ToolUseContext = {
    get options() {
      return unexpected()
    },
    get abortController() {
      return unexpected()
    },
    get readFileState() {
      return unexpected()
    },
    get messages() {
      return unexpected()
    },
    getAppState: unexpected,
    setAppState: unexpected,
    setInProgressToolUseIDs: unexpected,
    setResponseLength: unexpected,
    updateFileHistoryState: unexpected,
    updateAttributionState: unexpected,
  }
  const backend = new InProcessBackend()
  backend.setContext(context)
  expect(await backend.isAvailable()).toBe(false)
  expect(
    await backend.spawn({
      name: "fixture-agent",
      teamName: "fixture-team",
      prompt: "Fixture",
      cwd: import.meta.dir,
      parentSessionId: "fixture-session",
    }),
  ).toEqual({
    success: false,
    agentId: "fixture-agent@fixture-team",
    error: "The copied teammate backend is unavailable in Stodex; use the Stodex host teammate runtime",
  })
  const identity = {
    agentId: "fixture-agent@fixture-team",
    agentName: "fixture-agent",
    teamName: "fixture-team",
    planModeRequired: false,
    parentSessionId: "fixture-session",
  }
  const config: InProcessRunnerConfig = {
    identity,
    taskId: "fixture-task",
    prompt: "Fixture",
    toolUseContext: context,
    abortController: new AbortController(),
    teammateContext: { ...identity, isInProcess: true, abortController: new AbortController() },
  }
  await expect(runInProcessTeammate(config)).rejects.toThrow("use the Stodex host teammate runtime")
  expect(() => startInProcessTeammate(config)).toThrow("use the Stodex host teammate runtime")
  expect(events).toEqual([])
})
