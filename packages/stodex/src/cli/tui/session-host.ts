import { Effect } from "effect"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { SessionHost } from "../session-host"

export async function prepare(input: {
  directory: string
  sessionID?: string
  continue?: boolean
  agent?: string
  worktree?: string
  onSpawn?: () => void
}) {
  const manager = SessionHost.manager({ onSpawn: input.onSpawn })
  const opened = new Map<SessionSchema.ID, Awaited<ReturnType<typeof SessionHost.attach>>>()
  const sessions = new Map<SessionSchema.ID, string>()
  const owners = new Map<SessionSchema.ID, SessionSchema.ID>()
  const connecting = new Map<SessionSchema.ID, Promise<{ url: string; headers: Readonly<Record<string, string>> }>>()
  const closing = new Map<SessionSchema.ID, Promise<void>>()
  let stopping: Promise<void> | undefined
  const host = {
    async connect(targetSessionID: string, directory: string) {
      const id = SessionSchema.ID.make(targetSessionID)
      if (stopping || closing.has(id)) throw new Error("The terminal connection is closing")
      const pending = connecting.get(id)
      if (pending) return pending
      const operation = (async () => {
        const placement = id === sessionID && !previous ? { sessionID: id, directory } : await webPlacement(id, directory)
        const connection = await Effect.runPromise(manager.ensure(placement))
        owners.set(id, connection.sessionID)
        if (sessions.has(id) && sessions.get(id) !== connection.hostID) {
          await opened.get(id)?.release()
          opened.delete(id)
          sessions.delete(id)
        }
        if (!opened.has(id))
          opened.set(
            id,
            await SessionHost.attach(connection.sessionID, {}, connection.hostID).catch((error: unknown) => {
              if (sessions.get(id) === connection.hostID) sessions.delete(id)
              throw error
            }),
          )
        sessions.set(id, connection.hostID)
        return { url: connection.url, headers: connection.headers }
      })().finally(() => connecting.delete(id))
      connecting.set(id, operation)
      return operation
    },
    async release(sessionID: string) {
      const id = SessionSchema.ID.make(sessionID)
      await connecting.get(id)
      await opened.get(id)?.release()
      opened.delete(id)
    },
    close(sessionID: string) {
      const id = SessionSchema.ID.make(sessionID)
      const pending = closing.get(id)
      if (pending) return pending
      const operation = (async () => {
        await connecting.get(id)?.catch(() => undefined)
        await host.release(id)
        const hostID = sessions.get(id)
        if (!hostID) return
        await Effect.runPromise(manager.stopIfUnattached(owners.get(id) ?? id, hostID))
        sessions.delete(id)
        owners.delete(id)
      })().finally(() => closing.delete(id))
      closing.set(id, operation)
      return operation
    },
  }
  const previous = input.sessionID ?? (input.continue ? await latest(input.directory) : undefined)
  const sessionID = previous ? SessionSchema.ID.make(previous) : SessionSchema.ID.create()
  const transport = await host.connect(sessionID, input.directory)
  if (!previous) {
    await (async () => {
      const response = await fetch(`${transport.url}/api/session`, {
        method: "POST",
        headers: { ...transport.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ id: sessionID, agent: input.agent, location: { directory: input.directory } }),
      })
      if (!response.ok) {
        throw new Error(`Could not create the session: ${await response.text()}`)
      }
    })().catch(async (error) => {
      await host.close(sessionID)
      throw error
    })
  }
  if (input.worktree !== undefined) {
    const response = await fetch(`${transport.url}/api/session/${sessionID}/worktree/enter`, {
      method: "POST",
      headers: { ...transport.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ ...(input.worktree ? { name: input.worktree } : {}) }),
    })
    if (!response.ok) {
      if (previous) await host.release(sessionID)
      if (!previous) await host.close(sessionID)
      throw new Error(`Could not enter worktree: ${await response.text()}`)
    }
  }
  return {
    ...transport,
    sessionID,
    host,
    stop() {
      if (stopping) return stopping
      stopping = Promise.allSettled([...new Set([...sessions.keys(), ...connecting.keys()])].map((id) => host.close(id)))
        .then((results) => {
          const failed = results.find((result) => result.status === "rejected")
          if (failed?.status === "rejected") throw failed.reason
        })
        .finally(() => {
          stopping = undefined
        })
      return stopping
    },
  }
}

async function webPlacement(sessionID: SessionSchema.ID, directory: string) {
  const { Database } = await import("@stodex-ai/core/database/database")
  const { SessionTable } = await import("@stodex-ai/core/session/sql")
  const { AppNodeBuilder } = await import("@stodex-ai/core/effect/app-node-builder")
  const { ManagedRuntime } = await import("effect")
  const { eq } = await import("drizzle-orm")
  const runtime = ManagedRuntime.make(AppNodeBuilder.build(Database.node))
  try {
    return await runtime.runPromise(Effect.gen(function* () {
      const database = yield* Database.Service
      const row = yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, sessionID)).get()
      const binding = row?.metadata?.webHostSessionID
      if (!row || row.parent_id || row.metadata?.webSession !== true ||
        row.metadata.staticWorkflow !== undefined || row.metadata.dynamicWorkflow !== undefined ||
        typeof binding !== "string" || !/^ses_[a-zA-Z0-9_-]+$/.test(binding)) return { sessionID, directory }
      const owner = yield* database.db.select({ directory: SessionTable.directory }).from(SessionTable)
        .where(eq(SessionTable.id, SessionSchema.ID.make(binding))).get()
      if (!owner) throw new Error("The Web session's host conversation is unavailable")
      return { sessionID: SessionSchema.ID.make(binding), directory: owner.directory }
    }))
  } finally {
    await runtime.dispose()
  }
}

async function latest(directory: string) {
  const { Database } = await import("@stodex-ai/core/database/database")
  const { SessionTable } = await import("@stodex-ai/core/session/sql")
  const { AppNodeBuilder } = await import("@stodex-ai/core/effect/app-node-builder")
  const { makeRuntime } = await import("@stodex-ai/core/effect/runtime")
  const { and, desc, eq, isNull } = await import("drizzle-orm")
  const runtime = makeRuntime(Database.Service, AppNodeBuilder.build(Database.node))
  return runtime.runPromise((database) =>
    database.db
      .select({ id: SessionTable.id })
      .from(SessionTable)
      .where(
        and(eq(SessionTable.directory, directory), isNull(SessionTable.parent_id), isNull(SessionTable.time_archived)),
      )
      .orderBy(desc(SessionTable.time_updated), desc(SessionTable.id))
      .limit(1)
      .get()
      .pipe(Effect.map((row) => row?.id)),
  )
}

export * as TuiSessionHost from "./session-host"
