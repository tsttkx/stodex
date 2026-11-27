import type { Part, SnapshotFileDiff } from "@stodex-ai/sdk/v2"
import { structuredPatch } from "diff"
import { createSignal, type Accessor } from "solid-js"
import { summarizeWrite, type WriteRevision } from "./write-patch"
import { webToolFileKey } from "./web-tool-files"

export type WebTurnDiff = SnapshotFileDiff & { file: string; edits?: WebTurnDiff[]; pending?: boolean }

const writes = new WeakMap<object, {
  file: string
  before: string | null
  after: string
  created: boolean
  read: Accessor<WebTurnDiff | undefined>
  ready?: Promise<void>
}>()

export function webTurnDiffs(parts: Part[], options?: { showPending?: boolean; wait?: Promise<void>[] }) {
  const files: WebTurnDiff[] = []
  parts.forEach((part) => {
    if (
      part.type !== "tool" ||
      part.state.status !== "completed" ||
      !["edit", "write", "apply_patch"].includes(part.tool)
    )
      return
    const metadata = part.state.metadata
    // Native Write persists the two revisions rather than a files[] patch.
    // Use the recorded revisions: the file on disk may have changed since.
    if (part.tool === "write" && !metadata.filediff && !Array.isArray(metadata.files)) {
      const entry = writtenFileDiff(metadata)
      if (!entry) return
      if (entry.ready && options?.wait) options.wait.push(entry.ready)
      const diff = entry.read()
      if (diff && (!diff.pending || options?.showPending)) files.push(diff)
      return
    }
    const values: unknown[] = Array.isArray(metadata.files)
      ? metadata.files
      : metadata.filediff
        ? [metadata.filediff]
        : []
    values.forEach((value) => {
      if (!value || typeof value !== "object") return
      const record = value as Record<string, unknown>
      const file = record.movePath ?? record.file ?? record.relativePath ?? record.filePath
      const patch = record.patch ?? record.diff
      if (
        typeof file !== "string" ||
        typeof patch !== "string" ||
        typeof record.additions !== "number" ||
        typeof record.deletions !== "number"
      )
        return
      files.push({ file, patch, additions: record.additions, deletions: record.deletions })
    })
  })
  return mergeWebDiffs(files)
}

function writtenFileDiff(metadata: Record<string, unknown>) {
  const file = metadata.resource ?? metadata.filePath
  const before = metadata.originalFile
  const after = metadata.content
  const created = metadata.type === "create"
  if (typeof file !== "string" || typeof after !== "string" || (before !== null && typeof before !== "string")) return

  // The transcript, change list and file card all read the same persisted revisions.
  // A reconciled store can retain the metadata object's identity across an update.
  const cached = writes.get(metadata)
  if (cached && cached.file === file && cached.before === before && cached.after === after && cached.created === created)
    return cached
  const revision = { file, before: before ?? "", after, created }
  const [read, setDiff] = createSignal<WebTurnDiff>()
  const entry = { file, before, after, created, read, ready: undefined as Promise<void> | undefined }
  writes.set(metadata, entry)
  if (!created && revision.before === after) return entry
  // Bound synchronous work even for files consisting of many very short lines.
  if (revision.before.length + after.length <= 1024) {
    setDiff(summarizeWrite(revision, structuredPatch(file, file, revision.before, after)))
    return entry
  }
  setDiff({ file, patch: "", additions: 0, deletions: 0, pending: true })
  entry.ready = backgroundPatch(revision).then((diff) => { setDiff(diff) })
  return entry
}

// Archive queries need the finished patches even when no reactive view is mounted.
export async function resolvedWebTurnDiffs(parts: Part[]) {
  const wait: Promise<void>[] = []
  const files = webTurnDiffs(parts, { wait })
  if (!wait.length) return files
  await Promise.all(wait)
  return webTurnDiffs(parts)
}

type WriteResult = ReturnType<typeof summarizeWrite>
let worker: Worker | undefined
let sequence = 0
const jobs = new Map<number, { resolve: (diff: WriteResult) => void; reject: (reason: Error) => void }>()

function backgroundPatch(revision: WriteRevision) {
  return new Promise<WriteResult>((resolve, reject) => {
    if (!worker) {
      worker = new Worker(new URL("./write-patch.worker.ts", import.meta.url), { type: "module" })
      worker.onmessage = (event: MessageEvent<{ id: number; diff: WriteResult }>) => {
        jobs.get(event.data.id)?.resolve(event.data.diff)
        jobs.delete(event.data.id)
      }
      worker.onerror = (error) => {
        worker?.terminate()
        worker = undefined
        for (const job of jobs.values()) job.reject(new Error(error.message))
        jobs.clear()
      }
    }
    const id = ++sequence
    worker.postMessage({ id, revision })
    jobs.set(id, { resolve, reject })
  }).catch(() => new Promise<WriteResult>((resolve) => {
    // Embedded hosts without module workers still yield between diff steps.
    structuredPatch(revision.file, revision.file, revision.before, revision.after, undefined, undefined,
      (patch) => resolve(summarizeWrite(revision, patch)))
  }))
}

export function mergeWebDiffs(diffs: (SnapshotFileDiff & { edits?: WebTurnDiff[]; pending?: boolean })[], directory?: string) {
  const files = new Map<string, WebTurnDiff>()
  for (const diff of diffs) {
    if (!diff.file) continue
    const edit = { ...diff, file: diff.file }
    const key = directory ? webToolFileKey(edit.file, directory) : edit.file
    const previous = files.get(key)
    // Keep individual patches: subsequent edits apply to different file revisions.
    files.set(
      key,
      previous
        ? {
            file: previous.file,
            additions: previous.additions + edit.additions,
            deletions: previous.deletions + edit.deletions,
            patch: "",
            ...(previous.pending || edit.pending ? { pending: true } : {}),
            edits: [...(previous.edits ?? [previous]), ...(edit.edits ?? [edit])],
          }
        : edit,
    )
  }
  return [...files.values()]
}
