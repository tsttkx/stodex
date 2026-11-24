import path from "node:path"
import { listNamedWorkflows, resolveNamedWorkflow } from "@stodex-ai/workflow-engine/named"
import { dynamicWorkflowRunsDirectory, listPersistedDynamicWorkflowRuns } from "./persistence"
import { Schema } from "effect"
import { createDynamicWorkflowProgressBus, createDynamicWorkflowProgressStore } from "./progress"
import { workflowSaveDirectory } from "./save"

// Reading the footer owns the same history as execution, without constructing
// an agent adapter, installing execution listeners, or loading the script engine.
const directories = new Map<string, ReturnType<typeof restore>>()

export function getDynamicWorkflowState(directory: string) {
  const root = path.resolve(directory)
  const existing = directories.get(root)
  if (existing) return existing
  const state = restore(root)
  directories.set(root, state)
  return state
}

function restore(directory: string) {
  const bus = createDynamicWorkflowProgressBus()
  const store = createDynamicWorkflowProgressStore(bus)
  const loaded = listPersistedDynamicWorkflowRuns(directory)
    .then((runs) => Promise.all(runs.map(async (run) => {
      if (run.canvas || !run.workflowName.startsWith("studio-")) return run
      const saved = path.join(dynamicWorkflowRunsDirectory(directory), run.runId)
      const launch = await Bun.file(path.join(saved, "launch.json")).json().catch(() => undefined)
      if (!Schema.is(Schema.Struct({ visual: Schema.Literal(true) }))(launch)) return run
      const { canvasRunOrigin } = await import("@/workbench/workflow")
      const source = await Bun.file(path.join(saved, "script.js")).slice(0, 64_000).text().catch(() => "")
      const canvas = canvasRunOrigin(source)
      return canvas ? { ...run, canvas } : run
    })))
    .then((runs) => runs.forEach((run) => store.hydrate(
      run.status === "running"
        ? {
            ...run,
            status: "killed",
            paused: false,
            agents: run.agents.map((agent) =>
              agent.status === "running" ? { ...agent, status: "done", resultKind: "stopped" } : agent,
            ),
          }
        : run,
    )))
    .catch(() => undefined)
  return { bus, store, loaded, listRuns: () => loaded.then(() => store.list()) }
}

export async function listDynamicWorkflowNames(directory: string) {
  const names = await Promise.all((["project", "personal"] as const).map(async (scope) => {
    const folder = workflowSaveDirectory(directory, scope, "dynamic")
    const entries = await listNamedWorkflows(folder)
    const visible = await Promise.all(entries.map(async (name) => {
      if (scope !== "project" || !/^studio-.+-[a-f0-9]{8}$/.test(name)) return name
      const file = await resolveNamedWorkflow(folder, name)
      const { canvasRunOrigin } = await import("@/workbench/workflow")
      return file && canvasRunOrigin(file.content) ? undefined : name
    }))
    return visible.filter((name) => name !== undefined)
  }))
  return [...new Set(names.flat())].sort()
}
