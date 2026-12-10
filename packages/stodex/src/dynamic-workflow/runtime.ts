import { jianyingNodeTools } from "@stodex-ai/core/dynamic-workflow/permission"
import type {
  AgentAdapter,
  AgentRunParams,
  AgentRunResult,
  AgentRunMetadata,
  WorkflowInput,
  WorkflowPorts,
  WorkflowRunResult,
} from "@stodex-ai/workflow-engine"
import { AgentAdapterRegistry } from "@stodex-ai/workflow-engine/agent-adapter"
import { WorkflowAbortedError } from "@stodex-ai/workflow-engine/errors"
import { createFileJournalStore } from "@stodex-ai/workflow-engine/journal"
import { WORKFLOW_DIR_NAME, resolveNamedWorkflow } from "@stodex-ai/workflow-engine/named"
import { containsPath, requireWorkflowRunId } from "@stodex-ai/workflow-engine/paths"
import { createHostHandle, unwrapHostHandle } from "@stodex-ai/workflow-engine/ports"
import { ulid } from "ulid"
import path from "node:path"
import { mkdir, realpath } from "node:fs/promises"
import { Effect, Schema } from "effect"
import type { Shape } from "@/effect/bridge"
import type { Session } from "@/session/session"
import type { TaskTool } from "@/tool/task"
import type { Tool } from "@/tool/tool"
import type { Workbench } from "@stodex-ai/schema/workbench"
import type { WorkflowMediaTool } from "@/workbench/workflow-generation"
import type { CanvasAdmission } from "@/workbench/launch"
import type { DynamicWorkflowProgressBus, DynamicWorkflowRunProgress } from "./progress"
import { getDynamicWorkflowState, listDynamicWorkflowNames } from "./state"
import {
  dynamicWorkflowRunsDirectory,
  persistDynamicWorkflowRuns,
  readDynamicWorkflowRun,
  writeDynamicWorkflowRun,
} from "./persistence"
import { resolveDynamicWorkflowAgent } from "./agent"
import { installDynamicWorkflowNotifications } from "./notifications"
import { createWorkflowControls } from "./controls"
import { workflowSaveDirectory } from "./save"

type TaskDefinition = Tool.InferDef<typeof TaskTool>
type WorkflowTask = {
  execute: (
    params: Parameters<TaskDefinition["execute"]>[0],
    context: Tool.Context,
  ) => Effect.Effect<{
    title: string
    metadata: Record<string, unknown>
    output: string
    structured?: unknown
    structuredExpected?: boolean
    error?: string
    errorReason?: "worktree-failed" | "runagent-threw"
    usage?: { outputTokens: number; tokenCount?: number; toolCount: number; model?: string; sessionId?: string }
  }>
}

export type DynamicWorkflowHost = {
  task: WorkflowTask
  bridge: Shape
  context: Tool.Context
  sessions: Session.Interface
  interactive: boolean
  canvasConversationID?: string
  canvasAdmission?: CanvasAdmission
  authorizeHttp?: (request: { runId: string; method: string; url: string }, signal: AbortSignal) => Promise<void>
  callMedia?: WorkflowMediaTool
  readMedia?: (file: Workbench.MediaReference, remaining: number, signal: AbortSignal) => Promise<string>
  verifyMedia?: (file: Workbench.MediaReference) => Promise<Workbench.MediaReference>
  filmDelivery?: (run: string, spec: Workbench.FilmDelivery, signal: AbortSignal, sources: unknown) =>
    Promise<{ prompt: string; verify: (output: unknown) => Promise<object | void> }>
  publishUpdated: (runId: string) => void
  notifyFinished: (run: DynamicWorkflowRunProgress, message: string) => void
}

type RunBinding = {
  host: DynamicWorkflowHost
  canvas?: Workbench.RunOrigin
  started: boolean
  controller: AbortController
  agentControllers: Map<number, AbortController>
  controls: ReturnType<typeof createWorkflowControls>
}

export type DynamicWorkflowControl =
  | { action: "kill"; runId: string }
  | { action: "kill_agent"; runId: string; agentId: number }
  | { action: "restart_agent"; runId: string; agentId: number }
  | { action: "pause" | "resume"; runId: string }

export type DynamicWorkflowRuntime = {
  prepare(input: WorkflowInput): Promise<PreparedDynamicWorkflow>
  launch(input: PreparedDynamicWorkflow, host: DynamicWorkflowHost): Promise<{ runId: string; scriptPath?: string }>
  relaunch(
    input: { runId: string; sessionID: string; mode: "resume" | "rerun" },
    execute: (input: WorkflowInput, visual: boolean) => Promise<{ runId: string }>,
  ): Promise<{ runId: string }>
  listRuns(): Promise<DynamicWorkflowRunProgress[]>
  getRun(runId: string): Promise<DynamicWorkflowRunProgress | undefined>
  listNamed(): Promise<string[]>
  control(input: DynamicWorkflowControl, sessionID?: string): { ok: boolean; reason?: string }
  subscribe(listener: () => void): () => void
}

