import type { ProgressEvent } from "@stodex-ai/workflow-engine"
import { requireWorkflowRunId, WORKFLOW_RUN_ID_PATTERN } from "@stodex-ai/workflow-engine/paths"
import { Effect, Option, Schema } from "effect"
import { Workbench } from "@stodex-ai/schema/workbench"
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import type { DynamicWorkflowProgressBus, DynamicWorkflowProgressStore, DynamicWorkflowRunProgress } from "./progress"

const SCHEMA_VERSION = 1
const STATE_FILE = "state.json"
const STATE_TEMP = "state.json.tmp"
const KEEP_MAX_RUNS = 50
const writes = new Map<string, Promise<void>>()
const StateFile = Schema.Struct({
  schemaVersion: Schema.Literal(SCHEMA_VERSION),
  run: Schema.Struct({
    runId: Schema.String,
    hostSessionID: Schema.optional(Schema.String),
    canvas: Schema.optional(Workbench.RunOrigin),
    archive: Schema.optional(Workbench.OutputArchive),
    workflowName: Schema.String,
    status: Schema.Literals(["running", "completed", "failed", "killed"]),
    paused: Schema.optional(Schema.Boolean),
    phases: Schema.Array(Schema.Struct({
      title: Schema.String,
      status: Schema.Literals(["running", "done", "killed"]),
    })),
    declaredPhases: Schema.Array(Schema.String),
    currentPhase: Schema.NullOr(Schema.String),
    agents: Schema.Array(Schema.Struct({
      id: Schema.Number,
      label: Schema.optional(Schema.String),
      phase: Schema.optional(Schema.String),
      agentType: Schema.optional(Schema.String),
      status: Schema.Literals(["running", "done"]),
      resultKind: Schema.optional(Schema.String),
      outputShape: Schema.optional(Schema.Literals(["text", "object"])),
      model: Schema.optional(Schema.String),
      tokenCount: Schema.optional(Schema.Number),
      toolCount: Schema.optional(Schema.Number),
      sessionId: Schema.optional(Schema.String),
    })),
    agentCount: Schema.Number,
    nodeTrace: Schema.optional(Schema.Array(Workbench.NodeTrace)),
    returnValue: Schema.optional(Schema.Unknown),
    error: Schema.optional(Schema.String),
    startedAt: Schema.Number,
    description: Schema.optional(Schema.String),
    updatedAt: Schema.Number,
  }),
})
const decodeStateFile = Schema.decodeUnknownOption(StateFile)

export function dynamicWorkflowRunsDirectory(directory: string) {
  return path.join(directory, ".stodex", "workflow-runs")
}

export async function writeDynamicWorkflowRun(directory: string, run: DynamicWorkflowRunProgress) {
  const runDirectory = path.join(dynamicWorkflowRunsDirectory(directory), requireWorkflowRunId(run.runId))
  const target = path.join(runDirectory, STATE_FILE)
  const temporary = path.join(runDirectory, STATE_TEMP)
  const pending = (writes.get(target) ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      await mkdir(runDirectory, { recursive: true })
      await writeFile(path.toNamespacedPath(temporary), JSON.stringify({ schemaVersion: SCHEMA_VERSION, run }))
      // Windows readers can briefly deny replacement. Keep the old snapshot
      // intact and keep this retry inside the per-run ordered write queue.
      for (let attempt = 0; ; attempt++) {
        try {
          await rename(path.toNamespacedPath(temporary), path.toNamespacedPath(target))
          break
        } catch (error) {
          if (process.platform !== "win32" || attempt >= 10 ||
            typeof error !== "object" || error === null || !("code" in error) ||
            !["EPERM", "EACCES", "EBUSY"].includes(String(error.code))) throw error
        }
        await Bun.sleep(Math.min(25 * 2 ** attempt, 250))
      }
    })
  writes.set(target, pending)
  await pending.finally(() => {
    if (writes.get(target) === pending) writes.delete(target)
  })
}

export async function readDynamicWorkflowRun(directory: string, runId: string): Promise<DynamicWorkflowRunProgress | undefined> {
  if (!WORKFLOW_RUN_ID_PATTERN.test(runId)) return
  const file = path.toNamespacedPath(path.join(dynamicWorkflowRunsDirectory(directory), runId, STATE_FILE))
  const raw = await readFile(file, "utf8").catch(() => undefined)
  if (!raw) return
  const parsed = Schema.decodeUnknownOption(Schema.UnknownFromJsonString)(raw)
  if (Option.isNone(parsed)) return
  const decoded = decodeStateFile(parsed.value)
  if (Option.isNone(decoded) || decoded.value.run.runId !== runId) return
  const trace = decoded.value.run.nodeTrace
  return {
    ...decoded.value.run,
    phases: decoded.value.run.phases.map((phase) => ({ ...phase })),
    declaredPhases: [...decoded.value.run.declaredPhases],
    agents: decoded.value.run.agents.map((agent) => ({ ...agent })),
    nodeTrace: trace?.some(step => !step.address && step.status === "running" && step.startedAt === undefined)
      ? legacyNodeTrace(trace) : trace?.slice(),
  }
}

