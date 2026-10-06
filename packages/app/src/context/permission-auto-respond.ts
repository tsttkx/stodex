import { base64Encode } from "@stodex-ai/core/util/encode"
import { isPermissionMode } from "./permission-mode"

export function acceptKey(sessionID: string, directory?: string) {
  if (!directory) return sessionID
  return `${base64Encode(directory)}/${sessionID}`
}

export function directoryAcceptKey(directory: string) {
  return `${base64Encode(directory)}/*`
}

function accepted(autoAccept: Record<string, boolean>, sessionID: string, directory?: string) {
  const key = acceptKey(sessionID, directory)
  const directoryKey = directory ? directoryAcceptKey(directory) : undefined
  return (
    savedApproval(autoAccept, key) ??
    savedApproval(autoAccept, sessionID) ??
    (directoryKey ? savedApproval(autoAccept, directoryKey) : undefined)
  )
}

export function isDirectoryAutoAccepting(autoAccept: Record<string, boolean>, directory: string) {
  const key = directoryAcceptKey(directory)
  return savedApproval(autoAccept, key) ?? false
}

function savedApproval(autoAccept: Record<string, boolean>, key: string) {
  if (!Object.hasOwn(autoAccept, key)) return
  const value = autoAccept[key]
  return typeof value === "boolean" ? value : undefined
}

function sessionLineage(session: { id: string; parentID?: string }[], sessionID: string) {
  const parent = session.reduce((acc, item) => {
    if (item.parentID) acc.set(item.id, item.parentID)
    return acc
  }, new Map<string, string>())
  const seen = new Set([sessionID])
  const ids = [sessionID]

  for (const id of ids) {
    const parentID = parent.get(id)
    if (!parentID || seen.has(parentID)) continue
    seen.add(parentID)
    ids.push(parentID)
  }

  return ids
}

export function autoRespondsPermission(
  autoAccept: Record<string, boolean>,
  session: { id: string; parentID?: string; metadata?: Record<string, unknown> }[],
  permission: { sessionID: string },
  directory?: string,
) {
  const lineage = sessionLineage(session, permission.sessionID)
  // Server permission modes own approval. Stale browser auto-accept preferences
  // must not approve explicit asks or classifier fallback prompts.
  if (
    session.find((item) => item.id === permission.sessionID)?.metadata?.staticWorkflow === undefined &&
    lineage.some((id) => {
      const metadata = session.find((item) => item.id === id)?.metadata
      return metadata?.staticWorkflow === undefined && isPermissionMode(metadata?.permissionMode)
    })
  )
    return false
  const value = lineage
    .map((id) => accepted(autoAccept, id, directory))
    .find((item): item is boolean => item !== undefined)
  return value ?? false
}