export type PreparedDynamicWorkflow = {
  input: WorkflowInput
  script: string
  workflowName: string
  description?: string
  workflowID: string
  workflowFile?: string
  sourceHash: string
  capabilityHash: string
  grantKey: string
}


const runtimes = new Map<string, DynamicWorkflowRuntime>()

export function getDynamicWorkflowRuntime(directory: string): DynamicWorkflowRuntime {
  const root = path.resolve(directory)
  const existing = runtimes.get(root)
  if (existing) return existing
  const created = makeDynamicWorkflowRuntime(root)
  runtimes.set(root, created)
  return created
}

function makeDynamicWorkflowRuntime(directory: string): DynamicWorkflowRuntime {
  const state = getDynamicWorkflowState(directory)
  const { bus, store, loaded } = state
  const bindings = new Map<string, RunBinding>()
  const relaunching = new Set<string>()
  const adapters = new AgentAdapterRegistry().register(controlledAdapter(bindings, bus)).default("stodex-task")

  bus.subscribe((event) => {
    const run = store.get(event.runId)
    const binding = bindings.get(event.runId)
    if (!run || !binding) return
    run.hostSessionID = binding.host.context.sessionID
    if (binding.canvas) run.canvas = binding.canvas
  })
  persistDynamicWorkflowRuns(directory, bus, store, (runId) => bindings.has(runId))
  bus.subscribe((event) => bindings.get(event.runId)?.host.publishUpdated(event.runId))
  installDynamicWorkflowNotifications(store, (run, message) =>
    bindings.get(run.runId)?.host.notifyFinished(run, message),
  )

  const finish = (runId: string) => {
    const binding = bindings.get(runId)
    if (!binding) return
    binding.controller.abort()
    binding.agentControllers.forEach((controller) => controller.abort())
    binding.agentControllers.clear()
    bindings.delete(runId)
  }

  const ports: WorkflowPorts = {
    agentAdapterRegistry: adapters,
    agentRunner: {
      runAgentToResult: () => Promise.reject(new Error("Dynamic workflow adapter is not configured")),
    },
    progressEmitter: {
      emit(event) {
        const binding = bindings.get(event.runId)
        if (event.type === "run_started" && binding) binding.started = true
        bus.emit(event)
        // Resume may read its journal after launch returns. Preserve a pause requested during that startup.
        if (event.type === "run_started" && bindings.get(event.runId)?.controls.paused)
          bus.emit({ type: "run_paused", runId: event.runId, paused: true })
      },
    },
    taskRegistrar: {
      register(options, handle) {
        const host = readHost(handle)
        const runId = options.runId ?? `wfr_${ulid().toLowerCase()}`
        if (bindings.has(runId)) throw new Error(`Dynamic workflow ${runId} is already running`)
        const controller = new AbortController()
        bindings.set(runId, {
          host,
          started: false,
          controller,
          agentControllers: new Map(),
          controls: createWorkflowControls(),
        })
        return { runId, signal: controller.signal }
      },
      complete(runId) {
        finish(runId)
      },
      fail(runId) {
        finish(runId)
      },
      kill(runId) {
        finish(runId)
      },
      registerAgentAbort(runId, agentId, controller) {
        bindings.get(runId)?.agentControllers.set(agentId, controller)
      },
      unregisterAgentAbort(runId, agentId) {
        bindings.get(runId)?.agentControllers.delete(agentId)
      },
      killAgent(runId, agentId) {
        const controller = bindings.get(runId)?.agentControllers.get(agentId)
        if (!controller) return false
        bindings.get(runId)?.controls.actions.set(agentId, "stop")
        controller.abort()
        return true
      },
      pendingAction: () => null,
      waitUntilResumed: async (runId, signal) => {
        await bindings.get(runId)?.controls.wait(signal)
      },
    },
    journalStore: createFileJournalStore(dynamicWorkflowRunsDirectory(directory)),
    permissionGate: { isAborted: () => false },
    logger: { debug() {}, warn() {}, event() {} },
    hostFactory: () => {
      throw new Error("Dynamic workflows construct their host at the Stodex tool boundary")
    },
  }

  async function prepare(input: WorkflowInput): Promise<PreparedDynamicWorkflow> {
    const { parseScript } = await import("@stodex-ai/workflow-engine")
    const source = await resolveSource(directory, input)
    const parsed = parseScript(source.script)
    const sourceHash = hash(source.script)
    const workflowID = input.name ?? input.scriptPath ?? `inline:${sourceHash.slice(0, 16)}`
    const capabilityHash = hash(
      JSON.stringify({
        requiredCapabilities: parsed.meta?.requiredCapabilities ?? null,
        maxConcurrency: input.maxConcurrency ?? 3,
      }),
    )
    return {
      input,
      script: source.script,
      workflowName: parsed.meta?.name ?? input.name ?? input.title ?? source.workflowName,
      description: input.description ?? parsed.meta?.description,
      workflowID,
      ...(source.workflowFile ? { workflowFile: source.workflowFile } : {}),
      sourceHash,
      capabilityHash,
      grantKey: `dynamic:${hash(JSON.stringify({ kind: "dynamic", workflowID, sourceHash, capabilityHash }))}`,
    }
  }

  async function launch(prepared: PreparedDynamicWorkflow, host: DynamicWorkflowHost) {
    // Tool signals are provider-turn scoped and are aborted when that stream closes. A registered
    // workflow is background-owned, so sample cancellation before launch without subscribing the run to it.
    if (host.context.abort.aborted) throw new WorkflowAbortedError()
    const input = prepared.input
    if (input.resumeFromRunId) requireWorkflowRunId(input.resumeFromRunId)
    const handle = createHostHandle(host)
    const registered = ports.taskRegistrar.register(
      {
        workflowName: prepared.workflowName,
        workflowFile: prepared.workflowFile,
        summary: prepared.description,
        toolUseId: host.context.callID,
        runId: input.resumeFromRunId ?? host.canvasAdmission?.runId,
      },
      handle,
    )
    try {
      const { persistInlineScript, runWorkflow } = await import("@stodex-ai/workflow-engine")
      if (input.resumeFromRunId) {
        await loaded
        const previous = store.get(input.resumeFromRunId) ?? await readDynamicWorkflowRun(directory, input.resumeFromRunId)
        if (!previous) throw new Error("Workflow was not found in this session")
        if (previous.hostSessionID !== host.context.sessionID)
          throw new Error("Workflow belongs to another session")
      }
      const previousSourceHash = input.resumeFromRunId ? await readSourceHash(directory, registered.runId) : undefined
      const scriptPath = await persistInlineScript(prepared.script, registered.runId, directory)
      await writeSourceHash(directory, registered.runId, prepared.sourceHash)
      await Bun.write(path.join(dynamicWorkflowRunsDirectory(directory), registered.runId, "launch.json"), JSON.stringify({
        args: input.args,
        maxConcurrency: input.maxConcurrency,
        description: prepared.description,
        title: prepared.workflowName,
        visual: Boolean(host.authorizeHttp),
      }))
      const authorizeHttp = host.authorizeHttp
      if (authorizeHttp) {
        const binding = bindings.get(registered.runId)
        const { canvasRunOrigin } = await import("@/workbench/workflow")
        const origin = canvasRunOrigin(prepared.script)
        if (binding && origin) binding.canvas = { ...origin, conversationID: host.canvasConversationID ?? host.context.sessionID }
      }
      const http = authorizeHttp
        ? (await import("@/workbench/http")).makeWorkflowHttp({
            directory: path.join(dynamicWorkflowRunsDirectory(directory), registered.runId),
            authorize: (method, url, signal) => authorizeHttp({ runId: registered.runId, method, url }, signal),
          })
        : undefined
      const media = host.callMedia && authorizeHttp
        ? (await import("@/workbench/workflow-generation")).makeWorkflowGeneration({
            project: directory, directory: path.join(dynamicWorkflowRunsDirectory(directory), registered.runId),
            runId: registered.runId, call: host.callMedia,
          }) : undefined
      if (host.canvasAdmission) {
        await loaded
        const binding = bindings.get(registered.runId)
        if (!binding?.canvas) throw new Error("Canvas launch admission requires a compiled canvas")
        const now = Date.now()
        await writeDynamicWorkflowRun(directory, {
          runId: registered.runId, hostSessionID: host.context.sessionID, canvas: binding.canvas,
          workflowName: prepared.workflowName, description: prepared.description, status: "running",
          phases: [], declaredPhases: [], currentPhase: null, agents: [], agentCount: 0, startedAt: now, updatedAt: now,
        })
        await host.canvasAdmission.accept()
      }
      void runWorkflow({
        script: prepared.script,
        args: normalizeArgs(input.args),
        runId: registered.runId,
        workflowName: prepared.workflowName,
        description: prepared.description,
        ports,
        host: handle,
        signal: registered.signal,
        cwd: directory,
        // Workflow tasks have no automatic cumulative token cap. Explicit node
        // budgets remain opt-in; cancellation and provider limits are unchanged.
        budgetTotal: null,
        maxConcurrency: input.maxConcurrency,
        resume: input.resumeFromRunId !== undefined,
        scriptChanged: input.resumeFromRunId !== undefined && previousSourceHash !== prepared.sourceHash,
        http,
        media,
      })
        .then((result) => completeRun(ports, registered.runId, result))
        .catch((error) => {
          const message = error instanceof Error ? error.message : String(error)
          const run = store.get(registered.runId)
          if (!run)
            bus.emit({
              type: "run_started",
              runId: registered.runId,
              workflowName: prepared.workflowName,
              meta: prepared.description
                ? { name: prepared.workflowName, description: prepared.description }
                : null,
            })
          if (!run || run.status === "running")
            bus.emit({ type: "run_done", runId: registered.runId, status: "failed", error: message })
          ports.taskRegistrar.fail(registered.runId, message)
        })
      return { runId: registered.runId, scriptPath }
    } catch (error) {
      finish(registered.runId)
      throw error
    }
  }

  return {
    prepare,
    launch,
    async relaunch(input, execute) {
      requireWorkflowRunId(input.runId)
      if (relaunching.has(input.runId)) throw new Error("Workflow launch is already pending")
      relaunching.add(input.runId)
      try {
        await loaded
        const run = store.get(input.runId) ?? await readDynamicWorkflowRun(directory, input.runId)
        if (!run || run.hostSessionID !== input.sessionID) throw new Error("Workflow was not found in this session")
        if (bindings.has(input.runId) || run.status === "running") throw new Error("Workflow is still running")
        const launchFile = Bun.file(path.join(dynamicWorkflowRunsDirectory(directory), input.runId, "launch.json"))
        const options = await launchFile.exists()
          ? Schema.decodeUnknownSync(Schema.Struct({
              args: Schema.optional(Schema.Unknown),
              maxConcurrency: Schema.optional(Schema.Number),
              description: Schema.optional(Schema.String),
              title: Schema.optional(Schema.String),
              visual: Schema.optional(Schema.Boolean),
            }))(await launchFile.json())
          : { title: run.workflowName, description: run.description }
        return await execute({
          args: options.args,
          maxConcurrency: options.maxConcurrency,
          description: options.description,
          title: options.title,
          scriptPath: path.join(dynamicWorkflowRunsDirectory(directory), input.runId, "script.js"),
          ...(input.mode === "resume" ? { resumeFromRunId: input.runId } : {}),
        }, options.visual === true)
      } finally {
        relaunching.delete(input.runId)
      }
    },
    listRuns: state.listRuns,
    async getRun(runId) {
      await loaded
      return store.get(runId) ?? (await readDynamicWorkflowRun(directory, runId))
    },
    listNamed: () => listDynamicWorkflowNames(directory),
    control(input, sessionID) {
      const binding = bindings.get(input.runId)
      if (!binding) return { ok: false, reason: "Dynamic workflow is not running" }
      if (sessionID !== undefined && binding.host.context.sessionID !== sessionID)
        return { ok: false, reason: "Workflow belongs to another session" }
      if (binding.controller.signal.aborted) return { ok: false, reason: "Dynamic workflow is stopping" }
      if (input.action === "pause" || input.action === "resume") {
        const paused = input.action === "pause"
        binding.controls.setPaused(paused)
        // Startup controls must not create or mutate the old progress record before ownership validation.
        // run_started publishes the retained pause once the verified run actually starts.
        if (binding.started) bus.emit({ type: "run_paused", runId: input.runId, paused })
        return { ok: true }
      }
      if (input.action === "restart_agent") {
        const controller = binding.agentControllers.get(input.agentId)
        if (!controller || controller.signal.aborted) return { ok: false, reason: "Agent is no longer running" }
        binding.controls.actions.set(input.agentId, "restart")
        controller.abort()
        return { ok: true }
      }
      if (input.action === "kill_agent") {
        const ok = ports.taskRegistrar.killAgent?.(input.runId, input.agentId) ?? false
        return ok ? { ok } : { ok, reason: "Agent is no longer running" }
      }
      binding.controller.abort()
      binding.agentControllers.forEach((controller) => controller.abort())
      return { ok: true }
    },
    subscribe: store.subscribe,
  }
}

