import type { ProgressEvent } from "@stodex-ai/workflow-engine"
import { requireWorkflowRunId, WORKFLOW_RUN_ID_PATTERN } from "@stodex-ai/workflow-engine/paths"
import { Effect, Option, Schema } from "effect"
import { mkdir, readdir, rename, rm } from "node:fs/promises"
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
    workflowName: Schema.String,
    status: Schema.Literals(["running", "completed", "failed", "killed"]),
    paused: Schema.optional(Schema.Boolean),
    phases: Schema.Array(Schema.Struct({
      title: Schema.String,
      status: Schema.Literals(["running", "done"]),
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
      await Bun.write(temporary, JSON.stringify({ schemaVersion: SCHEMA_VERSION, run }))
      // Windows readers can briefly deny replacement. Keep the old snapshot
      // intact and keep this retry inside the per-run ordered write queue.
      for (let attempt = 0; ; attempt++) {
        try {
          await rename(temporary, target)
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

export async function readDynamicWorkflowRun(directory: string, runId: string) {
  if (!WORKFLOW_RUN_ID_PATTERN.test(runId)) return
  const file = Bun.file(path.join(dynamicWorkflowRunsDirectory(directory), runId, STATE_FILE))
  if (!(await file.exists())) return
  const parsed = await file.json().catch(() => undefined)
  const decoded = decodeStateFile(parsed)
  if (Option.isNone(decoded) || decoded.value.run.runId !== runId) return
  return {
    ...decoded.value.run,
    phases: decoded.value.run.phases.map((phase) => ({ ...phase })),
    declaredPhases: [...decoded.value.run.declaredPhases],
    agents: decoded.value.run.agents.map((agent) => ({ ...agent })),
  }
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
  return bus.subscribe((event: ProgressEvent) => {
    if (event.type === "log" || event.type === "agent_progress") return
    const run = store.get(event.runId)
    if (!run) return
    void writeDynamicWorkflowRun(directory, run)
      .then(() => {
        if (event.type === "run_done") return cleanupDynamicWorkflowRuns(directory, KEEP_MAX_RUNS, isRunning)
      })
      .catch(error => Effect.runSync(Effect.logWarning("failed to persist dynamic workflow run", { runId: run.runId, error })))
  })
}
