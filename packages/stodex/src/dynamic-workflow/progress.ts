import type { ProgressEvent } from "@stodex-ai/workflow-engine"
import { Schema } from "effect"
import { Workbench } from "@stodex-ai/schema/workbench"
import { inspect } from "node:util"
import { resolveDynamicWorkflowAgent } from "./agent"

export type DynamicWorkflowAgentProgress = {
  id: number
  label?: string
  phase?: string
  agentType?: string
  status: "running" | "done"
  resultKind?: string
  outputShape?: "text" | "object"
  model?: string
  tokenCount?: number
  toolCount?: number
  sessionId?: string
}

export type DynamicWorkflowRunProgress = {
  runId: string
  hostSessionID?: string
  workflowName: string
  canvas?: Workbench.RunOrigin
  archive?: Workbench.OutputArchive
  status: "running" | "completed" | "failed" | "killed"
  paused?: boolean
  phases: Array<{ title: string; status: "running" | "done" | "killed" }>
  declaredPhases: string[]
  currentPhase: string | null
  agents: DynamicWorkflowAgentProgress[]
  agentCount: number
  returnValue?: unknown
  error?: string
  startedAt: number
  description?: string
  updatedAt: number
  nodeTrace?: Workbench.NodeTrace[]
}

export type DynamicWorkflowProgressBus = {
  emit(event: ProgressEvent): void
  subscribe(listener: (event: ProgressEvent) => void): () => void
}

export type DynamicWorkflowProgressStore = {
  apply(event: ProgressEvent): void
  list(): DynamicWorkflowRunProgress[]
  get(runId: string): DynamicWorkflowRunProgress | undefined
  hydrate(run: DynamicWorkflowRunProgress): void
  subscribe(listener: () => void): () => void
  getSnapshot(): DynamicWorkflowRunProgress[]
}