function controlledAdapter(
  bindings: Map<string, RunBinding>,
  bus: DynamicWorkflowProgressBus,
): AgentAdapter {
  const adapter = makeStodexAdapter()
  return {
    ...adapter,
    async run(params, context) {
      const binding = bindings.get(context.runId)
      const usage = { outputTokens: 0, tokenCount: 0, toolCount: 0 }
      const metadata: AgentRunMetadata = {}
      while (true) {
        // A restarted Agent can be waiting behind pause with no provider call. Keep it individually stoppable.
        const waiting = new AbortController()
        const abortWait = () => waiting.abort()
        context.signal.addEventListener("abort", abortWait, { once: true })
        if (context.signal.aborted) waiting.abort()
        context.registerAgentAbort?.(context.agentId, waiting)
        try {
          await binding?.controls.wait(waiting.signal)
          if (waiting.signal.aborted) throw new WorkflowAbortedError()
        } catch (error) {
          if (context.signal.aborted) {
            // Restart clears the visible child before its replacement exists; cancellation retains the last actual child.
            if (metadata.tokenCount !== undefined)
              context.onProgress?.({
                ...metadata,
                tokenCount: metadata.tokenCount,
                toolCount: metadata.toolCount ?? usage.toolCount,
              })
            throw new WorkflowAbortedError(usage.outputTokens, metadata)
          }
          const action = binding?.controls.actions.get(context.agentId)
          binding?.controls.actions.delete(context.agentId)
          if (action === "restart") continue
          if (action === "stop")
            return {
              kind: "dead",
              reason: "stopped",
              detail: "Stopped by user",
              usage: { outputTokens: usage.outputTokens },
              ...metadata,
            }
          throw error
        } finally {
          context.signal.removeEventListener("abort", abortWait)
          context.unregisterAgentAbort?.(context.agentId)
        }
        if (context.signal.aborted) throw new WorkflowAbortedError(usage.outputTokens, metadata)
        const remaining = params.maxTokens === undefined ? undefined : params.maxTokens - usage.outputTokens
        if (remaining !== undefined && remaining <= 0) {
          return {
            kind: "dead",
            reason: "runagent-threw",
            detail: "Agent restart exhausted its token allowance",
            usage: { outputTokens: usage.outputTokens },
            ...metadata,
          }
        }
        const latest: { tokenCount?: number; toolCount: number } = { toolCount: 0 }
        let result: AgentRunResult
        try {
          result = await adapter.run(
            { ...params, maxTokens: remaining },
            {
              ...context,
              onProgress: (progress) => {
                latest.tokenCount = progress.tokenCount
                latest.toolCount = progress.toolCount
                const update = {
                  ...progress,
                  tokenCount: usage.tokenCount + progress.tokenCount,
                  toolCount: usage.toolCount + progress.toolCount,
                }
                Object.assign(metadata, agentMetadata(update))
                context.onProgress?.(update)
              },
            },
          )
        } catch (error) {
          if (error instanceof WorkflowAbortedError)
            throw new WorkflowAbortedError(usage.outputTokens + error.outputTokens, {
              ...metadata,
              ...agentMetadata(error.metadata ?? {}),
            })
          // A replacement can fail before returning a result; prior settled attempts still belong to this invocation.
          result = {
            kind: "dead",
            reason: "runagent-threw",
            detail: error instanceof Error ? error.message : String(error),
          }
        }
        usage.outputTokens += result.kind === "skipped" ? 0 : (result.usage?.outputTokens ?? 0)
        const measured = (result.kind === "skipped" ? undefined : result.tokenCount) ?? latest.tokenCount
        if (measured !== undefined) {
          usage.tokenCount += measured
          metadata.tokenCount = usage.tokenCount
        }
        usage.toolCount += (result.kind === "skipped" ? undefined : result.toolCount) ?? latest.toolCount
        if (result.kind !== "skipped")
          Object.assign(metadata, agentMetadata({
            ...result,
            tokenCount: metadata.tokenCount,
            toolCount: usage.toolCount || result.toolCount,
          }))
        const action = binding?.controls.actions.get(context.agentId)
        binding?.controls.actions.delete(context.agentId)
        if (context.signal.aborted) throw new WorkflowAbortedError(usage.outputTokens, metadata)
        if (action === "restart") {
          // The old adapter invocation has settled and unregistered its controller before replacement.
          bus.emit({
            type: "agent_started",
            runId: context.runId,
            agentId: context.agentId,
            label: params.label,
            phase: params.phase,
            agentType: params.agentType,
          })
          continue
        }
        if (action === "stop")
          return {
            kind: "dead",
            reason: "stopped",
            detail: "Stopped by user",
            usage: { outputTokens: usage.outputTokens },
            ...metadata,
          }
        return result.kind === "skipped"
          ? result
          : {
              ...result,
              ...metadata,
              usage: { outputTokens: usage.outputTokens },
            }
      }
    },
  }
}

