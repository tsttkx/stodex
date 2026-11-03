import path from "node:path"
import { lstat, mkdir, open } from "node:fs/promises"
import { Global } from "@stodex-ai/core/global"
import { Flock } from "@stodex-ai/core/util/flock"
import { WORKFLOW_SCRIPT_EXTENSIONS } from "@stodex-ai/workflow-engine/constants"
import { requireWorkflowRunId } from "@stodex-ai/workflow-engine/paths"
import { dynamicWorkflowRunsDirectory } from "./persistence"

export type WorkflowSaveInput = {
  runId: string
  kind: "dynamic" | "static"
  name: string
  scope: "project" | "personal"
}

export function workflowSaveDirectory(
  directory: string,
  scope: WorkflowSaveInput["scope"],
  kind: WorkflowSaveInput["kind"],
) {
  return path.join(
    scope === "project" ? path.join(directory, ".stodex") : Global.make().config,
    kind === "dynamic" ? "workflows" : "static-workflows",
  )
}

export async function saveWorkflow(directory: string, input: WorkflowSaveInput) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(input.name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(input.name))
    throw new Error("Workflow name must contain only letters, numbers, hyphens or underscores")
  const content =
    input.kind === "dynamic" ? await readScript(directory, input.runId) : await readGraph(directory, input.runId)
  // Static/Dynamic and both scopes share a command name. Serialize its check and creation across processes.
  const key = path.join(Global.make().config, "workflow-save", input.name)
  return Flock.withLock(
    process.platform === "win32" ? key.toLowerCase() : key,
    async () => {
      const folder = workflowSaveDirectory(directory, input.scope, input.kind)
      const target = path.join(folder, `${input.name}.${input.kind === "dynamic" ? "js" : "json"}`)
      if (input.scope === "project") await rejectSymlink(path.join(directory, ".stodex"))
      await rejectSymlink(folder)
      await requireAvailableName(directory, input)
      await mkdir(folder, { recursive: true })
      await rejectSymlink(folder)
      await rejectSymlink(target)
      // Exclusive creation also protects against files created outside the save API after the namespace check.
      const file = await open(target, "wx")
      try {
        await file.writeFile(content, "utf8")
      } finally {
        await file.close()
      }
      return { path: target }
    },
    { timeoutMs: 10_000 },
  )
}

async function requireAvailableName(directory: string, input: WorkflowSaveInput) {
  const scopes = input.scope === "project" ? (["project"] as const) : (["project", "personal"] as const)
  for (const scope of scopes) {
    const candidates = [
      ...WORKFLOW_SCRIPT_EXTENSIONS.map((extension) =>
        path.join(workflowSaveDirectory(directory, scope, "dynamic"), `${input.name}${extension}`),
      ),
      path.join(workflowSaveDirectory(directory, scope, "static"), `${input.name}.json`),
    ]
    const conflict = (
      await Promise.all(
        candidates.map(async (target) => {
          const stat = await lstat(target).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return undefined
            throw error
          })
          return stat ? target : undefined
        }),
      )
    ).find((target) => target !== undefined)
    if (conflict) throw new Error(`Workflow name "${input.name}" is already used by ${conflict}. Choose another name.`)
  }
}

async function readScript(directory: string, runId: string) {
  const { parseScript } = await import("@stodex-ai/workflow-engine")
  const source = await Bun.file(
    path.join(dynamicWorkflowRunsDirectory(directory), requireWorkflowRunId(runId), "script.js"),
  ).text()
  parseScript(source)
  return source
}

async function readGraph(directory: string, executionID: string) {
  const { getCoordinatorExecution, readTaskGraph } = await import("@/tool/coordinator-state")
  const execution = getCoordinatorExecution(directory, executionID)
  if (!execution) throw new Error("Static Workflow does not exist")
  const graph = readTaskGraph(execution)
  if (!graph) throw new Error("Static Workflow has no published task graph to save")
  // Persist the reusable specification, never dispatch leases, attempts, or evidence from this run.
  return (
    JSON.stringify(
      {
        version: graph.version,
        cost_justification: graph.cost_justification,
        phases: graph.phases?.map((phase) => ({
          id: phase.id,
          name: phase.name,
          milestone_review: phase.milestone_review,
        })),
        tasks: graph.tasks.map((task) => ({
          id: task.id,
          type: task.type,
          title: task.title,
          description: task.description,
          prompt: task.prompt,
          phase: task.phase,
          dependencies: task.dependencies,
          verification_mode: task.verification_mode,
          review_mode: task.review_mode,
          domain_ref: task.domain_ref,
          acceptance_criteria: task.acceptance_criteria,
          outputs: task.outputs,
          constraints: task.constraints,
        })),
      },
      null,
      2,
    ) + "\n"
  )
}

async function rejectSymlink(target: string) {
  const stat = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (stat?.isSymbolicLink()) throw new Error(`Cannot save through a symbolic link: ${target}`)
}
