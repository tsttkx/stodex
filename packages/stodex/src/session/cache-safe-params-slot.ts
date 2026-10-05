/**
 * Session-scoped copy of CCB's post-turn cache-safe parameter slot.
 * A map is the Stodex boundary adaptation required for concurrent Sessions.
 */

import type { SessionID } from "./schema"
import type { CacheSafeParams } from "./forked-agent"

const snapshots = new Map<SessionID, CacheSafeParams>()

export function saveCacheSafeParams(sessionID: SessionID, params: CacheSafeParams | null) {
  if (params) {
    snapshots.set(sessionID, params)
    return
  }
  snapshots.delete(sessionID)
}

export function getLastCacheSafeParams(sessionID: SessionID) {
  return snapshots.get(sessionID) ?? null
}

export * as CacheSafeParamsSlot from "./cache-safe-params-slot"
