import { ConfigV1 } from "@stodex-ai/core/v1/config/config"
import { SessionV1 } from "@stodex-ai/core/v1/session"
import { Database } from "@stodex-ai/core/database/database"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { SessionProjector } from "@stodex-ai/core/session/projector"
import { eq } from "drizzle-orm"
import { EventV2Bridge } from "@/event-v2-bridge"
import { beforeAll, expect } from "bun:test"
import { Global } from "@stodex-ai/core/global"
import { markPluginDependenciesReady } from "../fixture/plugin"
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Layer } from "effect"
import path from "path"
import { fileURLToPath } from "url"
import { NamedError } from "@stodex-ai/core/util/error"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { BackgroundJob } from "@/background/job"
import { Command } from "../../src/command"
import { Config } from "@/config/config"
import { LSP } from "@/lsp/lsp"
import { MCP } from "../../src/mcp"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import { Provider as ProviderSvc } from "@/provider/provider"
import { Env } from "../../src/env"
import { Git } from "../../src/git"
import { Image } from "../../src/image/image"

import { Question } from "../../src/question"
import { Todo } from "../../src/session/todo"
import { Session } from "@/session/session"
import { SessionMessageTable } from "@stodex-ai/core/session/sql"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { SessionCompaction } from "../../src/session/compaction"
import { CacheSafeParamsSlot } from "../../src/session/cache-safe-params-slot"
import { SessionSummary } from "../../src/session/summary"
import { Instruction } from "../../src/session/instruction"
import { SessionProcessor } from "../../src/session/processor"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionRevert } from "../../src/session/revert"
import { SessionRunState } from "../../src/session/run-state"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import { SessionRetry } from "../../src/session/retry"
import { CompletionCheck } from "../../src/session/completion-check"
import { TaskTool } from "../../src/tool/task"
import { CoordinatorTickTool } from "../../src/tool/coordinator"
import { harvestToolExecutions, hasSuccessfulExecution, WEB_TOOLS } from "../../src/tool/coordinator-evidence"
import { SessionV2 } from "@stodex-ai/core/session"
import { SessionExecution } from "@stodex-ai/core/session/execution"
import { Skill } from "../../src/skill"
import { SystemPrompt } from "../../src/session/system"
import { Shell } from "@stodex-ai/core/shell"
import { Snapshot } from "../../src/snapshot"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { CrossSpawnSpawner } from "@stodex-ai/core/cross-spawn-spawner"
import { Ripgrep } from "@stodex-ai/core/ripgrep"
import { Format } from "../../src/format"
import { TestInstance, tmpdirScoped } from "../fixture/fixture"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"
import { reply, TestLLMServer } from "../lib/llm-server"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { ModelV2 } from "@stodex-ai/core/model"
import { LocationServiceMap, locationServiceMapLayer } from "@stodex-ai/core/location-services"
import {
  bindCoordinatorSession,
  claimCoordinatorDispatch,
  claimCoordinatorOutbox,
  commitTaskArtifact,
  completeCoordinatorOutbox,
  confirmCoordinatorDispatch,
  createCoordinatorExecution,
  finishCoordinatorJob,
  issueTaskDispatch,
  listCoordinatorDispatchActions,
  listCoordinatorJobs,
  observeTaskDispatch,
  readCoordinatorReviewDecision,
  readTaskGraph,
  readTaskRuntime,
  registerCoordinatorJob,
  setCoordinatorSessionScope,
  startCoordinatorJob,
  writeTaskGraph,
  writeTaskRuntime,
} from "../../src/tool/coordinator-state"
import { InstanceState } from "@/effect/instance-state"
import { MemoryDream } from "@/memory/dream"
import { MemoryPaths } from "@/memory/paths"

beforeAll(() => markPluginDependenciesReady(Global.Path.config))

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
  }),
)

const ref = {
  providerID: ProviderV2.ID.make("test"),
  modelID: ModelV2.ID.make("test-model"),
}

function withSh<A, E, R>(fx: () => Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const prev = process.env.SHELL
      process.env.SHELL = "/bin/sh"
      Shell.preferred.reset()
      return prev
    }),
    () => fx(),
    (prev) =>
      Effect.sync(() => {
        if (prev === undefined) delete process.env.SHELL
        else process.env.SHELL = prev
        Shell.preferred.reset()
      }),
  )
}

function toolPart(parts: SessionV1.Part[]) {
  return parts.find((part): part is SessionV1.ToolPart => part.type === "tool")
}

type CompletedToolPart = SessionV1.ToolPart & { state: SessionV1.ToolStateCompleted }
type ErrorToolPart = SessionV1.ToolPart & { state: SessionV1.ToolStateError }

function completedTool(parts: SessionV1.Part[]) {
  const part = toolPart(parts)
  expect(part?.state.status).toBe("completed")
  return part?.state.status === "completed" ? (part as CompletedToolPart) : undefined
}

function errorTool(parts: SessionV1.Part[]) {
  const part = toolPart(parts)
  expect(part?.state.status).toBe("error")
  return part?.state.status === "error" ? (part as ErrorToolPart) : undefined
}

function makeMcp(instructions: MCP.ServerInstructions[] = []) {
  return Layer.succeed(
    MCP.Service,
    MCP.Service.of({
      inspect: () => Effect.succeed({}),
      project: () => Effect.succeed({ pending: [], errors: [] }),
      approveProject: () => Effect.die("unexpected MCP approval in prompt tests"),
      setEnabled: () => Effect.die("unexpected MCP settings update in prompt tests"),
      status: () => Effect.succeed({}),
      clients: () => Effect.succeed({}),
      instructions: () => Effect.succeed(instructions),
          tools: () => Effect.succeed({}),
          callTool: () => Effect.die("unexpected MCP tool call"),
      prompts: () => Effect.succeed({}),
      resources: () => Effect.succeed({}),
      resourceTemplates: () => Effect.succeed({}),
      configureSession: () => Effect.succeed({}),
      releaseSession: () => Effect.void,
      add: () => Effect.succeed({ status: { status: "disabled" as const } }),
      connect: () => Effect.void,
      disconnect: () => Effect.void,
      getPrompt: () => Effect.succeed(undefined),
      readResource: () => Effect.succeed(undefined),
      startAuth: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
      authenticate: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
      finishAuth: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
      removeAuth: () => Effect.void,
      supportsOAuth: () => Effect.succeed(false),
      hasStoredTokens: () => Effect.succeed(false),
      getAuthStatus: () => Effect.succeed("not_authenticated" as const),
    }),
  )
}

const lsp = Layer.succeed(
  LSP.Service,
  LSP.Service.of({
    init: () => Effect.void,
    status: () => Effect.succeed([]),
    hasClients: () => Effect.succeed(false),
    touchFile: () => Effect.void,
    diagnostics: () => Effect.succeed({}),
    hover: () => Effect.succeed(undefined),
    definition: () => Effect.succeed([]),
    references: () => Effect.succeed([]),
    implementation: () => Effect.succeed([]),
    documentSymbol: () => Effect.succeed([]),
    workspaceSymbol: () => Effect.succeed([]),
    prepareCallHierarchy: () => Effect.succeed([]),
    incomingCalls: () => Effect.succeed([]),
    outgoingCalls: () => Effect.succeed([]),
  }),
)

const processorCreateStarted: Array<() => void> = []
const blockingProcessor = Layer.succeed(
  SessionProcessor.Service,
  SessionProcessor.Service.of({
    create: () => Effect.sync(() => processorCreateStarted.shift()?.()).pipe(Effect.andThen(Effect.never)),
  }),
)

const runtimeFlags = RuntimeFlags.layer({ experimentalEventSystem: true })

const testLLMServerNode = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })

const promptRoot = LayerNode.group([
  SessionPrompt.node,
  Session.node,
  SessionProjector.node,
  MessageV2.node,
  Snapshot.node,
  LLM.node,
  Env.node,
  AgentSvc.node,
  Command.node,
  Permission.node,
  Plugin.node,
  Config.node,
  ProviderSvc.node,
  LSP.node,
  MCP.node,
  FSUtil.node,
  BackgroundJob.node,
  SessionStatus.node,
  SessionRunState.node,
  Database.node,
  EventV2Bridge.node,
  Question.node,
  Todo.node,
  ToolRegistry.node,
  Skill.node,
  Git.node,
  Ripgrep.node,
  Format.node,
  Truncate.node,
  SessionProcessor.node,
  Image.node,
  SessionCompaction.node,
  SessionRevert.node,
  Instruction.node,
  SystemPrompt.node,
  CrossSpawnSpawner.node,
  RuntimeFlags.node,
])

function makePrompt(input?: { mcpInstructions?: MCP.ServerInstructions[]; processor?: "blocking" }) {
  const replacements = [
    [SessionSummary.node, summary],
    [LSP.node, lsp],
    [MCP.node, makeMcp(input?.mcpInstructions)],
    [RuntimeFlags.node, runtimeFlags],
  ] as const
  if (input?.processor === "blocking") {
    return AppNodeBuilder.build(promptRoot, [...replacements, [SessionProcessor.node, blockingProcessor]])
  }
  return AppNodeBuilder.build(promptRoot, replacements)
}

function makeHttp(input?: { mcpInstructions?: MCP.ServerInstructions[]; processor?: "blocking" }) {
  const root = LayerNode.group([promptRoot, testLLMServerNode])
  const replacements = [
    [SessionSummary.node, summary],
    [LSP.node, lsp],
    [MCP.node, makeMcp(input?.mcpInstructions)],
    [RuntimeFlags.node, runtimeFlags],
  ] as const
  if (input?.processor === "blocking") {
    return AppNodeBuilder.build(root, [...replacements, [SessionProcessor.node, blockingProcessor]])
  }
  return AppNodeBuilder.build(root, replacements)
}

function makeHttpNoLLMServer(input?: { mcpInstructions?: MCP.ServerInstructions[]; processor?: "blocking" }) {
  return makePrompt(input)
}

const it = testEffect(makeHttp())
const noLLMServer = testEffect(makeHttpNoLLMServer())
const raceNoLLMServer = testEffect(makeHttpNoLLMServer({ processor: "blocking" }))
const withMcpInstructions = testEffect(
  makeHttp({
    mcpInstructions: [
      {
        name: "guide-server",
        instructions: "Use lookup before mutate.",
        tools: ["guide-server_lookup"],
      },
    ],
  }),
)
const unix = process.platform !== "win32" ? it.instance : it.instance.skip
const unixNoLLMServer = process.platform !== "win32" ? noLLMServer.instance : noLLMServer.instance.skip

// Config that registers a custom "test" provider with a "test-model" model
// so provider model lookup succeeds inside the loop.
const cfg = {
  provider: {
    test: {
      name: "Test",
      id: "test",
      env: [],
      npm: "@ai-sdk/openai-compatible",
      models: {
        "test-model": {
          id: "test-model",
          name: "Test Model",
          attachment: false,
          reasoning: false,
          temperature: false,
          tool_call: true,
          release_date: "2025-01-01",
          limit: { context: 100000, output: 10000 },
          cost: { input: 0, output: 0 },
          options: {},
        },
      },
      options: {
        apiKey: "test-key",
        baseURL: "http://localhost:1/v1",
      },
    },
  },
}

function providerCfg(url: string) {
  return {
    ...cfg,
    provider: {
      ...cfg.provider,
      test: {
        ...cfg.provider.test,
        options: {
          ...cfg.provider.test.options,
          baseURL: url,
        },
      },
    },
  }
}

function deepSeekProviderCfg(url: string) {
  const config = providerCfg(url)
  return {
    ...config,
    provider: {
      ...config.provider,
      test: {
        ...config.provider.test,
        npm: "@ai-sdk/openai",
        models: {
          "deepseek-v4-flash": {
            ...config.provider.test.models["test-model"],
            id: "deepseek-v4-flash",
            name: "DeepSeek V4 Flash",
            reasoning: true,
            variants: { high: { reasoningEffort: "high" } },
            options: { setCacheKey: true },
          },
        },
      },
    },
  }
}

const writeText = Effect.fn("test.writeText")(function* (file: string, text: string) {
  const fs = yield* FSUtil.Service
  yield* fs.writeWithDirs(file, text)
})

const writeConfig = Effect.fn("test.writeConfig")(function* (dir: string, config: Partial<ConfigV1.Info>) {
  yield* writeText(
    path.join(dir, "stodex.json"),
    JSON.stringify({ $schema: "https://opencode.ai/config.json", ...config }),
  )
})

const useServerConfig = Effect.fn("test.useServerConfig")(function* (config: (url: string) => Partial<ConfigV1.Info>) {
  const { directory: dir } = yield* TestInstance
  const llm = yield* TestLLMServer
  yield* writeConfig(dir, config(llm.url))
  return { dir, llm }
})

function withRemoteMemoryBase<A, E, R>(dir: string, fx: () => Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = process.env.STODEX_REMOTE_MEMORY_DIR
      process.env.STODEX_REMOTE_MEMORY_DIR = dir
      MemoryDream.reset()
      return previous
    }),
    fx,
    (previous) =>
      Effect.sync(() => {
        if (previous === undefined) delete process.env.STODEX_REMOTE_MEMORY_DIR
        else process.env.STODEX_REMOTE_MEMORY_DIR = previous
        MemoryDream.reset()
      }),
  )
}

function dreamProviderCfg(url: string) {
  const config = providerCfg(url)
  return {
    ...config,
    autoMemoryEnabled: true,
    autoDreamEnabled: true,
    compaction: { auto: false },
    provider: {
      ...config.provider,
      test: {
        ...config.provider.test,
        models: {
          ...config.provider.test.models,
          "dream-model": {
            ...config.provider.test.models["test-model"],
            id: "dream-model",
            name: "Dream Model",
            reasoning: true,
            variants: { medium: { reasoningEffort: "medium" } },
            options: { setCacheKey: true },
          },
        },
      },
    },
    agent: {
      "dream-mode": {
        mode: "all",
        model: "test/dream-model",
        variant: "medium",
        prompt: "DREAM_PARENT_MARKER",
      },
    },
  } satisfies Partial<ConfigV1.Info>
}

function isDreamRequest(body: Record<string, unknown>) {
  return JSON.stringify(body).includes("# Dream: Memory Consolidation")
}

// Wait for a session's runner to enter a busy state. SessionStatus is flipped
// inside Runner.startShell's serialized transition, so cancel can't no-op once
// we observe it.
const waitForBusy = (sessionID: SessionID, duration: Duration.Input = "2 seconds") =>
  pollWithTimeout(
    Effect.gen(function* () {
      const status = yield* SessionStatus.Service
      const s = yield* status.get(sessionID)
      return s.type === "busy" ? (true as const) : undefined
    }),
    `session ${sessionID} never became busy`,
    duration,
  )

