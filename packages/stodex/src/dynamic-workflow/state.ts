import path from "node:path"
import { listNamedWorkflows } from "@stodex-ai/workflow-engine/named"
import { listPersistedDynamicWorkflowRuns } from "./persistence"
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
  const names = await Promise.all((["project", "personal"] as const).map((scope) =>
    listNamedWorkflows(workflowSaveDirectory(directory, scope, "dynamic")),
  ))
  return [...new Set(names.flat())].sort()
}
