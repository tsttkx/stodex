export * as SessionLookup from "./session-lookup"

import { Database } from "bun:sqlite"
import { DatabaseFile } from "@stodex-ai/core/database/filename"
import { migrationIDs } from "@stodex-ai/core/database/migration-ids.gen"
import { directoryFromStorage, directoryToStorage } from "@stodex-ai/core/database/path-values"
import type { SessionID } from "@stodex-ai/schema/session-id"
import { SessionIDValue } from "@stodex-ai/schema/session-id-value"

// This is a read of durable placement, not a cache. Older schemas and transient
// read failures fall back to the existing database service and migration path.
function read<A>(query: (db: Database) => A, filename = DatabaseFile.path()): A | undefined {
  if (filename === ":memory:") return undefined
  try {
    const db = new Database(filename, { readonly: true, create: false })
    try {
      const completed = new Set(db.query<{ id: string }, []>("SELECT id FROM migration").all().map(row => row.id))
      if (!migrationIDs.every(id => completed.has(id))) return undefined
      return query(db)
    } finally {
      db.close()
    }
  } catch {
    return undefined
  }
}

export function latest(directory: string, filename?: string) {
  return read((db) => ({
    sessionID: db.query<{ id: string }, [string]>(
      "SELECT id FROM session WHERE directory = ? AND parent_id IS NULL AND time_archived IS NULL ORDER BY time_updated DESC, id DESC LIMIT 1",
    ).get(directoryToStorage(directory))?.id,
  }), filename)
}

export function placement(sessionID: SessionID, directory: string, filename?: string) {
  return read((db) => {
    const row = db.query<{ parent_id: string | null; metadata: string | null }, [string]>(
      "SELECT parent_id, metadata FROM session WHERE id = ?",
    ).get(sessionID)
    const metadata: unknown = row?.metadata == null ? undefined : JSON.parse(row.metadata)
    if (!row || row.parent_id || !metadata || typeof metadata !== "object" ||
      !("webSession" in metadata) || metadata.webSession !== true ||
      ("staticWorkflow" in metadata && metadata.staticWorkflow !== undefined) ||
      ("dynamicWorkflow" in metadata && metadata.dynamicWorkflow !== undefined) ||
      !("webHostSessionID" in metadata) || typeof metadata.webHostSessionID !== "string" ||
      !/^ses_[a-zA-Z0-9_-]+$/.test(metadata.webHostSessionID)) return { sessionID, directory }
    const owner = db.query<{ directory: string }, [string]>("SELECT directory FROM session WHERE id = ?")
      .get(metadata.webHostSessionID)
    if (!owner) return undefined
    return { sessionID: SessionIDValue.make(metadata.webHostSessionID), directory: directoryFromStorage(owner.directory) }
  }, filename)
}