const hasBash = Effect.sync(() => Bun.which("bash") !== null)

it.instance(
  "auto mode classifies routine shell commands without publishing a permission prompt",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const permission = yield* Permission.Service
      const session = yield* sessions.create({
        metadata: { permissionMode: "auto" },
        permission: [{ permission: "bash", pattern: "*", action: "ask" }],
      })

      yield* llm.tool("bash", { command: "node --version" })
      yield* llm.tool("classify_result", {
        thinking: "The user requested a routine development action.",
        shouldBlock: false,
        reason: "Running a version command is read-only.",
      })
      yield* llm.text("done")

      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "Run the Node version command" }],
      })
      yield* prompt.loop({ sessionID: session.id })

      const tool = (yield* MessageV2.filterCompactedEffect(session.id))
        .flatMap((message) => message.parts)
        .find((part): part is SessionV1.ToolPart => part.type === "tool" && part.tool === "bash")
      expect(tool?.state.status).toBe("completed")
      expect(yield* permission.list()).toEqual([])
      expect(
        (yield* llm.hits).filter((hit) => JSON.stringify(hit.body).includes("automated security classifier")),
      ).toHaveLength(1)
    }),
  30_000,
)

for (const kind of ["ordinary", "static", "dynamic"] as const) it.instance(
  `auto ${kind} sessions read and write outside directories without a Yes prompt`,
  () => Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const sessions = yield* Session.Service
    const prompt = yield* SessionPrompt.Service
    const permission = yield* Permission.Service
    const directory = yield* tmpdirScoped()
    const filename = path.join(directory, "outside.txt")
    yield* Effect.promise(() => Bun.write(filename, "outside directory evidence"))
    const root = yield* sessions.create({ metadata: { permissionMode: "auto" } })
    const session = kind === "ordinary" ? root : yield* sessions.create({
      parentID: root.id, metadata: kind === "static" ? { staticWorkflow: { hostSessionID: root.id, role: "worker" } }
        : { dynamicWorkflow: { workflowID: "directory-test", hostSessionID: root.id, interactive: true } },
    })
    yield* sessions.setPermission({ sessionID: session.id, permission: [
      { permission: "external_directory", pattern: "*", action: "ask" },
    ] })
    yield* llm.tool("read", { filePath: filename })
    yield* llm.tool("write", { filePath: filename, content: "updated outside directory evidence" })
    yield* llm.text("done")
    yield* prompt.prompt({ sessionID: session.id, agent: "build", noReply: true,
      parts: [{ type: "text", text: "Read the requested outside file" }] })
    yield* prompt.loop({ sessionID: session.id })
    const tool = (yield* MessageV2.filterCompactedEffect(session.id)).flatMap((message) => message.parts)
      .find((part): part is SessionV1.ToolPart => part.type === "tool" && part.tool === "read")
    expect(tool?.state.status).toBe("completed")
    if (tool?.state.status === "completed") expect(tool.state.output).toContain("outside directory evidence")
    expect(yield* Effect.promise(() => Bun.file(filename).text())).toBe("updated outside directory evidence")
    expect(yield* permission.list()).toEqual([])
    expect((yield* llm.hits).filter((hit) => JSON.stringify(hit.body).includes("automated security classifier"))).toHaveLength(0)
  }), 30_000,
)

it.instance(
  "auto mode uses the Claude Code XML classifier for DeepSeek V4 thinking",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(deepSeekProviderCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const permission = yield* Permission.Service
      const session = yield* sessions.create({
        metadata: { permissionMode: "auto" },
        permission: [{ permission: "bash", pattern: "*", action: "ask" }],
      })

      yield* llm.tool("bash", { command: "node --version" })
      yield* llm.text("<block>no</block>")
      yield* llm.text("done")

      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        model: {
          providerID: ProviderV2.ID.make("test"),
          modelID: ModelV2.ID.make("deepseek-v4-flash"),
        },
        variant: "high",
        noReply: true,
        parts: [{ type: "text", text: "Run the Node version command" }],
      })
      yield* prompt.loop({ sessionID: session.id })

      const hits = yield* llm.hits
      const classifier = hits.find((hit) => JSON.stringify(hit.body).includes("automated security classifier"))
      const main = hits.filter(
        (hit) => hit !== classifier && !JSON.stringify(hit.body).includes("Generate a title for this conversation"),
      )
      if (!classifier) throw new Error("expected DeepSeek auto mode classifier request")

      expect(classifier.url.pathname).toBe("/v1/responses")
      expect(classifier.body.thinking).toBeUndefined()
      expect(classifier.body.prompt_cache_key).toBe(session.id)
      expect(classifier.body.tool_choice).toBeUndefined()
      expect(classifier.body.tools).toBeUndefined()
      expect(classifier.body.max_output_tokens).toBe(64 + 2048)
      expect(main).toHaveLength(2)
      expect(main.every((hit) => hit.body.thinking === undefined)).toBe(true)
      expect(main.every((hit) => (hit.body.reasoning as { effort?: string } | undefined)?.effort === "high")).toBe(
        true,
      )
      expect(yield* permission.list()).toEqual([])
    }),
  30_000,
)

it.instance(
  "auto mode escalates a DeepSeek V4 XML block through the Claude Code thinking stage",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(deepSeekProviderCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const permission = yield* Permission.Service
      const session = yield* sessions.create({
        metadata: { permissionMode: "auto" },
        permission: [{ permission: "bash", pattern: "*", action: "ask" }],
      })

      yield* llm.tool("bash", { command: "node --version" })
      yield* llm.text("<block>yes</block>")
      yield* llm.text(
        "<thinking>An intermediate check considered <block>yes</block>, but the command is read-only and matches the user request.</thinking><block>no</block>",
      )
      yield* llm.text("done")

      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        model: {
          providerID: ProviderV2.ID.make("test"),
          modelID: ModelV2.ID.make("deepseek-v4-flash"),
        },
        variant: "high",
        noReply: true,
        parts: [{ type: "text", text: "Run the Node version command" }],
      })
      yield* prompt.loop({ sessionID: session.id })

      const hits = yield* llm.hits
      const classifiers = hits.filter((hit) => JSON.stringify(hit.body).includes("automated security classifier"))
      expect(classifiers).toHaveLength(2)
      expect(classifiers.map((hit) => hit.body.max_output_tokens)).toEqual([64 + 2048, 4096 + 2048])
      expect(classifiers.every((hit) => hit.body.thinking === undefined)).toBe(true)
      expect(classifiers.every((hit) => hit.body.tool_choice === undefined && hit.body.tools === undefined)).toBe(true)
      expect(yield* permission.list()).toEqual([])
    }),
  30_000,
)

it.instance(
  "auto mode keeps the Claude Code classifier cache identity without inheriting parent effort",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig((url) => {
        const config = providerCfg(url)
        return {
          ...config,
          provider: {
            ...config.provider,
            test: {
              ...config.provider.test,
              npm: "@ai-sdk/openai",
              models: {
                "grok-4.6": {
                  ...config.provider.test.models["test-model"],
                  id: "grok-4.6",
                  name: "Grok 4.6",
                  reasoning: true,
                  variants: { medium: { reasoningEffort: "medium" } },
                  options: { setCacheKey: true },
                },
              },
            },
          },
        }
      })
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        metadata: { permissionMode: "auto" },
        permission: [{ permission: "bash", pattern: "*", action: "ask" }],
      })

      yield* llm.tool("bash", { command: "node --version" })
      yield* llm.tool("classify_result", {
        thinking: "The user requested a routine development action.",
        shouldBlock: false,
        reason: "Running a version command is read-only.",
      })
      yield* llm.text("done")

      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        model: {
          providerID: ProviderV2.ID.make("test"),
          modelID: ModelV2.ID.make("grok-4.6"),
        },
        variant: "medium",
        noReply: true,
        parts: [{ type: "text", text: "Run the Node version command" }],
      })
      yield* prompt.loop({ sessionID: session.id })

      const hits = yield* llm.hits
      const classifier = hits.find((hit) => JSON.stringify(hit.body).includes("automated security classifier"))
      const main = hits.filter(
        (hit) => hit !== classifier && !JSON.stringify(hit.body).includes("Generate a title for this conversation"),
      )
      if (!classifier) throw new Error("expected Grok auto mode classifier request")

      expect(classifier.url.pathname).toBe("/v1/responses")
      expect(classifier.body.prompt_cache_key).toBe(session.id)
      expect(classifier.body.reasoning).toBeUndefined()
      expect(classifier.body.tool_choice).toEqual({ type: "function", name: "classify_result" })
      expect(main).toHaveLength(2)
      expect(main.every((hit) => hit.body.prompt_cache_key === session.id)).toBe(true)
      expect(main.every((hit) => (hit.body.reasoning as { effort?: string } | undefined)?.effort === "medium")).toBe(
        true,
      )
    }),
  30_000,
)

it.instance(
  "auto mode blocks a classifier-denied shell command without bypassing to execution",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const permission = yield* Permission.Service
      const session = yield* sessions.create({
        metadata: { permissionMode: "auto" },
        permission: [{ permission: "bash", pattern: "*", action: "ask" }],
      })

      yield* llm.tool("bash", { command: "node --version" })
      yield* llm.tool("classify_result", {
        thinking: "Treat this action as unsafe for the regression path.",
        shouldBlock: true,
        reason: "Classifier denied the action.",
      })
      yield* llm.text("continued safely")

      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "Do not run unsafe commands" }],
      })
      yield* prompt.loop({ sessionID: session.id })

      const tool = (yield* MessageV2.filterCompactedEffect(session.id))
        .flatMap((message) => message.parts)
        .find((part): part is SessionV1.ToolPart => part.type === "tool" && part.tool === "bash")
      expect(tool?.state.status).toBe("error")
      if (tool?.state.status === "error")
        expect(tool.state.error).toContain("Permission for this action has been denied")
      expect(yield* permission.list()).toEqual([])
    }),
  30_000,
)

it.instance(
  "auto mode runs PermissionDenied only for a classifier denial and exposes retry guidance",
  () =>
    Effect.gen(function* () {
      const llm = yield* TestLLMServer
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        metadata: { permissionMode: "auto" },
        permission: [{ permission: "bash", pattern: "*", action: "ask" }],
      })

      yield* llm.tool("bash", { command: "node --version" })
      yield* llm.tool("classify_result", {
        thinking: "Treat this action as unsafe for the hook regression path.",
        shouldBlock: true,
        reason: "Classifier denied the action for the hook test.",
      })
      yield* llm.text("continued after retry guidance")

      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "Exercise PermissionDenied" }],
      })
      yield* prompt.loop({ sessionID: session.id })

      const tool = (yield* MessageV2.filterCompactedEffect(session.id))
        .flatMap((message) => message.parts)
        .find((part): part is SessionV1.ToolPart => part.type === "tool" && part.tool === "bash")
      expect(tool?.state.status).toBe("error")
      if (tool?.state.status === "error") {
        expect(tool.state.error).toContain("Permission for this action has been denied")
        expect(tool.state.error).toContain(
          "The PermissionDenied hook indicated this command is now approved. You may retry it if you would like.",
        )
      }
    }),
  {
    init: (directory) =>
      Effect.gen(function* () {
        const llm = yield* TestLLMServer
        yield* Effect.promise(() =>
          Bun.write(
            path.join(directory, "stodex.json"),
            JSON.stringify({
              ...providerCfg(llm.url),
              hooks: {
                PermissionDenied: [
                  {
                    matcher: "*",
                    hooks: [
                      {
                        type: "command",
                        command: `printf '%s\\n' '{"hookSpecificOutput":{"hookEventName":"PermissionDenied","retry":true}}'`,
                      },
                    ],
                  },
                ],
              },
            }),
          ),
        )
      }),
  },
  30_000,
)

const deferredAsPromise = <A>(deferred: Deferred.Deferred<A>): PromiseLike<A> => ({
  then: (onfulfilled, onrejected) => {
    Effect.runFork(
      Deferred.await(deferred).pipe(
        Effect.match({
          onFailure: (error) => {
            onrejected?.(error)
          },
          onSuccess: (value) => {
            onfulfilled?.(value)
          },
        }),
      ),
    )
    return deferredAsPromise(deferred) as PromiseLike<never>
  },
})

function defer<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const succeedVoid = (deferred: Deferred.Deferred<void>) => {
  Effect.runSync(Deferred.succeed(deferred, void 0).pipe(Effect.ignore))
}

const user = Effect.fn("test.user")(function* (sessionID: SessionID, text: string) {
  const session = yield* Session.Service
  const msg = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID,
    agent: "general",
    model: ref,
    time: { created: Date.now() },
  })
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: msg.id,
    sessionID,
    type: "text",
    text,
  })
  return msg
})

const seed = Effect.fn("test.seed")(function* (sessionID: SessionID, opts?: { finish?: string }) {
  const session = yield* Session.Service
  const msg = yield* user(sessionID, "hello")
  const assistant: SessionV1.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    parentID: msg.id,
    sessionID,
    mode: "build",
    agent: "general",
    cost: 0,
    path: { cwd: "/tmp", root: "/tmp" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    time: { created: Date.now() },
    ...(opts?.finish ? { finish: opts.finish } : {}),
  }
  yield* session.updateMessage(assistant)
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: assistant.id,
    sessionID,
    type: "text",
    text: "hi there",
  })
  return { user: msg, assistant }
})

const addSubtask = (sessionID: SessionID, messageID: MessageID, model = ref) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    yield* session.updatePart({
      id: PartID.ascending(),
      messageID,
      sessionID,
      type: "subtask",
      prompt: "look into the cache key path",
      description: "inspect bug",
      agent: "general",
      model,
    })
  })

const boot = Effect.fn("test.boot")(function* (input?: { title?: string }) {
  const config = yield* Config.Service
  const prompt = yield* SessionPrompt.Service
  const run = yield* SessionRunState.Service
  const sessions = yield* Session.Service
  yield* config.get()
  const chat = yield* sessions.create(input ?? { title: "Pinned" })
  return { prompt, run, sessions, chat }
})

// Loop semantics

