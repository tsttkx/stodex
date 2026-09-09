import {
  AgentAdapterRegistry,
  WORKFLOW_DIR_NAME,
  WorkflowAbortedError,
  createFileJournalStore,
  createHostHandle,
  listNamedWorkflows,
  parseScript,
  persistInlineScript,
  requireWorkflowRunId,
  resolveNamedWorkflow,
  runWorkflow,
  unwrapHostHandle,
  validateAgainstSchema,
  type AgentAdapter,
  type AgentRunParams,
  type AgentRunResult,
  type WorkflowInput,
  type WorkflowPorts,
  type WorkflowRunResult,
} from "@opencode-ai/workflow-engine"
import { ulid } from "ulid"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { Effect } from "effect"
import type { Shape } from "@/effect/bridge"
import type { Session } from "@/session/session"
import { SessionID } from "@/session/schema"
import type { TaskTool } from "@/tool/task"
import type { Tool } from "@/tool/tool"
import {
  createDynamicWorkflowProgressBus,
  createDynamicWorkflowProgressStore,
  type DynamicWorkflowRunProgress,
} from "./progress"
import {
  dynamicWorkflowRunsDirectory,
  listPersistedDynamicWorkflowRuns,
  persistDynamicWorkflowRuns,
  readDynamicWorkflowRun,
} from "./persistence"
import { resolveDynamicWorkflowAgent } from "./agent"
import { installDynamicWorkflowNotifications } from "./notifications"

type TaskDefinition = Tool.InferDef<typeof TaskTool>

export type DynamicWorkflowHost = {
  task: TaskDefinition
  bridge: Shape
  context: Tool.Context
  sessions: Session.Interface
  interactive: boolean
  publishUpdated: (runId: string) => void
  notifyFinished: (run: DynamicWorkflowRunProgress, message: string) => void
}

type RunBinding = {
  host: DynamicWorkflowHost
  controller: AbortController
  agentControllers: Map<number, AbortController>
}

export type DynamicWorkflowControl =
  | { action: "kill"; runId: string }
  | { action: "kill_agent"; runId: string; agentId: number }

export type DynamicWorkflowRuntime = {
  prepare(input: WorkflowInput): Promise<PreparedDynamicWorkflow>
  launch(input: PreparedDynamicWorkflow, host: DynamicWorkflowHost): Promise<{ runId: string; scriptPath?: string }>
  listRuns(): Promise<DynamicWorkflowRunProgress[]>
  getRun(runId: string): Promise<DynamicWorkflowRunProgress | undefined>
  listNamed(): Promise<string[]>
  control(input: DynamicWorkflowControl): { ok: boolean; reason?: string }
  subscribe(listener: () => void): () => void
}

export type PreparedDynamicWorkflow = {
  input: WorkflowInput
  script: string
  workflowName: string
  workflowID: string
  workflowFile?: string
  sourceHash: string
  capabilityHash: string
  grantKey: string
}

