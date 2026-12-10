import type { Workbench } from "@stodex-ai/schema/workbench"
import type { WorkbenchSave } from "@stodex-ai/sdk/v2"
import { formatServerError, isConflictError } from "../../utils/server-errors"

export type PendingDraftSave = {
  id: string
  snapshot?: WorkbenchSave
  snapshots?: WorkbenchSave[]
}

export function pendingSnapshotsOf(pending?: PendingDraftSave): WorkbenchSave[] {
  if (!pending) return []
  const list: WorkbenchSave[] = []
  if (pending.snapshots?.length) list.push(...pending.snapshots)
  if (pending.snapshot && !list.some((item) => sameJsonValue(item, pending.snapshot))) list.push(pending.snapshot)
  return list
}

export function appendPendingSnapshot(pending: PendingDraftSave | undefined, id: string, snapshot: WorkbenchSave): PendingDraftSave {
  const existing = pending?.id === id ? pendingSnapshotsOf(pending) : []
  const earlier = existing.filter(item => !sameJsonValue(item, snapshot))
  return { id, snapshot, snapshots: earlier }
}

export async function submitWorkbenchDraft(input: {
  id: string
  value: WorkbenchSave
  pending?: PendingDraftSave
  read: () => Promise<Workbench.Item>
  write: (body: WorkbenchSave) => Promise<Workbench.Item>
  record: (pending: PendingDraftSave) => void | Promise<void>
  conflict: () => Error
}) {
  const history = pendingSnapshotsOf(input.pending)
  const read = () => input.read().catch((error: unknown) => {
    if (isMissingWorkbenchItemError(error)) return undefined
    throw error
  })
  let body: WorkbenchSave = { ...input.value, id: input.id }
  let pending = input.pending
  if (history.length) {
    const remote = await read()
    if (remote) {
      const status = matchRemoteSavedItem(remote, body, history)
      if (status === "matched") return remote
      if (status === "conflict") throw input.conflict()
      body = { ...body, expectedRevision: remote.revision }
      // A confirmed revision supersedes all older unacknowledged writes.
      pending = undefined
    } else {
      body = { ...body, expectedRevision: undefined }
    }
  }
  const record = (request: WorkbenchSave) => {
    pending = appendPendingSnapshot(pending, input.id, request)
    return input.record(pending)
  }
  await record(body)
  try {
    return await input.write(body)
  } catch (error) {
    const remote = await read().catch(() => { throw error })
    if (!remote) {
      if (!body.expectedRevision || !isConflictError(error)) throw error
      body = { ...body, expectedRevision: undefined }
    } else {
      const status = matchRemoteSavedItem(remote, body, history)
      if (status === "matched") return remote
      if (status === "conflict") throw input.conflict()
      if (status !== "previous") throw error
      body = { ...body, expectedRevision: remote.revision }
    }
    await record(body)
    return input.write(body)
  }
}

export function isMissingWorkbenchItemError(error: unknown): boolean {
  const body = error instanceof Error && error.cause && typeof error.cause === "object" && "body" in error.cause
    ? error.cause.body : error
  const message = formatServerError(body)
  return /^Workspace item (?:was )?not found[.!]?$/i.test(message)
    || /\bENOENT\b.*[\\/]workspace[\\/]items[\\/]wsi_[\da-f]{12}_[\da-f-]{36}\.json\b/i.test(message)
}

export function createWorkbenchItemID() {
  return `wsi_${Date.now().toString(16).padStart(12, "0")}_${crypto.randomUUID()}`
}

export function sameJsonValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (typeof left !== typeof right || left === null || right === null) return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((item, index) => sameJsonValue(item, right[index]))
  }
  if (typeof left === "object" && typeof right === "object") {
    const leftEntries = Object.entries(left as Record<string, unknown>).filter(([, value]) => value !== undefined)
    const rightRecord = right as Record<string, unknown>
    const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined)
    if (leftEntries.length !== rightKeys.length) return false
    return leftEntries.every(([key, value]) => Object.hasOwn(rightRecord, key) && sameJsonValue(value, rightRecord[key]))
  }
  return false
}

export function isSameSavedContent(submitted: WorkbenchSave, remote: Workbench.Item): boolean {
  return (
    remote.title === submitted.title.trim() &&
    remote.description === submitted.description &&
    (remote.parentID ?? null) === (submitted.parentID ?? null) &&
    sameJsonValue(submitted.data, remote.data)
  )
}

export function matchRemoteSavedItem(
  remote: Workbench.Item,
  submitted: WorkbenchSave,
  previous?: WorkbenchSave | readonly WorkbenchSave[],
): "matched" | "previous" | "conflict" | "unchanged" {
  if (submitted.expectedRevision !== undefined && remote.revision === submitted.expectedRevision) return "unchanged"
  if (isSameSavedContent(submitted, remote)) return "matched"
  const history = Array.isArray(previous) ? previous : previous ? [previous] : []
  if (history.some((item) => isSameSavedContent(item, remote))) return "previous"
  if (history.some(item => item.expectedRevision === remote.revision)) return "unchanged"
  return "conflict"
}