function makeStodexAdapter(): AgentAdapter {
  return {
    id: "stodex-task",
    capabilities: { structuredOutput: true, tools: true },
    async run(params, context) {
      const { SessionID } = await import("@/session/schema")
      const host = readHost(context.host)
      const controller = new AbortController()
      // Keep the private contract in the journal key, and out of provider JSON Schema.
      const film = params.schema && "x-stodex-film-delivery" in params.schema
        ? params.schema["x-stodex-film-delivery"] : undefined
      const prepareFilm = async () => {
        if (film === undefined) return
        if (!host.filmDelivery) throw new Error("Film delivery requires a canvas workflow launch")
        const { Workbench } = await import("@stodex-ai/schema/workbench")
        return host.filmDelivery(context.runId, Schema.decodeUnknownSync(Workbench.FilmDelivery)(film), AbortSignal.any([controller.signal, context.signal]),
          params.schema && "x-stodex-film-sources" in params.schema ? params.schema["x-stodex-film-sources"] : undefined)
      }
      context.signal.throwIfAborted()
      const delivery = await prepareFilm()
      context.signal.throwIfAborted()
      if (delivery && params.schema) params = { ...params,
        prompt: params.prompt + "\n\n" + delivery.prompt,
        schema: Object.fromEntries(Object.entries(params.schema).filter(([key]) => key !== "x-stodex-film-delivery" && key !== "x-stodex-film-sources")),
      }
      const abort = () => controller.abort()
      if (context.signal.aborted) controller.abort()
      context.signal.addEventListener("abort", abort, { once: true })
      context.registerAgentAbort?.(context.agentId, controller)
      const prompt = params.schema
        ? [
            params.prompt,
            "",
            "Provide the final result using StructuredOutput when available; otherwise return exactly one complete JSON object, with no surrounding prose. The result must satisfy this JSON Schema:",
            JSON.stringify(params.schema),
          ].join("\n")
        : params.prompt
      const result = await host.bridge
        .promise(
          host.task.execute(
            {
              description: params.label ?? `Workflow agent ${context.agentId + 1}`,
              prompt,
              subagent_type: resolveDynamicWorkflowAgent(params.agentType),
              background: false,
            },
            {
              ...host.context,
              abort: controller.signal,
              metadata: () => Effect.void,
              extra: {
                ...host.context.extra,
                bypassAgentCheck: true,
                dynamicWorkflow: true,
                dynamicWorkflowID: context.runId,
                dynamicWorkflowAgentID: context.agentId,
                dynamicWorkflowAttemptID: ulid(),
                dynamicWorkflowHostSessionID: host.context.sessionID,
                dynamicWorkflowInteractive: host.interactive,
                dynamicWorkflowModel: params.model,
                dynamicWorkflowEffort: params.effort,
                dynamicWorkflowSystem: params.systemPrompt,
                dynamicWorkflowImages: params.images ? await workflowImages(params.images, host.readMedia, controller.signal) : undefined,
                dynamicWorkflowSampling: params.sampling,
                dynamicWorkflowSchema: params.schema,
                dynamicWorkflowFilmDelivery: !!delivery,
                dynamicWorkflowIsolation: params.isolation,
                dynamicWorkflowMaxTokens: params.maxTokens,
                dynamicWorkflowAllowedTools: delivery ? jianyingNodeTools(normalizeAllowedTools(params.allowedTools)) : normalizeAllowedTools(params.allowedTools),
              },
            },
          ),
        )
        .then(
          async (taskResult) => {
            if (taskResult.usage) {
              if (taskResult.usage.tokenCount !== undefined)
                context.onProgress?.({ ...taskResult.usage, tokenCount: taskResult.usage.tokenCount })
              if (taskResult.error)
                return {
                  kind: "dead" as const,
                  reason: taskResult.errorReason ?? "runagent-threw" as const,
                  detail: taskResult.error,
                  usage: { outputTokens: taskResult.usage.outputTokens },
                  ...agentMetadata(taskResult.usage),
                }
              return agentResult(params, taskText(taskResult.output), taskResult.usage, {
                value: taskResult.structured, required: taskResult.structuredExpected, verifyMedia: host.verifyMedia, verifyFilm: delivery?.verify,
              })
            }
            const sessionId =
              typeof taskResult.metadata.sessionId === "string" ? taskResult.metadata.sessionId : undefined
            const messages = sessionId
              ? await host.bridge.promise(host.sessions.messages({ sessionID: SessionID.make(sessionId) }))
              : []
            const assistants = messages.filter((message) => {
              if (message.info.role !== "assistant") return false
              const known = "usageKnown" in message.info ? message.info.usageKnown : undefined
              if (known === true) return true
              if (known === false) return false
              return message.info.tokens.input + message.info.tokens.output + message.info.tokens.reasoning +
                message.info.tokens.cache.read + message.info.tokens.cache.write > 0
            })
            const tools = messages.flatMap((message) => message.parts).filter((part) => part.type === "tool")
            if (delivery) {
              const { usedJianyingEditor } = await import("@/workbench/film-delivery")
              const verified = usedJianyingEditor(tools.flatMap(part => part.state.status === "completed" ? [{
                name: part.tool, state: { status: part.state.status, input: part.state.input, content: [{ type: "text", text: part.state.output }] },
              }] : []))
              if (!verified) return { kind: "dead" as const, reason: "runagent-threw" as const, detail: "No confirmed Jianying-only editor interaction was recorded." }
            }
            const session = sessionId
              ? await host.bridge.promise(host.sessions.get(SessionID.make(sessionId)))
              : undefined
            const tokens = session?.tokens
            const outputTokens = tokens ? tokens.output + tokens.reasoning : 0
            const last = assistants.at(-1)
            const tokenCount = last?.info.role === "assistant"
              ? last.info.tokens.input + last.info.tokens.output + last.info.tokens.reasoning +
                last.info.tokens.cache.read + last.info.tokens.cache.write
              : undefined
            const model = last?.info.role === "assistant" ? `${last.info.providerID}/${last.info.modelID}` : undefined
            if (tokenCount !== undefined) context.onProgress?.({ tokenCount, toolCount: tools.length, model, sessionId })
            return agentResult(params, taskText(taskResult.output), {
              outputTokens,
              tokenCount,
              toolCount: tools.length,
              model,
              sessionId,
            }, { value: taskResult.structured, required: taskResult.structuredExpected, verifyMedia: host.verifyMedia, verifyFilm: delivery?.verify })
          },
          (error): AgentRunResult => {
            if (context.signal.aborted) throw new WorkflowAbortedError()
            if (controller.signal.aborted)
              return { kind: "dead", reason: "stopped", detail: "Agent interrupted by user" }
            return {
              kind: "dead",
              reason: "runagent-threw",
              detail: error instanceof Error ? error.message : String(error),
            }
          },
        )
        .finally(() => {
          context.unregisterAgentAbort?.(context.agentId)
          context.signal.removeEventListener("abort", abort)
        })
      return result
    },
  }
}