const DYNAMIC_WORKFLOW_TOKEN_BUDGET = 1_000_000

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
  const bus = createDynamicWorkflowProgressBus()
  const store = createDynamicWorkflowProgressStore(bus)
  const bindings = new Map<string, RunBinding>()
  const adapters = new AgentAdapterRegistry().register(makeStodexAdapter()).default("stodex-task")
  const loaded = listPersistedDynamicWorkflowRuns(directory)
    .then((runs) => runs.forEach((run) => store.hydrate(run)))
    .catch(() => undefined)

  persistDynamicWorkflowRuns(directory, bus, store)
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
    progressEmitter: { emit: (event) => bus.emit(event) },
    taskRegistrar: {
      register(options, handle) {
        const host = readHost(handle)
        const runId = options.runId ?? `wfr_${ulid().toLowerCase()}`
        if (bindings.has(runId)) throw new Error(`Dynamic workflow ${runId} is already running`)
        const controller = new AbortController()
        bindings.set(runId, {
          host,
          controller,
          agentControllers: new Map(),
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
        controller.abort()
        bindings.get(runId)?.agentControllers.delete(agentId)
        return true
      },
      pendingAction: () => null,
    },
    journalStore: createFileJournalStore(dynamicWorkflowRunsDirectory(directory)),
    permissionGate: { isAborted: () => false },
    logger: { debug() {}, warn() {}, event() {} },
    hostFactory: () => {
      throw new Error("Dynamic workflows construct their host at the Stodex tool boundary")
    },
  }

  async function prepare(input: WorkflowInput): Promise<PreparedDynamicWorkflow> {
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
      workflowName: source.workflowName,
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
        summary: input.description,
        toolUseId: host.context.callID,
        runId: input.resumeFromRunId,
      },
      handle,
    )
    const scriptPath =
      input.script && !prepared.workflowFile
        ? await persistInlineScript(input.script, registered.runId, directory).catch(() => undefined)
        : prepared.workflowFile
    const previousSourceHash = input.resumeFromRunId ? await readSourceHash(directory, registered.runId) : undefined
    await writeSourceHash(directory, registered.runId, prepared.sourceHash)
    void runWorkflow({
      script: prepared.script,
      args: normalizeArgs(input.args),
      runId: registered.runId,
      workflowName: prepared.workflowName,
      ports,
      host: handle,
      signal: registered.signal,
      cwd: directory,
      budgetTotal: DYNAMIC_WORKFLOW_TOKEN_BUDGET,
      maxConcurrency: input.maxConcurrency,
      resume: input.resumeFromRunId !== undefined,
      scriptChanged: input.resumeFromRunId !== undefined && previousSourceHash !== prepared.sourceHash,
    })
      .then((result) => completeRun(ports, registered.runId, result))
      .catch((error) =>
        ports.taskRegistrar.fail(registered.runId, error instanceof Error ? error.message : String(error)),
      )
    return { runId: registered.runId, scriptPath }
  }

  return {
    prepare,
    launch,
    async listRuns() {
      await loaded
      return store.list()
    },
    async getRun(runId) {
      await loaded
      return store.get(runId) ?? (await readDynamicWorkflowRun(directory, runId))
    },
    async listNamed() {
      return listNamedWorkflows(path.join(directory, WORKFLOW_DIR_NAME))
    },
    control(input) {
      const binding = bindings.get(input.runId)
      if (!binding) return { ok: false, reason: "Dynamic workflow is not running" }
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

function makeStodexAdapter(): AgentAdapter {
  return {
    id: "stodex-task",
    capabilities: { structuredOutput: true, tools: true },
    async run(params, context) {
      if (params.isolation === "worktree") {
        return { kind: "dead", reason: "worktree-failed", detail: "Stodex workflow worktree isolation is unavailable" }
      }
      const host = readHost(context.host)
      const controller = new AbortController()
      const abort = () => controller.abort()
      if (context.signal.aborted) controller.abort()
      context.signal.addEventListener("abort", abort, { once: true })
      context.registerAgentAbort?.(context.agentId, controller)
      const prompt = params.schema
        ? [
            params.prompt,
            "",
            "Return exactly one JSON object and no surrounding prose. It must satisfy this JSON Schema:",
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
                dynamicWorkflowHostSessionID: host.context.sessionID,
                dynamicWorkflowInteractive: host.interactive,
                dynamicWorkflowModel: params.model,
                dynamicWorkflowMaxTokens: params.maxTokens,
                dynamicWorkflowAllowedTools: normalizeAllowedTools(params.allowedTools),
              },
            },
          ),
        )
        .then(
          async (taskResult) => {
            const sessionId =
              typeof taskResult.metadata.sessionId === "string" ? taskResult.metadata.sessionId : undefined
            const messages = sessionId
              ? await host.bridge.promise(host.sessions.messages({ sessionID: SessionID.make(sessionId) }))
              : []
            const assistants = messages.filter((message) => message.info.role === "assistant")
            const tools = messages.flatMap((message) => message.parts).filter((part) => part.type === "tool")
            const outputTokens = assistants.reduce(
              (total, message) => total + (message.info.role === "assistant" ? message.info.tokens.output : 0),
              0,
            )
            const last = assistants.at(-1)
            const tokenCount =
              last?.info.role === "assistant"
                ? last.info.tokens.input +
                  last.info.tokens.output +
                  last.info.tokens.reasoning +
                  last.info.tokens.cache.read
                : outputTokens
            const model = last?.info.role === "assistant" ? `${last.info.providerID}/${last.info.modelID}` : undefined
            context.onProgress?.({ tokenCount, toolCount: tools.length })
            return agentResult(params, taskText(taskResult.output), {
              outputTokens,
              tokenCount,
              toolCount: tools.length,
              model,
              sessionId,
            })
          },
          (error): AgentRunResult => {
            if (controller.signal.aborted) throw new WorkflowAbortedError()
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

function agentResult(
  params: AgentRunParams,
  text: string,
  usage: { outputTokens: number; tokenCount: number; toolCount: number; model?: string; sessionId?: string },
): AgentRunResult {
  if (text.trim().length === 0) {
    return {
      kind: "dead",
      reason: "no-structured-output",
      detail: "Agent completed without output",
      usage: { outputTokens: usage.outputTokens },
    }
  }
  if (!params.schema) {
    return {
      kind: "ok",
      output: text,
      usage: { outputTokens: usage.outputTokens },
      tokenCount: usage.tokenCount,
      toolCount: usage.toolCount,
      model: usage.model,
      sessionId: usage.sessionId,
    }
  }
  const output = findJsonObject(text)
  if (!output) {
    return {
      kind: "dead",
      reason: "no-structured-output",
      detail: text.slice(0, 200),
      usage: { outputTokens: usage.outputTokens },
    }
  }
  const validation = validateAgainstSchema(output, params.schema)
  if (!validation.valid) {
    return {
      kind: "dead",
      reason: "no-structured-output",
      detail: validation.errors.join(", ").slice(0, 200),
      usage: { outputTokens: usage.outputTokens },
    }
  }
  return {
    kind: "ok",
    output,
    usage: { outputTokens: usage.outputTokens },
    tokenCount: usage.tokenCount,
    toolCount: usage.toolCount,
    model: usage.model,
    sessionId: usage.sessionId,
  }
}

async function resolveSource(directory: string, input: WorkflowInput) {
  const workflowName = input.name ?? input.title ?? "workflow"
  if (input.script) return { script: input.script, workflowName }
  if (input.scriptPath) {
    const resolved = path.resolve(directory, input.scriptPath)
    if (!isInside(directory, resolved)) throw new Error(`Workflow script is outside the project: ${input.scriptPath}`)
    return { script: await Bun.file(resolved).text(), workflowFile: resolved, workflowName }
  }
  if (input.name) {
    const found = await resolveNamedWorkflow(path.join(directory, WORKFLOW_DIR_NAME), input.name)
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
  return tools?.map((tool) => names[tool] ?? tool)
}

function hash(value: string) {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex")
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

function findJsonObject(text: string): Record<string, unknown> | undefined {
  const candidates = [
    ...[...text.matchAll(/```[\t ]*[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n?```/g)].map((match) => match[1] ?? ""),
    ...balancedObjects(text),
  ]
  return candidates
    .map((candidate) => {
      try {
        const value: unknown = JSON.parse(candidate.trim())
        return typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined
      } catch {
        return
      }
    })
    .find((value): value is Record<string, unknown> => value !== undefined)
}

function balancedObjects(text: string) {
  return [...text.matchAll(/{/g)].flatMap((match) => {
    const start = match.index ?? 0
    const end = matchingBrace(text, start)
    return end < 0 ? [] : [text.slice(start, end + 1)]
  })
}

function matchingBrace(text: string, start: number) {
  let depth = 0
  let quoted = false
  for (let index = start; index < text.length; index++) {
    const character = text[index]
    if (quoted && character === "\\") {
      index++
      continue
    }
    if (character === '"') quoted = !quoted
    if (quoted) continue
    if (character === "{") depth++
    if (character === "}" && --depth === 0) return index
  }
  return -1
}

function formatReturnValue(value: unknown) {
  if (typeof value === "string") return value.slice(0, 500)
  try {
    return JSON.stringify(value)?.slice(0, 500) ?? "(no return value)"
  } catch {
    return String(value).slice(0, 500)
  }
}

function isInside(root: string, target: string) {
  const relative = path.relative(path.resolve(root), path.resolve(target))
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

function readHost(handle: Parameters<typeof unwrapHostHandle>[0]) {
  const value = unwrapHostHandle(handle)
  if (!isDynamicWorkflowHost(value)) throw new Error("Invalid Stodex dynamic workflow host")
  return value
}

function isDynamicWorkflowHost(value: unknown): value is DynamicWorkflowHost {
  return typeof value === "object" && value !== null && "task" in value && "bridge" in value && "context" in value
}