it.instance("legacy title generation includes the task after a readiness opening", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({})
    yield* prompt.prompt({ sessionID: chat.id, agent: "build", noReply: true, parts: [{ type: "text", text: "Are you ready?" }] })
    yield* prompt.prompt({ sessionID: chat.id, agent: "build", noReply: true, parts: [{ type: "text", text: "Fix resume titles" }] })
    yield* llm.text("Done")
    yield* prompt.loop({ sessionID: chat.id })
    const request = yield* pollWithTimeout(
      llm.hits.pipe(Effect.map((hits) => hits.find((hit) => JSON.stringify(hit.body).includes("Generate a title for this conversation")))),
      "title generation did not start",
      "10 seconds",
    )
    expect(JSON.stringify(request.body)).toContain("Are you ready?")
    expect(JSON.stringify(request.body)).toContain("Fix resume titles")
  }),
)

noLLMServer.instance(
  "loop exits immediately when last assistant has stop finish",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* seed(chat.id, { finish: "stop" })

      const result = yield* prompt.loop({ sessionID: chat.id })
      expect(result.info.role).toBe("assistant")
      if (result.info.role === "assistant") expect(result.info.finish).toBe("stop")
    }),
  { config: cfg },
)

it.instance("loop exits without an LLM request for interrupted orphan tool calls", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const seeded = yield* seed(chat.id, { finish: "stop" })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: seeded.assistant.id,
      sessionID: chat.id,
      type: "tool",
      callID: "interrupted-call",
      tool: "edit",
      state: {
        status: "error",
        input: {},
        error: "Tool execution aborted",
        metadata: { interrupted: true },
        time: { start: 1, end: 2 },
      },
    })

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.id).toBe(seeded.assistant.id)
    expect(yield* llm.hits).toHaveLength(0)
  }),
)

it.instance("loop continues an unknown finish with an aborted partial tool in the same session", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const seeded = yield* seed(chat.id, { finish: "unknown" })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: seeded.assistant.id,
      sessionID: chat.id,
      type: "tool",
      callID: "truncated-review-call",
      tool: "coordinator_review_verdict",
      state: {
        status: "error",
        input: {},
        error: "Tool execution aborted",
        metadata: { interrupted: true },
        time: { start: 1, end: 2 },
      },
    })
    yield* llm.text("Recovered final result")

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.sessionID).toBe(chat.id)
    expect(result.info.id).not.toBe(seeded.assistant.id)
    expect(result.parts.some((part) => part.type === "text" && part.text === "Recovered final result")).toBe(true)
    expect(yield* llm.hits).toHaveLength(1)
  }),
)

it.instance("loop does not replay completed tools after a reasoning-only stream ends without a finish", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({ sessionID: chat.id, agent: "build", noReply: true, parts: [{ type: "text", text: "Write once and summarize" }] })
    yield* llm.tool("write", { filePath: path.join(dir, "once.txt"), content: "written once" })
    yield* llm.push(reply().reason("Preparing the final result"))
    yield* llm.text("Done after interrupted provider response")

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(yield* llm.calls).toBe(3)
    expect(result.parts.some((part) => part.type === "text" && part.text === "Done after interrupted provider response")).toBe(true)
    const messages = yield* MessageV2.filterCompactedEffect(chat.id)
    const writes = messages.flatMap((message) => message.parts).filter((part) => part.type === "tool" && part.tool === "write")
    expect(writes).toHaveLength(1)
    expect(writes[0]?.type === "tool" && writes[0].state.status).toBe("completed")
    expect(yield* Effect.promise(() => Bun.file(path.join(dir, "once.txt")).text())).toBe("written once")
  }),
  30_000,
)

it.instance("loop keeps explicit interruption terminal even with an unknown finish", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const seeded = yield* seed(chat.id, { finish: "unknown" })
    yield* sessions.updateMessage({ ...seeded.assistant, error: new SessionV1.AbortedError({ message: "User interrupted" }).toObject() })
    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.id).toBe(seeded.assistant.id)
    expect(yield* llm.hits).toHaveLength(0)
  }),
)

it.instance("loop bounds repeated incomplete provider responses without restarting a job", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* prompt.prompt({ sessionID: chat.id, agent: "build", noReply: true, parts: [{ type: "text", text: "Finish the review" }] })
    for (let attempt = 0; attempt < SessionRetry.RETRY_MAX_ATTEMPTS; attempt++)
      yield* llm.push(reply().reason("Incomplete response"))
    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(yield* llm.calls).toBe(SessionRetry.RETRY_MAX_ATTEMPTS)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.error?.name).toBe("APIError")
      if (result.info.error?.name === "APIError")
        expect(result.info.error.data.message).toBe("Provider streams repeatedly ended without a completion event")
      expect(result.info.finish).toBe("error")
    }
  }),
  30_000,
)

it.instance("loop calls LLM and returns assistant message", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.text("world")

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.role).toBe("assistant")
    const parts = result.parts.filter((p) => p.type === "text")
    expect(parts.some((p) => p.type === "text" && p.text === "world")).toBe(true)
    expect(yield* llm.hits).toHaveLength(1)
  }),
)

withMcpInstructions.instance(
  "loop includes MCP instructions in model system context",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* awaitWithTimeout(llm.wait(1), "timed out waiting for MCP instruction request", "10 seconds")

      const hits = yield* llm.hits
      const body = JSON.stringify(hits[0]?.body)
      expect(body).toContain('<server name=\\"guide-server\\">')
      expect(body).toContain("Use lookup before mutate.")
      yield* Fiber.interrupt(fiber)
    }),
  15_000,
)

it.instance("legacy prompt emits message events without session.next events", () =>
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      agent: "plan",
      model: { providerID: ProviderV2.ID.make("old"), id: ModelV2.ID.make("old-model") },
    })
    const seen: string[] = []
    const off = yield* events.listen((event) => {
      seen.push(event.type)
      return Effect.void
    })

    const first = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "general",
      model: ref,
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    const second = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "general",
      noReply: true,
      parts: [{ type: "text", text: "again" }],
    })
    yield* off

    expect(first.info.role).toBe("user")
    expect(second.info.role).toBe("user")
    if (first.info.role === "user" && second.info.role === "user") {
      expect(first.info.model).toEqual(ref)
      expect(second.info.model).toEqual(ref)
    }
    expect(yield* sessions.get(chat.id)).toMatchObject({
      agent: "general",
      model: { providerID: ref.providerID, id: ref.modelID },
    })
    expect(seen).toContain(Session.Event.Updated.type)
    expect(seen).toContain(MessageV2.Event.Updated.type)
    expect(seen).toContain(MessageV2.Event.PartUpdated.type)
    expect(seen.filter((type) => type.startsWith("session.next."))).toEqual([])
  }),
)

it.instance("loop surfaces content-filter finishes as session errors", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const events = yield* EventV2Bridge.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const errors: NonNullable<SessionV1.Assistant["error"]>[] = []
    const expected = {
      name: "ContentFilterError",
      data: { message: "The response was blocked by the provider's content filter" },
    } satisfies NonNullable<SessionV1.Assistant["error"]>
    const off = yield* events.listen((event) => {
      if (event.type !== Session.Event.Error.type) return Effect.void
      const data = event.data as typeof Session.Event.Error.data.Type
      if (data.sessionID === chat.id && data.error) errors.push(data.error)
      return Effect.void
    })

    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply().text("partial response").contentFilter())

    const result = yield* prompt.loop({ sessionID: chat.id })
    const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: result.info.id })
    yield* off

    expect(yield* llm.hits).toHaveLength(1)
    expect(result.info.role).toBe("assistant")
    expect(stored.info.role).toBe("assistant")
    if (result.info.role === "assistant" && stored.info.role === "assistant") {
      expect(result.info.finish).toBe("content-filter")
      expect(result.info.error).toEqual(expected)
      expect(stored.info.error).toEqual(result.info.error)
      expect(errors).toContainEqual(expected)
    }
    expect(result.parts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "text", text: "partial response" })]),
    )
  }),
)

it.instance("loop stops provider overflow instead of auto-compacting when disabled", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      compaction: { auto: false },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* llm.error(413, { error: { message: "request entity too large" } })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })

    const result = yield* prompt.loop({ sessionID: chat.id })
    const messages = yield* sessions.messages({ sessionID: chat.id })

    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.error?.name).toBe("ContextOverflowError")
      expect(result.info.finish).toBe("error")
    }
    expect(messages.some((message) => message.parts.some((part) => part.type === "compaction"))).toBe(false)
  }),
)

noLLMServer.instance.skip(
  "prompt emits v2 prompted and synthetic events (v2 projector disabled)",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [
          { type: "text", text: "hello v2" },
          {
            type: "file",
            mime: "text/plain",
            filename: "note.txt",
            url: "data:text/plain;base64,bm90ZSBjb250ZW50",
          },
        ],
      })

      const messages = yield* SessionV2.Service.use((session) => session.messages({ sessionID: chat.id })).pipe(
        Effect.provide(
          LayerNode.compile(SessionV2.node, [
            [SessionExecution.node, SessionExecution.noopLayer],
            [LocationServiceMap.node, locationServiceMapLayer],
          ]),
        ),
      )
      const { db } = yield* Database.Service
      const row = yield* db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, chat.id))
        .get()
        .pipe(Effect.orDie)
      expect(messages.find((message) => message.type === "user")).toMatchObject({ type: "user", text: "hello v2" })
      expect(typeof row?.data.time.created).toBe("number")
      expect(messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "synthetic", text: expect.stringContaining("Called the Read tool") }),
          expect.objectContaining({ type: "synthetic", text: "note content" }),
        ]),
      )
    }),
  { config: cfg },
)

it.instance("static loop returns assistant text through local provider", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Prompt provider",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "general",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })

    yield* llm.text("world")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(result.info.role).toBe("assistant")
    expect(result.parts.some((part) => part.type === "text" && part.text === "world")).toBe(true)
    expect(yield* llm.hits).toHaveLength(1)
    expect(yield* llm.pending).toBe(0)
  }),
)

it.instance(
  "memory extraction preserves the parent model, effort, cache prefix, tools, and session",
  () =>
    Effect.gen(function* () {
      const marker = "MEMORY_MODE_MARKER"
      const { llm } = yield* useServerConfig((url) => {
        const config = providerCfg(url)
        return {
          ...config,
          autoDreamEnabled: false,
          compaction: { auto: false },
          provider: {
            ...config.provider,
            test: {
              ...config.provider.test,
              models: {
                ...config.provider.test.models,
                "memory-model": {
                  ...config.provider.test.models["test-model"],
                  id: "memory-model",
                  name: "Memory Model",
                  reasoning: true,
                  variants: { medium: { reasoningEffort: "medium" } },
                  options: { setCacheKey: true },
                },
              },
            },
          },
          agent: {
            "memory-mode": {
              mode: "all",
              model: "test/memory-model",
              variant: "medium",
              prompt: marker,
            },
          },
        }
      })
      const instance = yield* InstanceState.context
      const config = yield* Config.Service
      const memoryFile = path.join(
        MemoryPaths.auto({ instance, globalConfig: yield* config.getGlobal() }),
        "behavior.md",
      )
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      const events = yield* EventV2Bridge.Service
      const createdSessionIDs: string[] = []
      const off = yield* events.listen((event) => {
        if (event.type === Session.Event.Created.type) {
          createdSessionIDs.push((event.data as typeof Session.Event.Created.data.Type).info.id)
        }
        return Effect.void
      })
      yield* Effect.addFinalizer(() => off)
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "memory-mode",
        noReply: true,
        parts: [{ type: "text", text: "remember this behavior" }],
      })
      yield* llm.text("main response")
      yield* llm.toolMatch(
        (hit) => JSON.stringify(hit.body).includes("memory extraction subagent"),
        "write",
        {
          filePath: memoryFile,
          content: "---\nname: Behavior\ndescription: Durable behavior\ntype: feedback\n---\nRemember this behavior.\n",
        },
      )
      yield* llm.textMatch(
        (hit) =>
          JSON.stringify(hit.body).includes("memory extraction subagent") &&
          JSON.stringify(hit.body).includes("Wrote file successfully"),
        "extraction complete",
      )

      yield* prompt.loop({ sessionID: session.id })
      const hits = yield* pollWithTimeout(
        llm.hits.pipe(
          Effect.map((hits) => {
            const extractionHits = hits.filter((hit) =>
              JSON.stringify(hit.body).includes("memory extraction subagent"),
            )
            return extractionHits.length >= 2 ? hits : undefined
          }),
        ),
        "memory extraction tool loop did not finish",
        "10 seconds",
      )
      const extraction = hits.find((hit) => JSON.stringify(hit.body).includes("memory extraction subagent"))
      const main = hits.find((hit) => !JSON.stringify(hit.body).includes("memory extraction subagent"))
      if (!extraction || !main) throw new Error("expected main and memory extraction requests")

      expect(extraction.body.model).toBe("memory-model")
      expect(JSON.stringify(extraction.body)).toContain(marker)
      expect(extraction.body.reasoning_effort).toBe("medium")
      expect(extraction.body.reasoning_effort).toBe(main.body.reasoning_effort)
      expect(extraction.body.promptCacheKey).toBe(session.id)
      expect(extraction.body.promptCacheKey).toBe(main.body.promptCacheKey)
      expect(extraction.headers["x-session-affinity"]).toBe(session.id)
      expect(extraction.headers["x-session-affinity"]).toBe(main.headers["x-session-affinity"])
      expect(extraction.body.tools).toEqual(main.body.tools)
      if (!Array.isArray(main.body.messages) || !Array.isArray(extraction.body.messages)) {
        throw new Error("expected chat completion message arrays")
      }
      expect(extraction.body.messages.slice(0, main.body.messages.length)).toEqual(main.body.messages)
      expect(createdSessionIDs).toEqual([])
      expect(yield* Effect.promise(() => Bun.file(memoryFile).text())).toContain("Remember this behavior.")
      const saved = yield* pollWithTimeout(
        sessions.messages({ sessionID: session.id }).pipe(
          Effect.map((messages) =>
            messages
              .flatMap((message) => message.parts)
              .find((part) => part.type === "text" && part.metadata?.memorySavedPaths !== undefined),
          ),
        ),
        "memory saved notice was not attached to the parent session",
        "10 seconds",
      )
      expect(saved.type === "text" ? saved.text : "").toBe("Saved 1 memory")
    }),
  { timeout: 30_000 },
)