async function agentResult(
  params: AgentRunParams,
  text: string,
  usage: { outputTokens: number; tokenCount?: number; toolCount: number; model?: string; sessionId?: string },
  structured?: { value?: unknown; required?: boolean; verifyMedia?: DynamicWorkflowHost["verifyMedia"]; verifyFilm?: (output: unknown) => Promise<object | void> },
): Promise<AgentRunResult> {
  const metadata = { usage: { outputTokens: usage.outputTokens }, ...agentMetadata(usage) }
  if (text.trim().length === 0 && structured?.value === undefined) {
    return {
      kind: "dead",
      reason: "no-structured-output",
      detail: "Agent completed without output",
      ...metadata,
    }
  }
  if (!params.schema) {
    return {
      kind: "ok",
      output: text,
      ...metadata,
    }
  }
  const decoded = Schema.decodeUnknownOption(Schema.UnknownFromJsonString)(text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/i, "$1"))
  const output = structured?.required ? structured.value : decoded._tag === "Some" ? decoded.value : undefined
  if (typeof output !== "object" || output === null || Array.isArray(output)) {
    return {
      kind: "dead",
      reason: "no-structured-output",
      detail: structured?.required ? "Agent did not provide its declared StructuredOutput result" : "Return one complete JSON object matching the declared output fields",
      ...metadata,
    }
  }
  try {
    const { validateAgainstSchema } = await import("@stodex-ai/workflow-engine")
    const validation = validateAgainstSchema(output, params.schema)
    if (!validation.valid) {
      return {
        kind: "dead",
        reason: "no-structured-output",
        detail: validation.errors.join(", ").slice(0, 200),
        ...metadata,
      }
    }
  } catch (error) {
    return { kind: "dead", reason: "runagent-threw", detail: error instanceof Error ? error.message : String(error), ...metadata }
  }
  try {
    const confirmed = structured?.verifyFilm ? await structured.verifyFilm(output) ?? output : output
    if (!structured?.verifyMedia) return { kind: "ok", output: confirmed, ...metadata }
    const verifyMedia = structured.verifyMedia
    const { Workbench } = await import("@stodex-ai/schema/workbench")
    const verify = async (value: unknown): Promise<unknown> => {
      if (Schema.is(Workbench.MediaReference)(value)) {
        return verifyMedia(value)
      }
      if (Array.isArray(value)) return Promise.all(value.map(verify))
      if (typeof value === "object" && value !== null)
        return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([key, entry]) => [key, await verify(entry)])))
      return value
    }
    return { kind: "ok", output: Object.fromEntries(await Promise.all(
      Object.entries(confirmed).map(async ([key, value]) => [key, await verify(value)]),
    )), ...metadata }
  } catch (error) {
    // File and contract checks run after the model has finished. Report that
    // failure and its usage instead of paying for the same work a second time.
    return {
      kind: "dead",
      reason: "output-verification",
      detail: error instanceof Error ? error.message : String(error),
      ...metadata,
    }
  }
}