// Legacy snapshots kept individual start/finish events and had no invocation IDs or payloads.
function legacyNodeTrace(events: readonly Workbench.NodeTrace[]) {
  const steps: Workbench.NodeTrace[] = []
  const pending = new Map<string, number[]>()
  for (const event of events) {
    const key = event.scope + "/" + event.node
    const queue = pending.get(key) ?? []
    if (!event.address && event.status === "running") {
      // Parallel visits of the same node cannot be timed individually in old event streams.
      const startedAt = queue.length ? undefined : event.time
      if (queue.length === 1) steps[queue[0]] = { ...steps[queue[0]], startedAt: undefined }
      queue.push(steps.length)
      pending.set(key, queue)
      steps.push({ ...event, startedAt })
      continue
    }
    const index = event.address || event.status === "skipped" ? undefined : queue.shift()
    if (index === undefined) steps.push(event)
    else steps[index] = { ...event, startedAt: queue.length ? undefined : steps[index].startedAt }
  }
  return steps
}

export async function listPersistedDynamicWorkflowRuns(directory: string, limit = KEEP_MAX_RUNS) {
  const names = await readdir(dynamicWorkflowRunsDirectory(directory)).catch(() => [])
  const runs = (await Promise.all(names.map((name) => readDynamicWorkflowRun(directory, name))))
    .filter((run): run is DynamicWorkflowRunProgress => run !== undefined)
    .sort((left, right) => right.updatedAt - left.updatedAt)
  return runs.slice(0, limit)
}

export async function cleanupDynamicWorkflowRuns(
  directory: string,
  keepMax = KEEP_MAX_RUNS,
  isRunning: (runId: string) => boolean = () => false,
) {
  const names = await readdir(dynamicWorkflowRunsDirectory(directory)).catch(() => [])
  // A running script has no terminal state file yet. Resumed runs can still have an old terminal file.
  const runs = (
    await Promise.all(
      names.map(async (name) => {
        const run = await readDynamicWorkflowRun(directory, name)
        if (!run || !["completed", "failed", "killed"].includes(run.status) || isRunning(name)) return
        return { name, updatedAt: run.updatedAt }
      }),
    )
  ).filter((run) => run !== undefined)
  const victims = runs.toSorted((left, right) => right.updatedAt - left.updatedAt).slice(Math.max(0, keepMax))
  await Promise.all(
    victims
      .filter((item) => !isRunning(item.name))
      .map((item) =>
        rm(path.join(dynamicWorkflowRunsDirectory(directory), item.name), { recursive: true, force: true }).catch(
          () => undefined,
        ),
      ),
  )
}

export function persistDynamicWorkflowRuns(
  directory: string,
  bus: DynamicWorkflowProgressBus,
  store: DynamicWorkflowProgressStore,
  isRunning?: (runId: string) => boolean,
) {
  const pending = new Map<string, ReturnType<typeof setTimeout>>()
  const save = (run: DynamicWorkflowRunProgress, terminal: boolean) => {
    void writeDynamicWorkflowRun(directory, run)
      .then(() => {
        if (terminal) return cleanupDynamicWorkflowRuns(directory, KEEP_MAX_RUNS, isRunning)
      })
      .catch(error => Effect.runSync(Effect.logWarning("failed to persist dynamic workflow run", { runId: run.runId, error })))
  }
  const unsubscribe = bus.subscribe((event: ProgressEvent) => {
    if (event.type === "agent_progress") return
    const run = store.get(event.runId)
    if (!run) return
    if (event.type === "log") {
      if (!run.nodeTrace?.length || !event.message.startsWith("studio-node ") || pending.has(run.runId)) return
      pending.set(run.runId, setTimeout(() => {
        pending.delete(run.runId)
        save(run, false)
      }, 200))
      return
    }
    clearTimeout(pending.get(run.runId))
    pending.delete(run.runId)
    save(run, event.type === "run_done")
  })
  return () => {
    unsubscribe()
    pending.forEach((timer, id) => {
      clearTimeout(timer)
      const run = store.get(id)
      if (run) save(run, false)
    })
    pending.clear()
  }
}