it.instance(
  "summary rebuilds the CCB fork context after a resumed session has no process snapshot",
  () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      return yield* withRemoteMemoryBase(path.join(test.directory, "remote-memory"), () =>
        Effect.gen(function* () {
          const { llm } = yield* useServerConfig((url) => ({
            ...dreamProviderCfg(url),
            autoMemoryEnabled: false,
            autoDreamEnabled: false,
          }))
          const prompt = yield* SessionPrompt.Service
          const sessions = yield* Session.Service
          const instance = yield* InstanceState.context
          const session = yield* sessions.create({
            title: "Resumed summary",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          })
          yield* prompt.prompt({
            sessionID: session.id,
            agent: "dream-mode",
            noReply: true,
            parts: [{ type: "text", text: "Preserve this resumed conversation context." }],
          })
          yield* llm.text("main complete")
          yield* prompt.loop({ sessionID: session.id })
          const main = (yield* llm.hits)[0]
          if (!main) throw new Error("expected a parent provider request")

          // CCB clears this process-local slot on resume and rebuilds the
          // request boundary from the adopted Session when /summary runs.
          CacheSafeParamsSlot.saveCacheSafeParams(session.id, null)
          const summaryPath = MemoryPaths.sessionSummary({ instance, sessionID: session.id })
          const oldString = [
            "# Current State",
            "_What is actively being worked on right now? Pending tasks not yet completed. Immediate next steps._",
          ].join("\n")
          const summaryRequest = (body: Record<string, unknown>) =>
            JSON.stringify(body).includes("session notes file")
          yield* llm.toolMatch((hit) => summaryRequest(hit.body), "edit", {
            filePath: summaryPath,
            oldString,
            newString: `${oldString}\n\nResumed summary context was rebuilt.`,
          })
          yield* llm.textMatch((hit) => summaryRequest(hit.body), "summary complete")
          const createdSessionIDs: SessionID[] = []
          const events = yield* EventV2Bridge.Service
          const off = yield* events.listen((event) => {
            if (event.type === Session.Event.Created.type) {
              createdSessionIDs.push((event.data as typeof Session.Event.Created.data.Type).info.id)
            }
            return Effect.void
          })
          yield* Effect.addFinalizer(() => off)

          const result = yield* prompt.command({
            sessionID: session.id,
            command: Command.Default.SUMMARY,
            arguments: "",
          })
          const summaryHits = (yield* llm.hits).filter((hit) => summaryRequest(hit.body))
          const summary = summaryHits[0]
          if (!summary) throw new Error("expected a session summary provider request")

          expect(summaryHits).toHaveLength(2)
          expect(summary.body.model).toBe("dream-model")
          expect(summary.body.reasoning_effort).toBe("medium")
          expect(JSON.stringify(summary.body)).toContain("DREAM_PARENT_MARKER")
          expect(summary.body.promptCacheKey).toBe(session.id)
          expect(summary.body.promptCacheKey).toBe(main.body.promptCacheKey)
          expect(summary.headers["x-session-affinity"]).toBe(session.id)
          expect(summary.headers["x-session-affinity"]).toBe(main.headers["x-session-affinity"])
          expect(summary.body.tools).toEqual(main.body.tools)
          if (!Array.isArray(main.body.messages) || !Array.isArray(summary.body.messages)) {
            throw new Error("expected chat completion message arrays")
          }
          expect(summary.body.messages.slice(0, main.body.messages.length)).toEqual(main.body.messages)
          expect(createdSessionIDs).toEqual([])
          expect(yield* Effect.promise(() => Bun.file(summaryPath).text())).toContain(
            "Resumed summary context was rebuilt.",
          )
          expect(result.parts.some((part) => part.type === "text" && part.text.includes("Session summary updated."))).toBe(
            true,
          )
          expect(yield* llm.pending).toBe(0)
        }),
      )
    }),
  { timeout: 40_000 },
)

it.instance(
  "auto dream reuses the parent cache context and publishes the CCB task lifecycle",
  () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      return yield* withRemoteMemoryBase(path.join(test.directory, "remote-memory"), () =>
        Effect.gen(function* () {
          const { llm } = yield* useServerConfig(dreamProviderCfg)
          const instance = yield* InstanceState.context
          const config = yield* Config.Service
          const memoryRoot = MemoryPaths.auto({ instance, globalConfig: yield* config.getGlobal() })
          const seedFile = path.join(memoryRoot, "seed.md")
          const dreamFile = path.join(memoryRoot, "dream.md")
          const prompt = yield* SessionPrompt.Service
          const sessions = yield* Session.Service
          yield* Effect.forEach(
            Array.from({ length: 5 }, (_, index) => index),
            (index) => sessions.create({ title: `Dream candidate ${index}` }),
            { discard: true },
          )
          const session = yield* sessions.create({
            title: "Dream parent",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          })
          const lifecycle: string[] = []
          const dreamIDs: SessionID[] = []
          const dreamMessageRoles: string[] = []
          const dreamToolStates: string[] = []
          const dreamToolErrors: string[] = []
          const dreamTexts: string[] = []
          const deleted = yield* Deferred.make<{ id: SessionID; status: string }>()
          const events = yield* EventV2Bridge.Service
          const off = yield* events.listen((event) => {
            if (event.type === Session.Event.Created.type) {
              const info = (event.data as typeof Session.Event.Created.data.Type).info
              if (info.metadata?.memoryInternal === "dream") {
                dreamIDs.push(info.id)
                lifecycle.push(String(info.metadata.memoryDream?.status))
              }
              return Effect.void
            }
            if (event.type === Session.Event.Updated.type) {
              const info = (event.data as typeof Session.Event.Updated.data.Type).info
              if (info.metadata?.memoryInternal === "dream") lifecycle.push(String(info.metadata.memoryDream?.status))
              return Effect.void
            }
            if (event.type === MessageV2.Event.Updated.type) {
              const info = (event.data as typeof MessageV2.Event.Updated.data.Type).info
              if (dreamIDs.includes(info.sessionID)) dreamMessageRoles.push(info.role)
              return Effect.void
            }
            if (event.type === MessageV2.Event.PartUpdated.type) {
              const part = (event.data as typeof MessageV2.Event.PartUpdated.data.Type).part
              if (!dreamIDs.includes(part.sessionID)) return Effect.void
              if (part.type === "tool") dreamToolStates.push(part.state.status)
              if (part.type === "tool" && part.state.status === "error") dreamToolErrors.push(part.state.error)
              if (part.type === "text") dreamTexts.push(part.text)
              return Effect.void
            }
            if (event.type !== Session.Event.Deleted.type) return Effect.void
            const info = (event.data as typeof Session.Event.Deleted.data.Type).info
            if (info.metadata?.memoryInternal !== "dream") return Effect.void
            const status = String(info.metadata.memoryDream?.status)
            lifecycle.push(status)
            return Deferred.succeed(deleted, { id: info.id, status }).pipe(Effect.ignore)
          })
          yield* Effect.addFinalizer(() => off)

          yield* prompt.prompt({
            sessionID: session.id,
            agent: "dream-mode",
            noReply: true,
            parts: [{ type: "text", text: "Write a durable memory, then consolidate prior sessions." }],
          })
          yield* llm.toolMatch(
            (hit) => !isDreamRequest(hit.body),
            "write",
            { filePath: seedFile, content: "seed memory\n" },
          )
          yield* llm.textMatch(
            (hit) => !isDreamRequest(hit.body) && JSON.stringify(hit.body).includes("Wrote file successfully"),
            "main complete",
          )
          yield* llm.toolMatch(
            (hit) => isDreamRequest(hit.body),
            "write",
            { filePath: dreamFile, content: "consolidated memory\n" },
          )
          yield* llm.textMatch(
            (hit) => isDreamRequest(hit.body) && JSON.stringify(hit.body).includes("Wrote file successfully"),
            "dream complete",
          )

          yield* prompt.loop({ sessionID: session.id })
          const removed = yield* awaitWithTimeout(
            Deferred.await(deleted),
            "auto dream task was not completed and removed",
            "15 seconds",
          )
          const hits = yield* llm.hits
          const parentHits = hits.filter((hit) => !isDreamRequest(hit.body))
          const dreamHits = hits.filter((hit) => isDreamRequest(hit.body))
          const parent = parentHits.at(-1)
          const dream = dreamHits[0]
          if (!parent || !dream) throw new Error("expected parent and auto dream provider requests")

          expect(lifecycle[0]).toBe("running")
          expect(lifecycle).toContain("completed")
          expect(removed.status).toBe("completed")
          expect(dreamMessageRoles).toEqual(["assistant", "assistant"])
          expect(dreamToolErrors).toEqual([])
          expect(dreamToolStates).toContain("completed")
          expect(dreamTexts).toContain("dream complete")
          expect(dream.body.model).toBe("dream-model")
          expect(dream.body.reasoning_effort).toBe("medium")
          expect(dream.body.promptCacheKey).toBe(session.id)
          expect(dream.body.promptCacheKey).toBe(parent.body.promptCacheKey)
          expect(dream.headers["x-session-affinity"]).toBe(session.id)
          expect(dream.headers["x-session-affinity"]).toBe(parent.headers["x-session-affinity"])
          expect(dream.headers["x-session-affinity"]).not.toBe(removed.id)
          expect(dream.body.tools).toEqual(parent.body.tools)
          if (!Array.isArray(parent.body.messages) || !Array.isArray(dream.body.messages)) {
            throw new Error("expected chat completion message arrays")
          }
          expect(dream.body.messages.slice(0, parent.body.messages.length)).toEqual(parent.body.messages)
          expect(yield* Effect.promise(() => Bun.file(dreamFile).text())).toBe("consolidated memory\n")
          const improved = yield* pollWithTimeout(
            sessions.messages({ sessionID: session.id }).pipe(
              Effect.map((messages) =>
                messages
                  .flatMap((message) => message.parts)
                  .find(
                    (part) =>
                      part.type === "text" &&
                      part.metadata?.memorySavedVerb === "Improved" &&
                      part.metadata.memorySavedPaths?.includes(dreamFile),
                  ),
              ),
            ),
            "auto dream completion was not attached to the parent session",
            "10 seconds",
          )
          expect(improved.type === "text" ? improved.text : "").toBe("Improved 1 memory")
          expect(yield* llm.pending).toBe(0)
        }),
      )
    }),
  { timeout: 40_000 },
)

it.instance(
  "stopping the CCB auto dream task aborts the provider stream and rolls back the lock",
  () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      return yield* withRemoteMemoryBase(path.join(test.directory, "remote-memory"), () =>
        Effect.gen(function* () {
          const { llm } = yield* useServerConfig(dreamProviderCfg)
          const instance = yield* InstanceState.context
          const config = yield* Config.Service
          const memoryRoot = MemoryPaths.auto({ instance, globalConfig: yield* config.getGlobal() })
          const seedFile = path.join(memoryRoot, "seed.md")
          const prompt = yield* SessionPrompt.Service
          const sessions = yield* Session.Service
          yield* Effect.forEach(
            Array.from({ length: 5 }, (_, index) => index),
            (index) => sessions.create({ title: `Dream cancellation candidate ${index}` }),
            { discard: true },
          )
          const session = yield* sessions.create({
            title: "Dream cancellation parent",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          })
          const created = yield* Deferred.make<SessionID>()
          const deleted = yield* Deferred.make<{ id: SessionID; status: string }>()
          const events = yield* EventV2Bridge.Service
          const off = yield* events.listen((event) => {
            if (event.type === Session.Event.Created.type) {
              const info = (event.data as typeof Session.Event.Created.data.Type).info
              if (info.metadata?.memoryInternal === "dream") return Deferred.succeed(created, info.id).pipe(Effect.ignore)
              return Effect.void
            }
            if (event.type !== Session.Event.Deleted.type) return Effect.void
            const info = (event.data as typeof Session.Event.Deleted.data.Type).info
            if (info.metadata?.memoryInternal !== "dream") return Effect.void
            return Deferred.succeed(deleted, {
              id: info.id,
              status: String(info.metadata.memoryDream?.status),
            }).pipe(Effect.ignore)
          })
          yield* Effect.addFinalizer(() => off)

          yield* prompt.prompt({
            sessionID: session.id,
            agent: "dream-mode",
            noReply: true,
            parts: [{ type: "text", text: "Write a durable memory, then start consolidation." }],
          })
          yield* llm.toolMatch(
            (hit) => !isDreamRequest(hit.body),
            "write",
            { filePath: seedFile, content: "seed memory\n" },
          )
          yield* llm.textMatch(
            (hit) => !isDreamRequest(hit.body) && JSON.stringify(hit.body).includes("Wrote file successfully"),
            "main complete",
          )
          yield* llm.pushMatch((hit) => isDreamRequest(hit.body), reply().text("reviewing sessions").hang())

          yield* prompt.loop({ sessionID: session.id })
          const dreamID = yield* awaitWithTimeout(
            Deferred.await(created),
            "auto dream task was not registered",
            "10 seconds",
          )
          yield* pollWithTimeout(
            llm.hits.pipe(Effect.map((hits) => hits.find((hit) => isDreamRequest(hit.body)))),
            "auto dream provider stream did not start",
            "10 seconds",
          )
          yield* prompt.cancel(dreamID)
          const removed = yield* awaitWithTimeout(
            Deferred.await(deleted),
            "aborted auto dream task was not removed",
            "10 seconds",
          )
          const dreamHit = (yield* llm.hits).find((hit) => isDreamRequest(hit.body))
          if (!dreamHit) throw new Error("expected an auto dream provider request")

          expect(removed.status).toBe("killed")
          expect(dreamHit.headers["x-session-affinity"]).toBe(session.id)
          expect(dreamHit.headers["x-session-affinity"]).not.toBe(dreamID)
          expect(yield* Effect.promise(() => Bun.file(path.join(memoryRoot, ".consolidate-lock")).exists())).toBe(false)
          expect(yield* sessions.get(session.id)).toMatchObject({ id: session.id })
        }),
      )
    }),
  { timeout: 40_000 },
)

it.instance("static loop consumes queued replies across turns", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Prompt provider turns",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    const mainRequest = (hit: { body: Record<string, unknown> }) =>
      !JSON.stringify(hit.body).includes("memory extraction subagent")

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "general",
      noReply: true,
      parts: [{ type: "text", text: "hello one" }],
    })

    yield* llm.textMatch(mainRequest, "world one")

    const first = yield* prompt.loop({ sessionID: session.id })
    expect(first.info.role).toBe("assistant")
    expect(first.parts.some((part) => part.type === "text" && part.text === "world one")).toBe(true)

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello two" }],
    })

    yield* llm.textMatch(mainRequest, "world two")

    const second = yield* prompt.loop({ sessionID: session.id })
    expect(second.info.role).toBe("assistant")
    expect(second.parts.some((part) => part.type === "text" && part.text === "world two")).toBe(true)

    expect((yield* llm.hits).filter(mainRequest)).toHaveLength(2)
    expect(yield* llm.pending).toBe(0)
  }),
)