function agentMetadata(value: AgentRunMetadata): AgentRunMetadata {
  return {
    ...(value.model === undefined ? {} : { model: value.model }),
    ...(value.sessionId === undefined ? {} : { sessionId: value.sessionId }),
    ...(value.tokenCount === undefined ? {} : { tokenCount: value.tokenCount }),
    ...(value.toolCount === undefined ? {} : { toolCount: value.toolCount }),
  }
}

async function resolveSource(directory: string, input: WorkflowInput) {
  const workflowName = input.name ?? input.title ?? "workflow"
  if (input.script) return { script: input.script, workflowName }
  if (input.scriptPath) {
    const resolved = path.resolve(directory, input.scriptPath)
    if (!containsPath(directory, resolved)) throw new Error(`Workflow script is outside the project: ${input.scriptPath}`)
    const [canonicalDirectory, canonicalScript] = await Promise.all([realpath(directory), realpath(resolved)])
    if (!containsPath(canonicalDirectory, canonicalScript))
      throw new Error(`Workflow script is outside the project: ${input.scriptPath}`)
    return { script: await Bun.file(canonicalScript).text(), workflowFile: resolved, workflowName }
  }
  if (input.name) {
    const found =
      (await resolveNamedWorkflow(path.join(directory, WORKFLOW_DIR_NAME), input.name)) ??
      (await resolveNamedWorkflow(workflowSaveDirectory(directory, "personal", "dynamic"), input.name))
    if (!found) throw new Error(`Named workflow "${input.name}" was not found in ${WORKFLOW_DIR_NAME}`)
    return { script: found.content, workflowFile: found.path, workflowName: input.name }
  }
  throw new Error("One of script, name, or scriptPath must be provided")
}

