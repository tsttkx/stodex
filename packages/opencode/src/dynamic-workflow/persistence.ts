import type { ProgressEvent } from "@opencode-ai/workflow-engine"
import { mkdir, readdir, rename, rm } from "node:fs/promises"
import path from "node:path"
import type { DynamicWorkflowProgressBus, DynamicWorkflowProgressStore, DynamicWorkflowRunProgress } from "./progress"

const SCHEMA_VERSION = 1
const STATE_FILE = "state.json"
const STATE_TEMP = "state.json.tmp"
const KEEP_MAX_RUNS = 50

export function dynamicWorkflowRunsDirectory(directory: string) {
  return path.join(directory, ".stodex", "workflow-runs")
}

export async function writeDynamicWorkflowRun(directory: string, run: DynamicWorkflowRunProgress) {
  const runDirectory = path.join(dynamicWorkflowRunsDirectory(directory), run.runId)
  const target = path.join(runDirectory, STATE_FILE)
  const temporary = path.join(runDirectory, STATE_TEMP)
  await mkdir(runDirectory, { recursive: true })
  await Bun.write(temporary, JSON.stringify({ schemaVersion: SCHEMA_VERSION, run }))
  await rename(temporary, target)
}

export async function readDynamicWorkflowRun(directory: string, runId: string) {
  const file = Bun.file(path.join(dynamicWorkflowRunsDirectory(directory), runId, STATE_FILE))
  if (!(await file.exists())) return
  const parsed = await file.json().catch(() => undefined)
  if (!isStateFile(parsed)) return
  return parsed.run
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
    if (event.type !== "run_done") return
    const run = store.get(event.runId)
    if (!run) return
    void writeDynamicWorkflowRun(directory, run)
      .then(() => cleanupDynamicWorkflowRuns(directory, KEEP_MAX_RUNS, isRunning))
      .catch(() => undefined)
  })
}

function isStateFile(value: unknown): value is { schemaVersion: 1; run: DynamicWorkflowRunProgress } {
  if (typeof value !== "object" || value === null) return false
  if (!("schemaVersion" in value) || value.schemaVersion !== SCHEMA_VERSION) return false
  if (!("run" in value) || typeof value.run !== "object" || value.run === null) return false
  return (
    "runId" in value.run &&
    typeof value.run.runId === "string" &&
    "status" in value.run &&
    typeof value.run.status === "string"
  )
}