it.instance("completion check continues in the same session and preserves feedback history", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Pinned" })
    yield* prompt.prompt({sessionID:session.id,agent:"build",noReply:true,parts:[{type:"text",text:"deliver"}]})
    yield* llm.text("first submission")
    yield* llm.text("verified submission")
    const checked: string[] = []
    const result = yield* CompletionCheck.withCheck(session.id, messages => Effect.sync(() => {
      const text = messages.at(-1)?.parts.filter(part=>part.type === "text").map(part=>part.text).join("") ?? ""
      checked.push(text)
      return text === "verified submission" ? {ok:true} : {ok:false,reason:"not_executed",feedback:"Run the declared verifier."}
    }),prompt.loop({sessionID:session.id}))
    expect(result.parts.some(part=>part.type === "text" && part.text === "verified submission")).toBe(true)
    expect(checked).toEqual(["first submission","verified submission"])
    expect(yield* llm.calls).toBe(2)
    const messages = yield* sessions.messages({sessionID:session.id})
    expect(messages.flatMap(message=>message.parts).filter(part=>part.type === "text" && part.metadata?.completionFeedback)).toHaveLength(1)
    expect(CompletionCheck.active(session.id)).toBe(false)
  }),
)

for (const scenario of [
  { name: "successful receipt", failed: false, otherSession: false, pruned: false, compactions: 1 },
  { name: "pruned receipt after repeated compaction", failed: false, otherSession: false, pruned: true, compactions: 2 },
  { name: "failed receipt despite a success claim in the summary", failed: true, otherSession: false, pruned: false, compactions: 1 },
  { name: "successful receipt belonging to another child", failed: false, otherSession: true, pruned: false, compactions: 1 },
]) {
  it.instance(`completion check after compaction uses durable evidence: ${scenario.name}`, () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig((url) => ({
        ...providerCfg(url),
        compaction: { tail_turns: 0 },
      }))
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const compaction = yield* SessionCompaction.Service
      const parent = yield* sessions.create({ title: "Workflow host" })
      const session = yield* sessions.create({ title: "Research child", parentID: parent.id })
      const evidenceSession = scenario.otherSession
        ? yield* sessions.create({ title: "Other child", parentID: parent.id })
        : session
      const seeded = yield* seed(evidenceSession.id, { finish: "tool-calls" })
      const receipt = yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: seeded.assistant.id,
        sessionID: evidenceSession.id,
        type: "tool",
        callID: "source-lookup",
        tool: "webfetch",
        state: scenario.failed
          ? {
              status: "error",
              input: { url: "https://example.com/source" },
              error: "Source unavailable",
              time: { start: 1, end: 2 },
            }
          : {
              status: "completed",
              input: { url: "https://example.com/source" },
              output: "Durable source evidence",
              title: "Source",
              metadata: {},
              time: { start: 1, end: 2, ...(scenario.pruned ? { compacted: 3 } : {}) },
            },
      })
      if (scenario.otherSession) yield* seed(session.id, { finish: "stop" })

      for (let index = 0; index < scenario.compactions; index++) {
        yield* compaction.create({ sessionID: session.id, agent: "build", model: ref, auto: true })
        const messages = yield* MessageV2.filterCompactedEffect(session.id)
        yield* llm.text("Research is finished; the source lookup succeeded.")
        expect(yield* compaction.process({
          sessionID: session.id,
          parentID: MessageV2.latest(messages).user!.id,
          messages,
          auto: true,
        })).toBe("continue")
        const visible = yield* MessageV2.filterCompactedEffect(session.id)
        expect(visible.flatMap((message) => message.parts).some((part) => part.id === receipt.id)).toBe(false)
      }

      yield* llm.text("Final research report")
      if (scenario.failed || scenario.otherSession) {
        yield* llm.text("Still no source receipt")
        yield* llm.text("Still no source receipt")
      }
      const checked: string[][] = []
      const result = yield* CompletionCheck.withCheck(session.id, (messages) => Effect.sync(() => {
        checked.push(messages.flatMap((message) => message.parts)
          .filter((part) => part.type === "tool").map((part) => part.id))
        return hasSuccessfulExecution(harvestToolExecutions(messages.flatMap((message) => message.parts)), WEB_TOOLS)
          ? { ok: true }
          : { ok: false, reason: "missing_source_receipt", feedback: "Fetch the source before submitting." }
      }), prompt.loop({ sessionID: session.id }))
      const passed = !scenario.failed && !scenario.otherSession
      expect(result.info.role === "assistant" && !result.info.error).toBe(passed)
      expect(checked).toEqual(Array.from({ length: passed ? 1 : 3 }, () => scenario.otherSession ? [] : [receipt.id]))
      expect(yield* llm.calls).toBe(scenario.compactions + (passed ? 1 : 3))
      const messages = yield* sessions.messages({ sessionID: session.id })
      expect(messages.flatMap((message) => message.parts)
        .filter((part) => part.type === "text" && part.metadata?.completionFeedback)).toHaveLength(passed ? 0 : 2)
      expect(CompletionCheck.active(session.id)).toBe(false)
    }),
  )
}

for (const compactions of [1, 2]) it.instance(`live workflow preserves real tool receipts and formal review across ${compactions} automatic child compactions`, () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      autoMemoryEnabled: false,
      compaction: { auto: true, tail_turns: 0 },
      agent: {
        worker: { model: "test/test-model" },
        reviewer: { model: "test/test-model" },
      },
    }))
    const sessions = yield* Session.Service
    const jobs = yield* BackgroundJob.Service
    const prompt = yield* SessionPrompt.Service
    const task = yield* TaskTool
    const tick = yield* CoordinatorTickTool
    const taskDefinition = yield* task.init()
    const tickDefinition = yield* tick.init()
    const parent = yield* sessions.create({ title: "Runtime compaction workflow" })
    const seeded = yield* seed(parent.id, { finish: "stop" })
    const execution = createCoordinatorExecution({
      project_directory: dir, session_id: parent.id, mode: "ensure",
      review_protocol: "structured", context_protocol: "capsule_v1",
    })
    writeTaskGraph(execution, { tasks: [{
      id: "t-001", type: "analysis", title: "Source audit",
      outputs: ["summary.md"], verification_mode: "factual_verification", review_mode: "full",
      acceptance_criteria: ["The report matches the independently fetched source."],
    }] })
    const context = {
      sessionID: parent.id, messageID: seeded.assistant.id, agent: "main",
      abort: new AbortController().signal, messages: [],
      extra: { coordinatorProgrammatic: true, promptOps: prompt },
      metadata: () => Effect.void, ask: () => Effect.void,
    }
    const requests: string[] = []
    const source = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(request) {
        requests.push(new URL(request.url).pathname)
        return new Response("Runtime source: the checked value is 42.", { headers: { "Content-Type": "text/plain" } })
      },
    })
    yield* Effect.addFinalizer(() => Effect.promise(() => source.stop(true)))
    yield* llm.push(
      reply().tool("webfetch", { url: `${source.url.origin}/worker`, format: "text" }).usage({ input: 97_000, output: 100 }),
      reply().text("The source was fetched successfully; write the report next.").stop(),
      reply().tool("write", { filePath: path.join(dir, "summary.md"), content: "The checked value is 42." }).usage({ input: compactions === 2 ? 97_000 : 100, output: 100 }),
      ...(compactions === 2 ? [reply().text("The report is written; submit it without fetching the source again.").stop()] : []),
      reply().text("Worker report complete.").stop(),
      reply().tool("webfetch", { url: `${source.url.origin}/reviewer`, format: "text" }).usage({ input: 97_000, output: 100 }),
      reply().text("The source was independently verified; submit the formal review next.").stop(),
      ...(compactions === 2 ? [
        reply().tool("read", { filePath: path.join(dir, "summary.md") }).usage({ input: 97_000, output: 100 }),
        reply().text("Source and report both say 42; submit the formal verdict without repeating the review.").stop(),
      ] : []),
      reply().tool("coordinator_review_verdict", {
        verdict: "pass", reasons: ["Independently fetched source matches the report."],
        report: "FORMAL_RUNTIME_REPORT: independently verified value 42; all criteria passed.",
      }),
    )

    yield* tickDefinition.execute({}, context)
    const worker = listCoordinatorDispatchActions(execution).find((action) => action.subagent_type === "worker")!
    expect(worker).toBeDefined()
    const produced = yield* taskDefinition.execute({
      description: "Runtime worker", prompt: worker.prompt, subagent_type: "worker", background: true,
    }, context)
    yield* jobs.wait({ id: produced.metadata.sessionId, timeout: 30_000 })
    const workerJob = yield* jobs.get(produced.metadata.sessionId)
    expect(workerJob?.status).toBe("completed")
    expect(yield* Effect.promise(() => Bun.file(path.join(dir, "summary.md")).text())).toBe("The checked value is 42.")
    const workerHistory = yield* sessions.messages({ sessionID: produced.metadata.sessionId })
    const workerReceipt = workerHistory.flatMap((message) => message.parts).find((part) => part.type === "tool" && part.tool === "webfetch")!
    expect(workerReceipt.type === "tool" && workerReceipt.state.status).toBe("completed")
    expect(workerHistory.filter((message) => message.info.role === "assistant" && message.info.summary)).toHaveLength(compactions)
    expect(workerHistory.flatMap((message) => message.parts).filter((part) => part.type === "text" && part.metadata?.completionFeedback)).toHaveLength(0)
    expect((yield* MessageV2.filterCompactedEffect(produced.metadata.sessionId)).flatMap((message) => message.parts).some((part) => part.id === workerReceipt.id)).toBe(false)

    yield* tickDefinition.execute({}, context)
    const review = listCoordinatorDispatchActions(execution).find((action) => action.subagent_type === "reviewer")!
    expect(review).toBeDefined()
    const reviewed = yield* taskDefinition.execute({
      description: "Runtime reviewer", prompt: review.prompt, subagent_type: "reviewer", background: true,
    }, context)
    yield* jobs.wait({ id: reviewed.metadata.sessionId, timeout: 30_000 })
    const reviewerJob = yield* jobs.get(reviewed.metadata.sessionId)
    expect(reviewerJob?.status).toBe("completed")
    expect(reviewerJob?.output).toBe("FORMAL_RUNTIME_REPORT: independently verified value 42; all criteria passed.")
    const reviewerHistory = yield* sessions.messages({ sessionID: reviewed.metadata.sessionId })
    expect(reviewerHistory.filter((message) => message.info.role === "assistant" && message.info.summary)).toHaveLength(compactions)
    expect(readCoordinatorReviewDecision(execution, reviewed.metadata.sessionId)?.verdict).toBe("pass")
    const reviewerReceipt = reviewerHistory.flatMap((message) => message.parts).find((part) => part.type === "tool" && part.tool === "webfetch")!
    expect((yield* MessageV2.filterCompactedEffect(reviewed.metadata.sessionId)).flatMap((message) => message.parts).some((part) => part.id === reviewerReceipt.id)).toBe(false)
    for (let index = 0; index < 3; index++) yield* tickDefinition.execute({}, context)
    expect(readTaskRuntime(execution, readTaskGraph(execution)!).tasks["t-001"]?.state.kind).toBe("completed")
    expect(listCoordinatorJobs(execution).filter((job) => job.role === "reviewer")).toHaveLength(1)
    expect(listCoordinatorDispatchActions(execution)).toHaveLength(0)
    expect(requests).toEqual(["/worker", "/reviewer"])
    expect(yield* llm.calls).toBe(compactions === 2 ? 10 : 7)
    expect(yield* llm.pending).toBe(0)
    console.log("LIVE_WORKFLOW_COMPACTION_OK", JSON.stringify({
      sourceRequests: requests, workerCompactions: compactions, reviewerCompactions: compactions,
      providerCalls: compactions === 2 ? 10 : 7, reviewerJobs: 1, schedulerAccepted: true, formalReportPreserved: true,
    }))
  }), 90_000,
)

it.instance("completion check stops after two feedback rounds without claiming successful completion", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({title:"Pinned"})
    yield* prompt.prompt({sessionID:session.id,agent:"build",noReply:true,parts:[{type:"text",text:"deliver"}]})
    yield* llm.text("unverified one")
    yield* llm.text("unverified two")
    yield* llm.text("unverified three")
    const result = yield* CompletionCheck.withCheck(session.id, () => Effect.succeed({ok:false,reason:"not_executed",feedback:"Run the declared verifier."}),prompt.loop({sessionID:session.id}))
    expect(yield* llm.calls).toBe(3)
    expect(result.info.role === "assistant" && result.info.error?.name).toBe("APIError")
    expect(CompletionCheck.active(session.id)).toBe(false)
  }),
)

it.instance("completion feedback does not reset the existing provider-turn cap", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({title:"Pinned",metadata:{maxTurns:2}})
    yield* prompt.prompt({sessionID:session.id,agent:"build",noReply:true,parts:[{type:"text",text:"deliver"}]})
    yield* llm.text("unverified one")
    yield* llm.text("unverified two")
    yield* CompletionCheck.withCheck(session.id, () => Effect.succeed({ok:false,reason:"not_executed",feedback:"Run the declared verifier."}),prompt.loop({sessionID:session.id}))
    expect(yield* llm.calls).toBe(2)
    const messages = yield* sessions.messages({sessionID:session.id})
    expect(messages.flatMap(message=>message.parts).filter(part=>part.type === "text" && part.metadata?.completionFeedback)).toHaveLength(1)
    expect(CompletionCheck.active(session.id)).toBe(false)
  }),
)

it.instance("completion check does not resume an explicitly interrupted child", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({title:"Pinned"})
    const seeded = yield* seed(chat.id,{finish:"unknown"})
    yield* sessions.updateMessage({...seeded.assistant,error:new SessionV1.AbortedError({message:"User interrupted"}).toObject()})
    const calls: number[] = []
    const result = yield* CompletionCheck.withCheck(chat.id, () => Effect.sync(() => {
      calls.push(1)
      return {ok:false,reason:"missing",feedback:"verify"}
    }),prompt.loop({sessionID:chat.id}))
    expect(result.info.id).toBe(seeded.assistant.id)
    expect(calls).toHaveLength(0)
    expect(yield* llm.hits).toHaveLength(0)
    expect(CompletionCheck.active(chat.id)).toBe(false)
  }),
)

it.instance("completion check infrastructure failure is terminal without model polling", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({title:"Pinned"})
    yield* prompt.prompt({sessionID:session.id,agent:"build",noReply:true,parts:[{type:"text",text:"deliver"}]})
    yield* llm.text("submission")
    const result = yield* CompletionCheck.withCheck(session.id, () => Effect.fail(new Error("receipt storage unavailable")),prompt.loop({sessionID:session.id}))
    expect(yield* llm.calls).toBe(1)
    expect(result.info.role === "assistant" && result.info.error?.name).toBe("APIError")
    expect(CompletionCheck.active(session.id)).toBe(false)
  }),
)