function completeRun(ports: WorkflowPorts, runId: string, result: WorkflowRunResult) {
  if (result.status === "completed") return ports.taskRegistrar.complete(runId, formatReturnValue(result.returnValue))
  if (result.status === "failed") return ports.taskRegistrar.fail(runId, result.error ?? "Dynamic workflow failed")
  return ports.taskRegistrar.kill(runId)
}

function normalizeArgs(value: unknown) {
  if (typeof value !== "string") return value
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed && typeof parsed === "object" ? parsed : value
  } catch {
    return value
  }
}

function normalizeAllowedTools(tools: string[] | undefined) {
  const names: Record<string, string> = {
    Agent: "task",
    Bash: "bash",
    Edit: "edit",
    Glob: "glob",
    Grep: "grep",
    Read: "read",
    WebFetch: "webfetch",
    WebSearch: "websearch",
    Write: "write",
  }
  return tools?.map((tool) => Object.hasOwn(names, tool) ? names[tool] : tool)
}

function hash(value: string) {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex")
}

async function workflowImages(images: unknown, read: DynamicWorkflowHost["readMedia"], signal: AbortSignal) {
  if (!Array.isArray(images) || images.length > 10) throw new Error("Select up to ten image files")
  const { Workbench } = await import("@stodex-ai/schema/workbench")
  const files = []
  let remaining = 25_000_000
  for (const file of images as unknown[]) {
    if (Schema.is(Workbench.MediaReference)(file)) {
      if (!read) throw new Error("Project media references require a visual workflow launch")
      const data = await read(file, remaining, signal)
      remaining -= Buffer.byteLength(data, "base64")
      files.push({ mime: file.mime, uri: "data:" + file.mime + ";base64," + data, name: file.name })
      continue
    }
    if (!file || typeof file !== "object" || !("mime" in file) || typeof file.mime !== "string" ||
      !/^image\/(png|jpeg|webp|gif)$/.test(file.mime) || !("base64" in file) || typeof file.base64 !== "string" ||
      !file.base64.length || file.base64.length > 16_000_000 || (remaining -= Buffer.byteLength(file.base64, "base64")) < 0 ||
      !/^[a-zA-Z0-9+/]+={0,2}$/.test(file.base64))
      throw new Error("Vision requires PNG, JPEG, WebP or GIF file data")
    files.push({ mime: file.mime, uri: "data:" + file.mime + ";base64," + file.base64,
      name: "name" in file && typeof file.name === "string" ? file.name : undefined })
  }
  return files
}

