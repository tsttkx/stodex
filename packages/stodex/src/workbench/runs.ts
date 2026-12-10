import { getDynamicWorkflowState } from "@/dynamic-workflow/state"
import { createHash } from "node:crypto"
import { lstat, realpath } from "node:fs/promises"
import path from "node:path"
import type { Workbench } from "@stodex-ai/schema/workbench"
import { requireWorkflowRunId } from "@stodex-ai/workflow-engine/paths"
import { dynamicWorkflowRunsDirectory } from "@/dynamic-workflow/persistence"
import type { DynamicWorkflowRunProgress } from "@/dynamic-workflow/progress"
import { readPublication, readWorkbench, WorkbenchConflict } from "./store"
import { canvasRunGraph, canvasRunOrigin, checkCanvasWorkflow, setCanvasRunMode } from "./workflow"

export async function prepareCanvasRun(directory: string, input: {
  id: string
  mode: "draft" | "published"
  args: unknown
  expectedRevision?: string
  nodeID?: string
}) {
  if (JSON.stringify(input.args).length > 120_000) throw new Error("Workflow input exceeds 120,000 characters")
  const item = await readWorkbench(directory, input.id)
  if (item.data.kind !== "workflow") throw new Error("This item is not a workflow")
  if (input.mode === "published") {
    if (input.nodeID) throw new Error("Single-step testing requires a draft")
    const saved = await readPublication(directory, item.id)
    if (!saved) throw new Error("Publish the workflow before running the published version")
    if (input.expectedRevision && saved.publication.revision !== input.expectedRevision)
      throw new WorkbenchConflict("The published version changed. Refresh the publication and retry.")
    await checkFilmDependency(canvasRunGraph(saved.source))
    return { script: setCanvasRunMode(saved.source, input.mode), args: input.args, maxConcurrency: saved.maxConcurrency }
  }
  if (item.revision !== input.expectedRevision) throw new WorkbenchConflict("The draft changed. Save it and retry.")
  const compiled = await checkCanvasWorkflow(item, input.nodeID)
  await checkFilmDependency(input.nodeID ? canvasRunGraph(compiled.source) : item.data)
  return {
    script: setCanvasRunMode(compiled.source, input.mode),
    args: input.args,
    maxConcurrency: item.data.settings?.maxConcurrency,
  }
}

async function checkFilmDependency(graph: Workbench.Workflow | undefined) {
  if (!graph || ![graph, ...Object.values(graph.scopes ?? {})].some(scope => scope.nodes.some(node => node.config?.filmDelivery))) return
  const { workflowFilmProbe } = await import("./film-delivery")
  await workflowFilmProbe()
}

type CanvasQuery = { id?: string; runId?: string; snapshot?: "true" }
type CanvasRuns = { runs: (DynamicWorkflowRunProgress & { runDirectory: string })[]; snapshot?: Workbench.Workflow }

// Use the owning project for snapshots, playback, and run controls even when the template is opened elsewhere.
export async function listSharedCanvasRuns(current: string, known: Iterable<string>, query: CanvasQuery & { id: string }): Promise<CanvasRuns> {
  const projects = new Map<string, string>()
  for (const value of [current, ...known]) {
    if (value === "/" || !path.isAbsolute(value)) continue
    const directory = path.resolve(value)
    const key = process.platform === "win32" ? directory.toLowerCase() : directory
    if (!projects.has(key)) projects.set(key, directory)
  }
  const directories = [...projects.values()]
  const merged = new Map<string, CanvasRuns["runs"][number]>()
  for (let offset = 0; offset < directories.length; offset += 6) {
    const pages = await Promise.all(directories.slice(offset, offset + 6).map(async directory => {
      const folder = dynamicWorkflowRunsDirectory(directory)
      // Skip offline projects and avoid permanently initializing empty stores for unrelated directories.
      if (directory !== current && !(await lstat(folder).catch(() => undefined))?.isDirectory()) return
      return listCanvasRuns(directory, query)
    }))
    for (const page of pages) {
      if (!page) continue
      if (query.runId && page.runs.length) return page
      for (const run of page.runs) if (!merged.has(run.runId)) merged.set(run.runId, run)
    }
  }
  return { runs: [...merged.values()].sort((a, b) => b.startedAt - a.startedAt || b.runId.localeCompare(a.runId)) }
}

export async function listCanvasRuns(
  directory: string,
  query: CanvasQuery,
): Promise<CanvasRuns> {
  const state = getDynamicWorkflowState(directory)
  if (query.runId) {
    await state.loaded
    const run = state.store.get(query.runId)
    if (!run?.canvas || (query.id && run.canvas.itemID !== query.id)) return { runs: [] }
    const snapshot = query.snapshot === "true" ? await readCanvasRunGraph(directory, run) : undefined
    return { runs: [{ ...run, runDirectory: directory }], ...(snapshot ? { snapshot } : {}) }
  }
  const runs = await state.listRuns()
  return {
    runs: runs
      .filter((run) => run.canvas && (!query.id || run.canvas.itemID === query.id))
      .sort((left, right) => right.startedAt - left.startedAt || right.runId.localeCompare(left.runId))
      .map(({ returnValue, ...run }) => ({
        ...run,
        runDirectory: directory,
        nodeTrace: run.nodeTrace?.map(({ input, output, ...metadata }) => metadata),
      })),
  }
}

export async function readCanvasRunGraph(directory: string, run: DynamicWorkflowRunProgress) {
  const root = await realpath(directory)
  const file = path.join(dynamicWorkflowRunsDirectory(root), requireWorkflowRunId(run.runId), "script.js")
  const actual = await realpath(file).catch(() => undefined)
  if (!actual || path.relative(actual, file) !== "") return
  const info = await lstat(file).catch(() => undefined)
  if (!info?.isFile() || info.size > 1_000_000) return
  const source = await Bun.file(file).slice(0, 1_000_000).text().catch(() => "")
  const origin = canvasRunOrigin(source)
  if (origin?.itemID !== run.canvas?.itemID || origin?.revision !== run.canvas?.revision) return
  return canvasRunGraph(source)
}

export async function stopCanvasRun(directory: string, runId: string, sessionID?: string) {
  const { runs } = await listCanvasRuns(directory, { runId })
  const run = runs[0]
  if (!run?.hostSessionID || (sessionID && run.hostSessionID !== sessionID) || run.status !== "running")
    return { ok: false, reason: "No active canvas workflow run was found" }
  const { getDynamicWorkflowRuntime } = await import("@/dynamic-workflow/runtime")
  return getDynamicWorkflowRuntime(directory).control({ action: "kill", runId }, run.hostSessionID)
}

/** One shared page and one experience draft per run. Retrying a delivery must preserve subsequent human edits. */
export function canvasDeliveryID(run: DynamicWorkflowRunProgress, kind: "page" | "experience") {
  const hash = createHash("sha256").update(JSON.stringify([run.runId, kind])).digest("hex")
  const uuid = [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join("-")
  return `wsi_${run.startedAt.toString(16).padStart(12, "0")}_${uuid}`
}