it.instance("loop continues when finish is tool-calls", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.tool("first", { value: "first" })
    yield* llm.text("second")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
      expect(result.info.finish).toBe("stop")
    }
  }),
)

it.instance("dynamic workflow child enforces one output token budget across provider turns", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Dynamic workflow token budget",
      metadata: {
        dynamicWorkflow: {
          workflowID: "wfr_budget",
          hostSessionID: "ses_host",
          interactive: false,
          outputTokenBudget: 10,
        },
      },
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "use the entire workflow budget" }],
    })
    yield* llm.push(
      reply().tool("first", { value: "first" }).usage({ input: 1, output: 7, reasoning: 3 }),
      reply().tool("second", { value: "second" }).usage({ input: 1, output: 3 }),
    )

    const result = yield* prompt.loop({ sessionID: session.id })
    const hits = yield* llm.hits
    expect(hits).toHaveLength(2)
    expect(hits.map((hit) => hit.body.max_tokens)).toEqual([10, 3])
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") expect(result.info.finish).toBe("length")
  }),
)

for (const mode of ["pass", "fail", "legacy", "empty", "unbound", "stale", "missing-reasons"] as const) {
  it.instance(
    `reviewer report submission: ${mode}`,
    () =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useServerConfig(providerCfg)
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({
          title: `Reviewer report ${mode}`,
          agent: "reviewer",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })
        const execution = createCoordinatorExecution({
          project_directory: dir,
          session_id: session.id,
          mode: "ensure",
          review_protocol: "structured",
        })
        const graph = { tasks: [{ id: "t-001", type: "lesson", title: "Review", outputs: [] }] }
        writeTaskGraph(execution, graph)
        const runtime = readTaskRuntime(execution, graph)
        const task = runtime.tasks["t-001"]!
        issueTaskDispatch(execution.id, "t-001", task, "worker")
        observeTaskDispatch(task, "worker-job", Date.now())
        commitTaskArtifact(task, "worker-job")
        const dispatch = issueTaskDispatch(execution.id, "t-001", task, "reviewer")
        writeTaskRuntime(execution, runtime)
        // Submission validates the committed manifest as well as dispatch ownership.
        // This task declares no files, but still needs its durable publication receipt.
        const manifestPath = path.join(execution.directory, "artifacts", "t-001", "attempt-manifest.json")
        const manifest = JSON.stringify({
          schema_version: 4,
          task_id: "t-001",
          attempt: task.artifact_revision,
          worker_job_id: "worker-job",
          files: [],
        })
        yield* Effect.promise(() => Bun.write(manifestPath, manifest))
        writeTaskRuntime(execution, runtime, undefined, { outbox: [{
          kind: "publish_file", source: manifestPath, target: manifestPath,
          task_id: "t-001", artifact_revision: task.artifact_revision!, commit_artifact: true,
          expected_sha256: new Bun.CryptoHasher("sha256").update(manifest).digest("hex"),
        }] })
        const publication = claimCoordinatorOutbox(execution, "review-test-publication", 30_000, ["publish_file"])[0]!
        completeCoordinatorOutbox(execution, publication, "review-test-publication")
        if (mode !== "unbound") {
          expect(claimCoordinatorDispatch(dir, dispatch, "reviewer", session.id).ok).toBe(true)
          const ownership = registerCoordinatorJob({
            execution,
            id: session.id,
            dispatch_key: dispatch,
            task_id: "t-001",
            role: "reviewer",
            artifact_revision: "current",
          })
          expect(confirmCoordinatorDispatch(dir, dispatch, session.id)).toBe(true)
          startCoordinatorJob(execution, session.id, ownership.owner_epoch)
          bindCoordinatorSession(execution, session.id)
          setCoordinatorSessionScope({
            execution,
            session_id: session.id,
            role: "reviewer",
            task_id: "t-001",
            artifact_revision: "current",
          })
          if (mode === "stale") finishCoordinatorJob(execution, session.id, "cancelled", "Stopped")
        }
        const report = `审查结论: ${mode === "fail" ? "FAIL" : "PASS"}\n逐条验收与独立验证记录。`
        yield* prompt.prompt({
          sessionID: session.id,
          agent: "reviewer",
          noReply: true,
          parts: [{ type: "text", text: "submit the audit report" }],
        })
        yield* llm.tool("coordinator_review_verdict", {
          verdict: mode === "fail" || mode === "missing-reasons" ? "fail" : "pass",
          reasons: mode === "missing-reasons" ? [] : [mode === "fail" ? "acceptance check failed" : "acceptance checks passed"],
          ...(mode === "legacy" ? {} : { report: mode === "empty" ? "  " : report }),
        })
        if (mode !== "pass" && mode !== "fail") yield* llm.text("legacy or error fallback")
        const result = yield* prompt.loop({ sessionID: session.id })
        const transcript = yield* sessions.messages({ sessionID: session.id })
        const reports = transcript.flatMap((message) => message.parts)
          .filter((part) => part.type === "text" && part.text === report)
        const decision = readCoordinatorReviewDecision(execution, session.id)
        if (mode === "pass" || mode === "fail") {
          expect(yield* llm.calls).toBe(1)
          expect(reports).toHaveLength(1)
          expect(result.parts.some((part) => part.type === "text" && part.text === report)).toBe(true)
          expect(completedTool(result.parts)?.state.metadata?.sessionTurnBoundary).toBe(true)
          expect(decision?.verdict).toBe(mode)
        } else {
          expect(yield* llm.calls).toBe(2)
          expect(reports).toHaveLength(0)
          expect(decision?.verdict).toBe(mode === "legacy" ? "pass" : undefined)
        }
        // A report is an audit attachment: submitting it never advances the task.
        expect(readTaskRuntime(execution, graph).tasks["t-001"]?.state.kind).toBe(
          mode === "unbound" ? "reviewer_issued" : "reviewer_running",
        )
      }),
    30_000,
  )
}

it.instance(
  "successful coordinator resume ends the Main turn after the tool result",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        title: "Coordinator resume boundary",
        agent: "main",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      const execution = createCoordinatorExecution({
        project_directory: dir,
        session_id: session.id,
        mode: "ensure",
        start_paused: true,
      })
      writeTaskGraph(execution, { tasks: [{ id: "t-001", type: "lesson", title: "Start", outputs: [] }] })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "main",
        noReply: true,
        parts: [{ type: "text", text: "start the approved execution" }],
      })
      yield* llm.tool("coordinator_control", { action: "resume" })

      const result = yield* prompt.loop({ sessionID: session.id })
      expect(yield* llm.calls).toBe(1)
      expect(completedTool(result.parts)?.state.metadata).toMatchObject({
        status: "active",
        sessionTurnBoundary: true,
      })
    }),
  30_000,
)

it.instance(
  "pipeline planning keeps Main interactive while intake is still running",
  () =>
    Effect.gen(function* () {
      const test = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const background = yield* BackgroundJob.Service
      const status = yield* SessionStatus.Service
      const session = yield* sessions.create({
        title: "Background pipeline planning",
        agent: "main",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "main",
        noReply: true,
        parts: [{ type: "text", text: "structure this request" }],
      })
      yield* test.llm.tool("task", {
        description: "structure requirements",
        prompt: "write the manifest",
        subagent_type: "intake",
      })
      yield* test.llm.hang

      const result = yield* prompt.loop({ sessionID: session.id })
      const task = completedTool(result.parts)
      expect(task?.state.metadata).toMatchObject({
        background: true,
        sessionTurnBoundary: true,
      })
      expect((yield* status.get(session.id)).type).toBe("idle")

      yield* prompt.prompt({
        sessionID: session.id,
        agent: "main",
        noReply: true,
        parts: [{ type: "text", text: "Main remains interactive" }],
      })
      const childID = task?.state.metadata?.sessionId
      expect(typeof childID).toBe("string")
      if (typeof childID !== "string") return
      expect((yield* background.get(childID))?.status).toBe("running")
      yield* background.cancel(childID)
    }),
  30_000,
)

it.instance("glob tool keeps instance context during prompt runs", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Glob context",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    const file = path.join(dir, "probe.txt")
    yield* writeText(file, "probe")

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "find text files" }],
    })
    yield* llm.tool("glob", { pattern: "**/*.txt" })
    yield* llm.text("done")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(result.info.role).toBe("assistant")

    const msgs = yield* MessageV2.filterCompactedEffect(session.id)
    const tool = msgs
      .flatMap((msg) => msg.parts)
      .find(
        (part): part is CompletedToolPart =>
          part.type === "tool" && part.tool === "glob" && part.state.status === "completed",
      )
    if (!tool) return

    expect(tool.state.output).toContain(file)
    expect(tool.state.output).not.toContain("No context found for instance")
    expect(result.parts.some((part) => part.type === "text" && part.text === "done")).toBe(true)
  }),
)

it.instance("loop continues when finish is stop but assistant has tool parts", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply().tool("first", { value: "first" }).stop())
    yield* llm.text("second")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
      expect(result.info.finish).toBe("stop")
    }
  }),
)

it.instance("failed subtask preserves metadata on error tool state", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      agent: {
        general: {
          model: "test/missing-model",
        },
      },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.tool("task", {
      description: "inspect bug",
      prompt: "look into the cache key path",
      subagent_type: "general",
    })
    yield* llm.text("done")
    const msg = yield* user(chat.id, "hello")
    yield* addSubtask(chat.id, msg.id)

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.role).toBe("assistant")
    expect(yield* llm.calls).toBe(2)

    const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
    const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
    expect(taskMsg?.info.role).toBe("assistant")
    if (!taskMsg || taskMsg.info.role !== "assistant") return

    const tool = errorTool(taskMsg.parts)
    if (!tool) return

    expect(tool.state.error).toContain("Model not found: test/missing-model")
    expect(tool.state.metadata).toBeDefined()
    expect(tool.state.metadata?.sessionId).toBeDefined()
    expect(tool.state.metadata?.model).toEqual({
      providerID: ProviderV2.ID.make("test"),
      modelID: ModelV2.ID.make("missing-model"),
    })
  }),
)

it.instance("subtask child inherits parent session external_directory allow", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Parent",
      permission: [{ permission: "external_directory", pattern: "/tmp/allowed/*", action: "allow" }],
    })
    yield* llm.text("done")
    const msg = yield* user(chat.id, "hello")
    yield* addSubtask(chat.id, msg.id)

    yield* prompt.loop({ sessionID: chat.id })

    const kids = yield* sessions.children(chat.id)
    expect(kids).toHaveLength(1)
    const child = kids[0]!
    const rules = child.permission ?? []
    expect(rules).toEqual(
      expect.arrayContaining([{ permission: "external_directory", pattern: "/tmp/allowed/*", action: "allow" }]),
    )
    expect(Permission.evaluate("external_directory", "/tmp/allowed/file", rules).action).toBe("allow")
  }),
)

noLLMServer.instance("prompt tools replace previous prompt tool rules", () =>
  Effect.gen(function* () {
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Prompt tools" })

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "general",
      noReply: true,
      tools: { bash: false },
      parts: [{ type: "text", text: "first" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "general",
      noReply: true,
      tools: { read: true },
      parts: [{ type: "text", text: "second" }],
    })

    const reloaded = yield* sessions.get(session.id)
    expect(reloaded.permission).toEqual([{ permission: "read", pattern: "*", action: "allow" }])
    expect(Permission.evaluate("bash", "anything", reloaded.permission ?? []).action).toBe("ask")
  }),
  { config: cfg },
)

it.instance(
  "running subtask preserves metadata after tool-call transition",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)

      const tool = yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
          const tool = taskMsg?.parts.find((part): part is SessionV1.ToolPart => part.type === "tool")
          if (tool?.state.status === "running" && tool.state.metadata?.sessionId) return tool
        }),
        "timed out waiting for running subtask metadata",
      )

      if (tool.state.status !== "running") return
      expect(typeof tool.state.metadata?.sessionId).toBe("string")
      expect(tool.state.title).toBeDefined()
      expect(tool.state.metadata?.model).toBeDefined()

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  5_000,
)

it.instance(
  "running task tool preserves metadata after tool-call transition",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.tool("task", {
        description: "inspect bug",
        prompt: "look into the cache key path",
        subagent_type: "general",
      })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)

      const tool = yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const assistant = msgs.findLast((item) => item.info.role === "assistant" && item.info.agent === "general")
          const tool = assistant?.parts.find(
            (part): part is SessionV1.ToolPart => part.type === "tool" && part.tool === "task",
          )
          if (tool?.state.status === "running" && tool.state.metadata?.sessionId) return tool
        }),
        "timed out waiting for running task metadata",
      )

      if (tool.state.status !== "running") return
      expect(typeof tool.state.metadata?.sessionId).toBe("string")
      expect(tool.state.title).toBe("inspect bug")
      expect(tool.state.metadata?.model).toBeDefined()

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  10_000,
)

it.instance(
  "loop sets status to busy then idle",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service

      yield* llm.hang

      const chat = yield* sessions.create({})
      yield* user(chat.id, "hi")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      expect((yield* status.get(chat.id)).type).toBe("busy")
      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
      expect((yield* status.get(chat.id)).type).toBe("idle")
    }),
  // This includes cold provider/tool initialization before the first request.
  10_000,
)

// Cancel semantics

it.instance("cancel interrupts loop and resolves with an assistant message", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* seed(chat.id)

    yield* llm.hang

    yield* user(chat.id, "more")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)
    yield* prompt.cancel(chat.id)
    const exit = yield* Fiber.await(fiber)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (Exit.isSuccess(exit)) {
      expect(exit.value.info.role).toBe("assistant")
    }
  }),
)

it.instance("cancel records MessageAbortedError on interrupted process", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.hang
    yield* user(chat.id, "hello")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)
    yield* prompt.cancel(chat.id)
    const exit = yield* Fiber.await(fiber)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (Exit.isSuccess(exit)) {
      const info = exit.value.info
      if (info.role === "assistant") {
        expect(info.error?.name).toBe("MessageAbortedError")
      }
    }
  }),
)