async function readSourceHash(directory: string, runId: string) {
  const file = Bun.file(path.join(dynamicWorkflowRunsDirectory(directory), runId, "source.sha256"))
  if (!(await file.exists())) return
  return (await file.text()).trim() || undefined
}

async function writeSourceHash(directory: string, runId: string, sourceHash: string) {
  const target = path.join(dynamicWorkflowRunsDirectory(directory), runId, "source.sha256")
  await mkdir(path.dirname(target), { recursive: true })
  await Bun.write(target, sourceHash)
}

function taskText(output: string) {
  return output.match(/<task_result>\r?\n?([\s\S]*?)\r?\n?<\/task_result>/)?.[1]?.trim() ?? output
}

function formatReturnValue(value: unknown) {
  if (typeof value === "string") return value.slice(0, 500)
  try {
    return JSON.stringify(value)?.slice(0, 500) ?? "(no return value)"
  } catch {
    return String(value).slice(0, 500)
  }
}

function readHost(handle: Parameters<typeof unwrapHostHandle>[0]) {
  const value = unwrapHostHandle(handle)
  if (!isDynamicWorkflowHost(value)) throw new Error("Invalid Stodex dynamic workflow host")
  return value
}

function isDynamicWorkflowHost(value: unknown): value is DynamicWorkflowHost {
  return typeof value === "object" && value !== null && "task" in value && "bridge" in value && "context" in value
}