export function createDynamicWorkflowProgressBus(): DynamicWorkflowProgressBus {
  const listeners = new Set<(event: ProgressEvent) => void>()
  return {
    emit(event) {
      listeners.forEach((listener) => {
        try {
          listener(event)
        } catch {
          // Progress observers must not interrupt the workflow they observe.
        }
      })
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

export function createDynamicWorkflowProgressStore(bus: DynamicWorkflowProgressBus): DynamicWorkflowProgressStore {
  const runs = new Map<string, DynamicWorkflowRunProgress>()
  const traceIndex = new WeakMap<DynamicWorkflowRunProgress, Map<string, number>>()
  const traceBytes = new WeakMap<DynamicWorkflowRunProgress, number>()
  const settledUsage = new WeakMap<DynamicWorkflowRunProgress, Map<number, number>>()
  const listeners = new Set<() => void>()
  const notify = () =>
    listeners.forEach((listener) => {
      try {
        listener()
      } catch {
        // UI observers are independent; one failed refresh must not suppress the others.
      }
    })
  const ensure = (runId: string, workflowName: string) => {
    const existing = runs.get(runId)
    if (existing) return existing
    const run: DynamicWorkflowRunProgress = {
      runId,
      workflowName,
      status: "running",
      phases: [],
      declaredPhases: [],
      currentPhase: null,
      agents: [],
      agentCount: 0,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    }
    runs.set(runId, run)
    return run
  }

  const apply = (event: ProgressEvent) => {
    if (event.type === "log") {
      const run = runs.get(event.runId)
      if (run?.status !== "running" || !run.workflowName.startsWith("studio-") || !event.message.startsWith("studio-node ")) return
      if (event.message.length > 800_000) return
      const value = Schema.decodeUnknownOption(Schema.UnknownFromJsonString)(event.message.slice(12))
      if (value._tag !== "Some" || !value.value || typeof value.value !== "object") return
      const trace = Schema.decodeUnknownOption(Workbench.NodeTrace)({ ...value.value, time: Date.now() })
      if (trace._tag !== "Some") return
      const eventTrace = trace.value
      if (eventTrace.title.length > 100 || eventTrace.scope.length > 64 ||
        (eventTrace.address?.length ?? 0) > 512 || (eventTrace.detail?.length ?? 0) > 2048) return
      const nodes = run.nodeTrace ??= []
      // Older publications emit only a scope/node pair. Keep separate visits when pairing is ambiguous.
      const addresses = traceIndex.get(run) ?? new Map<string, number>()
      traceIndex.set(run, addresses)
      const index = eventTrace.address
        ? addresses.get(eventTrace.address) ?? -1
        : eventTrace.status === "running" || eventTrace.status === "skipped" ? -1 :
          nodes.findIndex((step) => step.scope === eventTrace.scope && step.node === eventTrace.node && step.status === "running")
      const previous = nodes[index]
      const step = { ...previous, ...eventTrace, startedAt: previous?.startedAt ??
        (eventTrace.status === "running" ? eventTrace.time : undefined) }
      if (!previous && nodes.length >= 65_536) return
      let used = traceBytes.get(run) ?? 0
      for (const key of ["input", "output"] as const) {
        if (eventTrace[key] === undefined) continue
        used -= previous?.[key]?.length ?? 0
        step[key] = eventTrace[key].slice(0, Math.min(131_072, 4_194_304 - used))
        used += step[key].length
      }
      traceBytes.set(run, used)
      if (previous) nodes[index] = step
      if (!previous) {
        if (eventTrace.address) addresses.set(eventTrace.address, nodes.length)
        nodes.push(step)
      }
      run.updatedAt = eventTrace.time
      return
    }
    const run = ensure(event.runId, "workflowName" in event ? event.workflowName : "workflow")
    run.updatedAt = Date.now()
    if (event.type === "run_started") {
      run.workflowName = event.workflowName
      run.status = "running"
      run.startedAt = run.updatedAt
      run.paused = false
      // Journal replay rebuilds the current run; removed calls and old failures must not survive a resume.
      run.phases = []
      run.currentPhase = null
      run.agents = []
      run.agentCount = 0
      delete run.returnValue
      delete run.error
      traceIndex.delete(run)
      traceBytes.delete(run)
      settledUsage.delete(run)
      delete run.nodeTrace
      run.declaredPhases = event.meta?.phases?.map((phase) => phase.title) ?? []
      run.description = event.meta?.description
    }
    if (event.type === "run_paused") run.paused = event.paused
    if (event.type === "phase_started") {
      if (!run.phases.some((phase) => phase.title === event.phase)) {
        run.phases.push({ title: event.phase, status: "running" })
      }
      run.currentPhase = event.phase
    }
    if (event.type === "phase_done") {
      run.phases = run.phases.map((phase) =>
        phase.title === event.phase ? { ...phase, status: "done" as const } : phase,
      )
      if (run.currentPhase === event.phase) run.currentPhase = null
    }
    if (event.type === "agent_started") {
      const existing = run.agents.find((agent) => agent.id === event.agentId)
      if (existing) {
        existing.status = "running"
        existing.label = event.label
        existing.phase = event.phase ?? existing.phase
        existing.agentType = resolveDynamicWorkflowAgent(event.agentType)
        existing.resultKind = undefined
        existing.sessionId = undefined
        existing.model = undefined
      }
      if (!existing) {
        run.agents.push({
          id: event.agentId,
          label: event.label,
          phase: event.phase,
          agentType: resolveDynamicWorkflowAgent(event.agentType),
          status: "running",
        })
        run.agentCount = run.agents.length
      }
    }
    if (event.type === "agent_progress") {
      const agent = run.agents.find((candidate) => candidate.id === event.agentId)
      if (agent) {
        agent.tokenCount = event.tokenCount
        agent.toolCount = event.toolCount
        if (event.sessionId !== undefined) agent.sessionId = event.sessionId
        if (event.model !== undefined) agent.model = event.model
      }
    }
    if (event.type === "agent_done") {
      const existing = run.agents.find((agent) => agent.id === event.agentId)
      const result =
        event.result.kind !== "skipped"
          ? {
              ...(event.result.kind === "ok"
                ? {
                    outputShape:
                      typeof event.result.output === "object" && event.result.output !== null
                        ? ("object" as const)
                        : ("text" as const),
                  }
                : {}),
              ...(event.result.tokenCount === undefined ? {} : { tokenCount: event.result.tokenCount }),
              ...(event.result.toolCount === undefined ? {} : { toolCount: event.result.toolCount }),
              ...(event.result.model === undefined ? {} : { model: event.result.model }),
              ...(event.result.sessionId === undefined ? {} : { sessionId: event.result.sessionId }),
            }
          : {}
      const resultKind =
        event.result.kind === "dead" && event.result.reason === "stopped" ? "stopped" : event.result.kind
      if (event.traceAddress && event.result.kind !== "skipped") {
        const step = run.nodeTrace?.find((node) => node.address === event.traceAddress)
        const tokenCount = result.tokenCount ?? existing?.tokenCount
        if (step && typeof tokenCount === "number" && Number.isSafeInteger(tokenCount) && tokenCount >= 0) {
          const counted = settledUsage.get(run) ?? new Map<number, number>()
          settledUsage.set(run, counted)
          // Canvas retries dispatch new agent IDs. Repeated completion of the same ID replaces its contribution.
          const previous = counted.get(event.agentId) ??
            (step.tokenCount !== undefined && existing?.status === "done" ? existing.tokenCount : undefined) ?? 0
          Object.assign(step, { tokenCount: (step.tokenCount ?? 0) + tokenCount - previous })
          counted.set(event.agentId, tokenCount)
        }
      }
      if (existing) Object.assign(existing, { status: "done", resultKind, ...result })
      if (!existing) {
        run.agents.push({
          id: event.agentId,
          label: event.label,
          phase: event.phase,
          agentType: resolveDynamicWorkflowAgent(event.agentType),
          status: "done",
          resultKind,
          ...result,
        })
        run.agentCount = run.agents.length
      }
    }
    if (event.type === "run_done") {
      run.status = event.status
      run.paused = false
      if (event.status === "killed" || event.status === "failed") settleInterruptedWork(run)
      if (event.returnValue !== undefined) run.returnValue = serializableResult(event.returnValue)
      if (event.error !== undefined) run.error = event.error
    }
    notify()
  }

  bus.subscribe(apply)
  return {
    apply,
    list: () => [...runs.values()].sort((left, right) => right.updatedAt - left.updatedAt),
    get: (runId) => runs.get(runId),
    hydrate(run) {
      if (runs.has(run.runId)) return
      if (run.status === "killed" || run.status === "failed") settleInterruptedWork(run)
      runs.set(run.runId, run)
      notify()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSnapshot: () => [...runs.values()].sort((left, right) => right.updatedAt - left.updatedAt),
  }
}

function settleInterruptedWork(run: DynamicWorkflowRunProgress) {
  run.paused = false
  run.currentPhase = null
  for (const agent of run.agents) {
    if (agent.status !== "running") continue
    agent.status = "done"
    agent.resultKind = run.status === "killed" ? "stopped" : "dead"
  }
  for (const phase of run.phases) {
    if (phase.status === "running") phase.status = "killed"
  }
  if (run.nodeTrace) run.nodeTrace = run.nodeTrace.map(step =>
    step.status === "running" ? { ...step, status: "killed", time: Math.max(step.time, run.updatedAt) } : step,
  )
}

function serializableResult(value: unknown) {
  try {
    // Workers can return structured-clone values that JSON history and API responses cannot encode.
    JSON.stringify(value)
    return value
  } catch {
    return inspect(value, { customInspect: false, getters: false })
  }
}