raceNoLLMServer.instance(
  "finalizes assistant when cancelled before processor creation completes",
  () =>
    Effect.gen(function* () {
      processorCreateStarted.length = 0
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          processorCreateStarted.length = 0
        }),
      )

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Processor creation race" })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "first" }],
      })

      const firstCreate = defer<void>()
      processorCreateStarted.push(firstCreate.resolve)
      const first = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.promise(() => firstCreate.promise)

      yield* prompt.cancel(chat.id)
      const firstExit = yield* Fiber.await(first)
      expect(Exit.isSuccess(firstExit)).toBe(true)

      let messages = yield* sessions.messages({ sessionID: chat.id })
      const firstInterrupted = messages.at(-1)
      expect(firstInterrupted?.info.role).toBe("assistant")
      expect(firstInterrupted?.parts).toHaveLength(0)
      if (firstInterrupted?.info.role === "assistant") {
        expect(firstInterrupted.info.finish).toBeUndefined()
        expect(firstInterrupted.info.time.completed).toBeNumber()
        expect(firstInterrupted.info.error?.name).toBe("MessageAbortedError")
      }

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "second" }],
      })

      const secondCreate = defer<void>()
      processorCreateStarted.push(secondCreate.resolve)
      const second = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.promise(() => secondCreate.promise)

      yield* prompt.cancel(chat.id)
      const secondExit = yield* Fiber.await(second)
      expect(Exit.isSuccess(secondExit)).toBe(true)

      messages = yield* sessions.messages({ sessionID: chat.id })
      const poisonMessages = messages.filter(
        (message) =>
          message.info.role === "assistant" &&
          message.parts.length === 0 &&
          !message.info.finish &&
          !message.info.time.completed &&
          !message.info.error,
      )
      expect(poisonMessages).toHaveLength(0)

      const interruptedMessages = messages.filter(
        (message) =>
          message.info.role === "assistant" &&
          message.parts.length === 0 &&
          message.info.time.completed &&
          message.info.error?.name === "MessageAbortedError",
      )
      expect(interruptedMessages).toHaveLength(2)

      const lastUser = messages.at(-2)
      const lastAssistant = messages.at(-1)
      expect(lastUser?.info.role).toBe("user")
      expect(lastAssistant?.info.role).toBe("assistant")
      if (lastUser?.info.role === "user" && lastAssistant?.info.role === "assistant") {
        expect(lastAssistant.info.parentID).toBe(lastUser?.info.id)
      }
    }),
  { config: cfg },
  3_000,
)

noLLMServer.instance(
  "cancel finalizes subtask tool state",
  () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>()
      const aborted = yield* Deferred.make<void>()
      const registry = yield* ToolRegistry.Service
      const { task } = yield* registry.named()
      const original = task.execute
      task.execute = (_args, ctx) =>
        Effect.callback<never>((_resume) => {
          ctx.abort.addEventListener("abort", () => succeedVoid(aborted), { once: true })
          if (ctx.abort.aborted) succeedVoid(aborted)
          succeedVoid(ready)
          return Effect.sync(() => succeedVoid(aborted))
        })
      yield* Effect.addFinalizer(() => Effect.sync(() => void (task.execute = original)))

      const { prompt, chat } = yield* boot()
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for task tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)
      yield* awaitWithTimeout(Deferred.await(aborted), "timed out waiting for task tool abort", "10 seconds")

      const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
      const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
      expect(taskMsg?.info.role).toBe("assistant")
      if (!taskMsg || taskMsg.info.role !== "assistant") return

      const tool = toolPart(taskMsg.parts)
      expect(tool?.type).toBe("tool")
      if (!tool) return

      expect(tool.state.status).not.toBe("running")
      expect(taskMsg.info.time.completed).toBeDefined()
      expect(taskMsg.info.finish).toBeDefined()
    }),
  { config: cfg },
  30_000,
)

it.instance(
  "cancel propagates from slash command subtask to child session",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)

      const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
      const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
      const tool = taskMsg ? toolPart(taskMsg.parts) : undefined
      const sessionID = tool?.state.status === "running" ? tool.state.metadata?.sessionId : undefined
      expect(typeof sessionID).toBe("string")
      if (typeof sessionID !== "string") throw new Error("missing child session id")
      const childID = SessionID.make(sessionID)
      expect((yield* status.get(childID)).type).toBe("busy")

      yield* prompt.cancel(chat.id)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)

      expect((yield* status.get(chat.id)).type).toBe("idle")
      expect((yield* status.get(childID)).type).toBe("idle")
    }),
  10_000,
)

it.instance(
  "cancel with queued callers resolves all cleanly",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const a = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* awaitWithTimeout(llm.wait(1), "model request never started", 10_000)
      const b = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      const [exitA, exitB] = yield* awaitWithTimeout(
        prompt.cancel(chat.id).pipe(Effect.andThen(Effect.all([Fiber.await(a), Fiber.await(b)]))),
        "cancellation did not release all callers",
        2_000,
      )
      expect(Exit.isSuccess(exitA)).toBe(true)
      expect(Exit.isSuccess(exitB)).toBe(true)
      if (Exit.isSuccess(exitA) && Exit.isSuccess(exitB)) {
        expect(exitA.value.info.id).toBe(exitB.value.info.id)
      }
    }),
  { git: true },
  30_000,
)

// Queue semantics

noLLMServer.instance("concurrent loop callers get same result", () =>
  Effect.gen(function* () {
    const { prompt, run, chat } = yield* boot()
    yield* seed(chat.id, { finish: "stop" })

    const [a, b] = yield* Effect.all([prompt.loop({ sessionID: chat.id }), prompt.loop({ sessionID: chat.id })], {
      concurrency: "unbounded",
    })

    expect(a.info.id).toBe(b.info.id)
    expect(a.info.role).toBe("assistant")
    yield* run.assertNotBusy(chat.id)
  }),
)

it.instance("concurrent loop callers all receive same error result", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* llm.fail("boom")
    yield* user(chat.id, "hello")

    const [a, b] = yield* Effect.all([prompt.loop({ sessionID: chat.id }), prompt.loop({ sessionID: chat.id })], {
      concurrency: "unbounded",
    })
    expect(a.info.id).toBe(b.info.id)
    expect(a.info.role).toBe("assistant")
  }),
)

it.instance("prompt submitted during an active run is included in the next LLM input", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const gate = yield* Deferred.make<void>()
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* llm.hold("first", deferredAsPromise(gate))
    yield* llm.text("second")

    const a = yield* prompt
      .prompt({
        sessionID: chat.id,
        agent: "build",
        model: ref,
        parts: [{ type: "text", text: "first" }],
      })
      .pipe(Effect.forkChild)

    yield* llm.wait(1)
    yield* waitForBusy(chat.id)

    const id = MessageID.ascending()
    const b = yield* prompt
      .prompt({
        sessionID: chat.id,
        messageID: id,
        agent: "build",
        model: ref,
        parts: [{ type: "text", text: "second" }],
      })
      .pipe(Effect.forkChild)

    yield* pollWithTimeout(
      sessions
        .messages({ sessionID: chat.id })
        .pipe(
          Effect.map((msgs) => (msgs.some((msg) => msg.info.role === "user" && msg.info.id === id) ? true : undefined)),
        ),
      "timed out waiting for second prompt to save",
    )

    yield* Deferred.succeed(gate, void 0)

    const [ea, eb] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])
    expect(Exit.isSuccess(ea)).toBe(true)
    expect(Exit.isSuccess(eb)).toBe(true)
    expect(yield* llm.calls).toBe(2)

    const msgs = yield* sessions.messages({ sessionID: chat.id })
    const assistants = msgs.filter((msg) => msg.info.role === "assistant")
    expect(assistants).toHaveLength(2)
    const last = assistants.at(-1)
    if (!last || last.info.role !== "assistant") throw new Error("expected second assistant")
    expect(last.info.parentID).toBe(id)
    expect(last.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)

    const inputs = yield* llm.inputs
    expect(inputs).toHaveLength(2)
    const messages = inputs.at(-1)?.messages
    if (!Array.isArray(messages)) throw new Error("expected LLM messages")
    expect(messages.at(-1)).toEqual({ role: "user", content: "second" })
  }),
)

it.instance("durable workflow steering survives an in-flight response and replay does not call the provider twice", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const gate = yield* Deferred.make<void>()
    const chat = yield* sessions.create({ title: "Workflow correction" })
    yield* llm.hold("old plan", deferredAsPromise(gate))
    yield* llm.text("corrected plan")
    const running = yield* prompt.prompt({
      sessionID: chat.id, agent: "build", model: ref,
      parts: [{ type: "text", text: "Build the original plan" }],
    }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    const before = (yield* sessions.messages({ sessionID: chat.id })).findLast((message) => message.info.role === "assistant")
    const correction = {
      sessionID: chat.id, messageID: MessageID.ascending(), agent: "build", model: ref,
      parts: [{ id: PartID.ascending(), type: "text" as const, text: "Use one difficulty band, not three",
        metadata: { coordinatorSteering: { sessionID: "source", messageID: "source-message", callID: "source-call" } },
      }],
    }
    expect(before && before.info.id < correction.messageID).toBe(true)
    yield* prompt.prompt({ ...correction, noReply: true })
    expect(yield* llm.calls).toBe(1)
    yield* Deferred.succeed(gate, undefined)
    yield* Fiber.join(running)
    // Task's serialized continuation reuses the already admitted identity. It
    // must work whether the active loop consumed the correction or exited first.
    const result = yield* prompt.prompt(correction)
    expect(result.info.role === "assistant" && result.info.parentID).toBe(correction.messageID)
    expect(yield* llm.calls).toBe(2)
    yield* prompt.prompt(correction)
    expect(yield* llm.calls).toBe(2)
    const history = yield* sessions.messages({ sessionID: chat.id })
    expect(history.filter((message) => message.info.id === correction.messageID)).toHaveLength(1)
    expect(history.flatMap((message) => message.parts).filter((part) => part.id === correction.parts[0]?.id)).toHaveLength(1)
    const part = history.find((message) => message.info.id === correction.messageID)?.parts[0]
    expect(part?.type === "text" && part.metadata).toEqual(correction.parts[0]?.metadata)
    const inputs = yield* llm.inputs
    expect(JSON.stringify(inputs[1]?.messages)).toContain(correction.parts[0]?.text)
  }),
)

it.instance("assertNotBusy fails with BusyError when loop running", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const run = yield* SessionRunState.Service
    const sessions = yield* Session.Service
    yield* llm.hang

    const chat = yield* sessions.create({})
    yield* user(chat.id, "hi")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)

    const exit = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
      expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "SessionBusyError", sessionID: chat.id })
    }

    yield* prompt.cancel(chat.id)
    yield* Fiber.await(fiber)
  }),
)

noLLMServer.instance("assertNotBusy succeeds when idle", () =>
  Effect.gen(function* () {
    const run = yield* SessionRunState.Service
    const sessions = yield* Session.Service

    const chat = yield* sessions.create({})
    const exit = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
    expect(Exit.isSuccess(exit)).toBe(true)
  }),
)

// Shell semantics

it.instance("shell rejects with BusyError when loop running", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.hang
    yield* user(chat.id, "hi")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)

    const exit = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "echo hi" }).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
      expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "SessionBusyError", sessionID: chat.id })
    }

    yield* prompt.cancel(chat.id)
    yield* Fiber.await(fiber)
  }),
)

unixNoLLMServer(
  "shell captures stdout and stderr in completed tool output",
  () =>
    Effect.gen(function* () {
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "printf out && printf err >&2",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.output).toContain("out")
      expect(tool.state.output).toContain("err")
      expect(tool.state.metadata.output).toContain("out")
      expect(tool.state.metadata.output).toContain("err")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell completes a fast command on the preferred shell",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "pwd",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.input.command).toBe("pwd")
      expect(tool.state.output).toContain(dir)
      expect(tool.state.metadata.output).toContain(dir)
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell uses configured shell over env shell",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        if (!(yield* hasBash)) return

        const { prompt, chat } = yield* boot()
        const result = yield* prompt.shell({
          sessionID: chat.id,
          agent: "build",
          command: "[[ 1 -eq 1 ]] && printf configured",
        })

        const tool = completedTool(result.parts)
        if (!tool) return
        expect(tool.state.output).toContain("configured")
      }),
    ),
  { config: { ...cfg, shell: "bash" } },
  30_000,
)

unixNoLLMServer(
  "shell commands can change directory after startup",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { directory: dir } = yield* TestInstance
        const { prompt, run, chat } = yield* boot()
        const parent = path.dirname(dir)
        const result = yield* prompt.shell({
          sessionID: chat.id,
          agent: "build",
          command: "cd .. && pwd",
        })

        expect(result.info.role).toBe("assistant")
        const tool = completedTool(result.parts)
        if (!tool) return

        expect(tool.state.output).toContain(parent)
        expect(tool.state.metadata.output).toContain(parent)
        yield* run.assertNotBusy(chat.id)
      }),
    ),
  { config: cfg },
)

unixNoLLMServer(
  "shell lists files from the project directory",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const { prompt, run, chat } = yield* boot()
      yield* writeText(path.join(dir, "README.md"), "# e2e\n")

      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "command ls",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.input.command).toBe("command ls")
      expect(tool.state.output).toContain("README.md")
      expect(tool.state.metadata.output).toContain("README.md")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell captures stderr from a failing command",
  () =>
    Effect.gen(function* () {
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "command -v __nonexistent_cmd_e2e__ || echo 'not found' >&2; exit 1",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.output).toContain("not found")
      expect(tool.state.metadata.output).toContain("not found")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell updates running metadata before process exit",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()

        const fiber = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: "printf first && sleep 0.2 && printf second" })
          .pipe(Effect.forkChild)

        yield* pollWithTimeout(
          Effect.gen(function* () {
            const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
            const taskMsg = msgs.find((item) => item.info.role === "assistant")
            const tool = taskMsg ? toolPart(taskMsg.parts) : undefined
            if (tool?.state.status === "running" && tool.state.metadata?.output.includes("first")) return true
          }),
          "timed out waiting for running shell metadata",
        )

        const exit = yield* Fiber.await(fiber)
        expect(Exit.isSuccess(exit)).toBe(true)
      }),
    ),
  { config: cfg },
  30_000,
)

it.instance(
  "loop waits while shell runs and starts after shell exits",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.text("after-shell")

      const sh = yield* prompt
        .shell({ sessionID: chat.id, agent: "build", command: "sleep 0.2" })
        .pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const loop = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      expect(yield* llm.calls).toBe(0)

      yield* Fiber.await(sh)
      const exit = yield* Fiber.await(loop)

      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        expect(exit.value.info.role).toBe("assistant")
        expect(exit.value.parts.some((part) => part.type === "text" && part.text === "after-shell")).toBe(true)
      }
      expect(yield* llm.calls).toBe(1)
    }),
  { git: true },
  30_000,
)

