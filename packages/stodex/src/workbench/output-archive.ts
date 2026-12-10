import path from "node:path"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { lstat, realpath } from "node:fs/promises"
import type { Workbench } from "@stodex-ai/schema/workbench"
import { Flock } from "@stodex-ai/core/util/flock"
import type { DynamicWorkflowRunProgress } from "@/dynamic-workflow/progress"
import { initializePersonalLibrary } from "./personal-library"
import { checkPath, saveWorkbench, saveLibraryBytes } from "./store"
import { readCanvasRunGraph } from "./runs"

export async function archiveWorkflowOutputs(
  dataDirectory: string, directory: string, run: DynamicWorkflowRunProgress,
  authorize: (file: string) => Promise<void>,
): Promise<Workbench.OutputArchive | undefined> {
  if (!run.canvas || run.status !== "completed") return
  const graph = await readCanvasRunGraph(directory, run)
  if (!graph?.settings?.archiveOutputs) return
  const library = await initializePersonalLibrary(dataDirectory)
  const origin = run.canvas
  const root = await realpath(directory)
  const id = (key: string, timestamp = 0) => {
    const hash = createHash("sha256").update(key).digest("hex")
    return `wsi_${timestamp.toString(16).padStart(12, "0")}_${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`
  }
  const persistedID = async (key: string, timestamp: number) => {
    // Earlier releases used zero-time IDs. Reuse them on retries, including items in trash;
    // saveWorkbench will validate their identity and must not resurrect or duplicate them.
    const legacy = id(key)
    const file = path.join(library, ".stodex", "workspace", "items", `${legacy}.json`)
    await checkPath(library, file)
    return await Bun.file(file).exists() ? legacy : id(key, timestamp)
  }
  const delivery = async (key: string) => ({ id: await persistedID(`${run.runId}:${key}`, run.startedAt), sourceRun: {
    runId: run.runId, itemID: origin.itemID, revision: origin.revision,
  } })
  // Serialize retries of the same run, including file copies before their item is committed.
  return Flock.withLock(path.join(library, ".stodex", `archive-${id(run.runId)}.lock`), async () => {
    // Library pagination orders IDs, so preserve the workflow/run creation time in new IDs.
    const workflowID = await persistedID(`archive-workflow:${origin.itemID}`, Number.parseInt(origin.itemID.slice(4, 16), 16))
    const workflow = await saveWorkbench(library, {
      title: (origin.title || run.workflowName).slice(0, 200), description: "工作流运行产物", data: { kind: "folder" },
    }, { delivery: { id: workflowID, sourceRun: { runId: `archive:${origin.itemID}`, itemID: origin.itemID, revision: origin.revision } } })
    const folder = await saveWorkbench(library, {
      title: `${new Date(run.startedAt).toISOString().replace("T", " ").slice(0, 19)} · ${run.runId.slice(-8)}`,
      description: `来源项目：${root}\n运行：${run.runId}`, parentID: workflow.id,
      sourceSessionID: run.hostSessionID, data: { kind: "folder" },
    }, { delivery: await delivery("folder") })
    const errors: string[] = []
    let count = 0
    const summary = typeof run.returnValue === "string" ? run.returnValue : JSON.stringify(run.returnValue ?? null, null, 2)
    await saveWorkbench(library, {
      title: "运行结果", description: "本次工作流返回的结果", parentID: folder.id, sourceSessionID: run.hostSessionID,
      data: { kind: "page", content: summary.slice(0, 120_000) + (summary.length > 120_000 ? "\n\n（完整结果请查看运行日志）" : "") },
    }, { delivery: await delivery("result") })
    count++
    const files = new Map<string, string>()
    const visit = (value: unknown, depth = 0) => {
      if (!value || typeof value !== "object" || depth > 20) return
      if (Array.isArray(value)) { value.forEach(item => visit(item, depth + 1)); return }
      const record = value as Record<string, unknown>
      const source = typeof record.path === "string" ? record.path : typeof record.filePath === "string" ? record.filePath : undefined
      if (source && !/^[a-z]+:\/\//i.test(source)) files.set(path.resolve(root, source), typeof record.name === "string" ? record.name : path.basename(source))
      Object.values(record).forEach(item => visit(item, depth + 1))
    }
    visit(run.returnValue)
    if (files.size > 100) errors.push("返回文件超过 100 个，本次仅归档前 100 个文件。")
    for (const [file, name] of [...files].slice(0, 100)) {
      try {
        await checkPath(root, file)
        const stat = await lstat(file)
        if (!stat.isFile() || stat.nlink !== 1) throw new Error("只接受本项目内的普通文件")
        await authorize(file)
        async function* bytes() { yield* createReadStream(file, { highWaterMark: 1024 * 1024 }) }
        await saveLibraryBytes(library, {
          filename: path.basename(file), title: name.slice(0, 200), description: `来源：${path.relative(root, file)}`,
          parentID: folder.id, sourceSessionID: run.hostSessionID, bytes: bytes(),
        }, undefined, await delivery(`file:${path.relative(root, file)}`))
        count++
      } catch (error) { errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`) }
    }
    return { status: errors.length ? "partial" : "completed", directory: library, folderID: folder.id, count, errors }
  }, { timeoutMs: 120_000 })
}
