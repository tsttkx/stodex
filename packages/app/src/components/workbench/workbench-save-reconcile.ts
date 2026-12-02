import type { Workbench } from "@stodex-ai/schema/workbench"
import type { WorkbenchSave } from "@stodex-ai/sdk/v2"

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
  const next = existing.some((item) => sameJsonValue(item, snapshot))
    ? existing
    : [...existing.slice(-7), snapshot]
  return { id, snapshot, snapshots: next }
}

export function isMissingWorkbenchItemError(error: unknown): boolean {
  const message = error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : typeof error === "object" && error !== null
        ? String(
            ("message" in error && typeof error.message === "string" ? error.message : "") ||
            ("data" in error && typeof error.data === "object" && error.data !== null && "message" in error.data && typeof error.data.message === "string"
              ? error.data.message
              : ""),
          )
        : ""
  return /not found|ENOENT/i.test(message)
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
  return "conflict"
}