it.instance(
  "shell completion resumes queued loop callers",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.text("done")

      const sh = yield* prompt
        .shell({ sessionID: chat.id, agent: "build", command: "sleep 0.2" })
        .pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const a = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      const b = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      expect(yield* llm.calls).toBe(0)

      yield* Fiber.await(sh)
      const [ea, eb] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])

      expect(Exit.isSuccess(ea)).toBe(true)
      expect(Exit.isSuccess(eb)).toBe(true)
      if (Exit.isSuccess(ea) && Exit.isSuccess(eb)) {
        expect(ea.value.info.id).toBe(eb.value.info.id)
        expect(ea.value.info.role).toBe("assistant")
      }
      expect(yield* llm.calls).toBe(1)
    }),
  { git: true },
  30_000,
)

unix(
  "command ! expansion uses configured shell over env shell",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        if (!(yield* hasBash)) return
        const { llm } = yield* useServerConfig((url) => ({
          ...providerCfg(url),
          shell: "bash",
          command: {
            probe: {
              template: "Probe: !`[[ 1 -eq 1 ]] && printf configured`",
            },
          },
        }))

        const { prompt, chat } = yield* boot()
        yield* llm.text("done")

        const result = yield* prompt.command({
          sessionID: chat.id,
          command: "probe",
          arguments: "",
        })

        expect(result.info.role).toBe("assistant")
        const inputs = yield* llm.inputs
        expect(JSON.stringify(inputs.at(-1)?.messages)).toContain("configured")
      }),
    ),
  30_000,
)

unixNoLLMServer(
  "cancel interrupts shell and resolves cleanly",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, run, chat } = yield* boot()
        const { directory: dir } = yield* TestInstance
        const afs = yield* FSUtil.Service
        const ready = path.join(dir, ".shell-ready")

        const sh = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: ": > '.shell-ready'; sleep 30" })
          .pipe(Effect.forkChild)
        yield* pollWithTimeout(
          afs.existsSafe(ready).pipe(Effect.map((exists) => (exists ? (true as const) : undefined))),
          "shell never created readiness marker",
        )

        yield* prompt.cancel(chat.id)

        const status = yield* SessionStatus.Service
        expect((yield* status.get(chat.id)).type).toBe("idle")
        const busy = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
        expect(Exit.isSuccess(busy)).toBe(true)

        const exit = yield* Fiber.await(sh)
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          expect(exit.value.info.role).toBe("assistant")
          const tool = completedTool(exit.value.parts)
          if (tool) {
            expect(tool.state.output).toContain("User aborted the command")
          }
        }
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

unixNoLLMServer(
  "cancel persists aborted shell result when shell ignores TERM",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()
        const { directory: dir } = yield* TestInstance
        const afs = yield* FSUtil.Service
        const ready = path.join(dir, ".trap-ready")

        const sh = yield* prompt
          .shell({
            sessionID: chat.id,
            agent: "build",
            // Touch marker AFTER trap installs so the test waits for the actual
            // ignore-TERM state before cancelling; otherwise SIGTERM can arrive
            // before `trap` runs and the escalation path is never exercised.
            command: `trap '' TERM; touch "${ready}"; sleep 30`,
          })
          .pipe(Effect.forkChild)

        yield* Effect.gen(function* () {
          while (!(yield* afs.existsSafe(ready))) {
            yield* Effect.sleep(Duration.millis(10))
          }
        }).pipe(Effect.timeout(Duration.seconds(5)))

        yield* prompt.cancel(chat.id)

        const exit = yield* Fiber.await(sh)
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          expect(exit.value.info.role).toBe("assistant")
          const tool = completedTool(exit.value.parts)
          if (tool) {
            expect(tool.state.output).toContain("User aborted the command")
          }
        }
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

unix(
  "cancel finalizes interrupted bash tool output through normal truncation",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Interrupted bash truncation",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "run bash" }],
      })

      yield* llm.tool("bash", {
        command:
          'i=0; while [ "$i" -lt 4000 ]; do printf "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx %05d\\n" "$i"; i=$((i + 1)); done; printf truncation-ready; sleep 30',
        timeout: 30_000,
        workdir: path.resolve(dir),
      })

      const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const assistant = msgs.findLast((item) => item.info.role === "assistant")
          const tool = assistant ? toolPart(assistant.parts) : undefined
          if (tool?.state.status === "running" && tool.state.metadata?.output.includes("truncation-ready")) return true
        }),
        "timed out waiting for truncated shell output",
      )
      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(run)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isFailure(exit)) return

      const tool = completedTool(exit.value.parts)
      if (!tool) return

      expect(tool.state.metadata.truncated).toBe(true)
      expect(typeof tool.state.metadata.outputPath).toBe("string")
      expect(tool.state.output).toMatch(/\.\.\.output truncated\.\.\./)
      expect(tool.state.output).toMatch(/Full output saved to:\s+\S+/)
      expect(tool.state.output).not.toContain("Tool execution aborted")
    }),
  { git: true },
  30_000,
)

unixNoLLMServer(
  "cancel interrupts loop queued behind shell",
  () =>
    Effect.gen(function* () {
      const { prompt, chat } = yield* boot()

      const sh = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "sleep 30" }).pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const loop = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(loop)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        const tool = completedTool(exit.value.parts)
        expect(tool?.state.output).toContain("User aborted the command")
      }

      yield* Fiber.await(sh)
    }),
  { git: true, config: cfg },
  30_000,
)

unixNoLLMServer(
  "shell rejects when another shell is already running",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()

        const a = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: "sleep 30" })
          .pipe(Effect.forkChild)
        yield* waitForBusy(chat.id)

        const exit = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "echo hi" }).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
        }

        yield* prompt.cancel(chat.id)
        yield* Fiber.await(a)
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

// Abort signal propagation tests for inline tool execution

function hangUntilAborted(tool: { execute: (...args: any[]) => any }) {
  return Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()
    const aborted = yield* Deferred.make<void>()
    const original = tool.execute
    tool.execute = (_args: any, ctx: any) => {
      ctx.abort.addEventListener("abort", () => succeedVoid(aborted), { once: true })
      if (ctx.abort.aborted) succeedVoid(aborted)
      succeedVoid(ready)
      return Effect.callback<never>(() => Effect.sync(() => succeedVoid(aborted)))
    }
    const restore = Effect.addFinalizer(() => Effect.sync(() => void (tool.execute = original)))
    return { ready, aborted, restore }
  })
}

noLLMServer.instance(
  "interrupt propagates abort signal to read tool via file part (text/plain)",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const registry = yield* ToolRegistry.Service
      const { read } = yield* registry.named()
      const { ready, restore } = yield* hangUntilAborted(read)
      yield* restore

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Abort Test" })

      const testFile = path.join(dir, "test.txt")
      yield* writeText(testFile, "hello world")

      const fiber = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "build",
          parts: [
            { type: "text", text: "read this" },
            { type: "file", url: `file://${testFile}`, filename: "test.txt", mime: "text/plain" },
          ],
        })
        .pipe(Effect.forkChild)

      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for read tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  { config: cfg },
  30_000,
)

noLLMServer.instance(
  "interrupt propagates abort signal to read tool via file part (directory)",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const registry = yield* ToolRegistry.Service
      const { read } = yield* registry.named()
      const { ready, restore } = yield* hangUntilAborted(read)
      yield* restore

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Abort Test" })

      const fiber = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "build",
          parts: [
            { type: "text", text: "read this" },
            { type: "file", url: `file://${dir}`, filename: "dir", mime: "application/x-directory" },
          ],
        })
        .pipe(Effect.forkChild)

      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for read tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  { config: cfg },
  30_000,
)

// Missing file handling

noLLMServer.instance(
  "does not fail the prompt when a file part is missing",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const missing = path.join(dir, "does-not-exist.ts")
      const msg = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [
          { type: "text", text: "please review @does-not-exist.ts" },
          {
            type: "file",
            mime: "text/plain",
            url: `file://${missing}`,
            filename: "does-not-exist.ts",
          },
        ],
      })

      if (msg.info.role !== "user") throw new Error("expected user message")
      const hasFailure = msg.parts.some(
        (part) => part.type === "text" && part.synthetic && part.text.includes("Read tool failed to read"),
      )
      expect(hasFailure).toBe(true)

      yield* sessions.remove(session.id)
    }),
  { config: cfg },
)

noLLMServer.instance(
  "keeps stored part order stable when file resolution is async",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const missing = path.join(dir, "still-missing.ts")
      const msg = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [
          {
            type: "file",
            mime: "text/plain",
            url: `file://${missing}`,
            filename: "still-missing.ts",
          },
          { type: "text", text: "after-file" },
        ],
      })

      if (msg.info.role !== "user") throw new Error("expected user message")

      const stored = yield* MessageV2.get({
        sessionID: session.id,
        messageID: msg.info.id,
      })
      const text = stored.parts.filter((part) => part.type === "text").map((part) => part.text)

      expect(text[0]?.startsWith("Called the Read tool with the following input:")).toBe(true)
      expect(text[1]?.includes("Read tool failed to read")).toBe(true)
      expect(text[2]).toBe("after-file")

      yield* sessions.remove(session.id)
    }),
  { config: cfg },
)

// Special characters in filenames

noLLMServer.instance(
  "handles filenames with # character",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      yield* writeText(path.join(dir, "file#name.txt"), "special content\n")

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const parts = yield* prompt.resolvePromptParts("Read @file#name.txt")
      const fileParts = parts.filter((part) => part.type === "file")

      expect(fileParts.length).toBe(1)
      expect(fileParts[0].filename).toBe("file#name.txt")
      expect(fileParts[0].url).toContain("%23")

      const decodedPath = fileURLToPath(fileParts[0].url)
      expect(decodedPath).toBe(path.join(dir, "file#name.txt"))

      const message = yield* prompt.prompt({
        sessionID: session.id,
        parts,
        noReply: true,
      })
      const stored = yield* MessageV2.get({ sessionID: session.id, messageID: message.info.id })
      const textParts = stored.parts.filter((part) => part.type === "text")
      const hasContent = textParts.some((part) => part.text.includes("special content"))
      expect(hasContent).toBe(true)

      yield* sessions.remove(session.id)
    }),
  { git: true, config: cfg },
)

// Regression: empty assistant turn loop

it.instance("does not loop empty assistant turns for a simple reply", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Prompt regression" })

    yield* llm.text("packages/stodex/src/session/processor.ts")

    const result = yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      parts: [{ type: "text", text: "Where is SessionProcessor?" }],
    })

    expect(result.info.role).toBe("assistant")
    expect(result.parts.some((part) => part.type === "text" && part.text.includes("processor.ts"))).toBe(true)

    const msgs = yield* sessions.messages({ sessionID: session.id })
    expect(msgs.filter((msg) => msg.info.role === "assistant")).toHaveLength(1)
    expect(yield* llm.calls).toBe(1)
  }),
)

it.instance("records aborted errors when prompt is cancelled mid-stream", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Prompt cancel regression" })

    yield* llm.hang

    const fiber = yield* prompt
      .prompt({
        sessionID: session.id,
        agent: "build",
        parts: [{ type: "text", text: "Cancel me" }],
      })
      .pipe(Effect.forkChild)

    yield* llm.wait(1)
    yield* waitForBusy(session.id)
    yield* prompt.cancel(session.id)

    const exit = yield* Fiber.await(fiber)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (Exit.isSuccess(exit)) {
      expect(exit.value.info.role).toBe("assistant")
      if (exit.value.info.role === "assistant") {
        expect(exit.value.info.error?.name).toBe("MessageAbortedError")
      }
    }

    const msgs = yield* sessions.messages({ sessionID: session.id })
    const last = msgs.findLast((msg) => msg.info.role === "assistant")
    expect(last?.info.role).toBe("assistant")
    if (last?.info.role === "assistant") {
      expect(last.info.error?.name).toBe("MessageAbortedError")
    }
  }),
)

// Agent variant

noLLMServer.instance(
  "applies agent variant only when using agent model",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const otherSession = yield* sessions.create({})
      const session = yield* sessions.create({})

      const other = yield* prompt.prompt({
        sessionID: otherSession.id,
        agent: "general",
        model: { providerID: ProviderV2.ID.make("stodex"), modelID: ModelV2.ID.make("kimi-k2.5-free") },
        noReply: true,
        parts: [{ type: "text", text: "hello" }],
      })
      if (other.info.role !== "user") throw new Error("expected user message")
      expect(other.info.model.variant).toBeUndefined()

      const match = yield* prompt.prompt({
        sessionID: session.id,
        agent: "general",
        noReply: true,
        parts: [{ type: "text", text: "hello again" }],
      })
      if (match.info.role !== "user") throw new Error("expected user message")
      expect(match.info.model).toEqual({
        providerID: ProviderV2.ID.make("test"),
        modelID: ModelV2.ID.make("test-model"),
        variant: "xhigh",
      })
      expect(match.info.model.variant).toBe("xhigh")

      const override = yield* prompt.prompt({
        sessionID: session.id,
        agent: "general",
        noReply: true,
        variant: "high",
        parts: [{ type: "text", text: "hello third" }],
      })
      if (override.info.role !== "user") throw new Error("expected user message")
      expect(override.info.model.variant).toBe("high")

      yield* sessions.remove(otherSession.id)
      yield* sessions.remove(session.id)
    }),
  {
    config: {
      ...cfg,
      provider: {
        ...cfg.provider,
        test: {
          ...cfg.provider.test,
          models: {
            "test-model": {
              ...cfg.provider.test.models["test-model"],
              variants: { xhigh: {}, high: {} },
            },
          },
        },
      },
      agent: {
        general: {
          model: "test/test-model",
          variant: "xhigh",
        },
      },
    },
  },
)

// Agent / command resolution errors

noLLMServer.instance(
  "unknown agent throws typed error",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .prompt({
          sessionID: session.id,
          agent: "nonexistent-agent-xyz",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(err).not.toBeInstanceOf(TypeError)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain('Agent not found: "nonexistent-agent-xyz"')
        }
      }
    }),
  30_000,
)

noLLMServer.instance(
  "unknown agent error includes available agent names",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .prompt({
          sessionID: session.id,
          agent: "nonexistent-agent-xyz",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain("general")
        }
      }
    }),
  30_000,
)

noLLMServer.instance(
  "unknown command throws typed error with available names",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .command({
          sessionID: session.id,
          command: "nonexistent-command-xyz",
          arguments: "",
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(err).not.toBeInstanceOf(TypeError)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain('Command not found: "nonexistent-command-xyz"')
          expect(err.data.message).toContain("init")
        }
      }
    }),
  30_000,
)
