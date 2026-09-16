import { Effect } from "effect"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionHost } from "../session-host"

export async function prepare(input: {
  directory: string
  sessionID?: string
  continue?: boolean
  agent?: string
  worktree?: string
}) {
  const manager = SessionHost.manager()
  const opened = new Map<SessionSchema.ID, Awaited<ReturnType<typeof SessionHost.attach>>>()
  const sessions = new Set<SessionSchema.ID>()
  const host = {
    async connect(sessionID: string, directory: string) {
      const id = SessionSchema.ID.make(sessionID)
      const connection = await Effect.runPromise(manager.ensure({ sessionID: id, directory }))
      if (!opened.has(id)) opened.set(id, await SessionHost.attach(id))
      sessions.add(id)
      return { url: connection.url, headers: connection.headers }
    },
    async release(sessionID: string) {
      const id = SessionSchema.ID.make(sessionID)
      await opened.get(id)?.release()
      opened.delete(id)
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
      await host.release(sessionID)
      await Effect.runPromise(manager.stop(sessionID))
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
      await host.release(sessionID)
      if (!previous) await Effect.runPromise(manager.stop(sessionID))
      throw new Error(`Could not enter worktree: ${await response.text()}`)
    }
  }
  return {
    ...transport,
    sessionID,
    host,
    async stop() {
      for (const id of [...opened.keys()]) await host.release(id)
      const current = await Effect.runPromise(manager.list())
      for (const id of sessions) {
        if (current.some((host) => host.sessionID === id && !host.background)) await Effect.runPromise(manager.stop(id))
      }
    },
  }
}

async function latest(directory: string) {
  const { Database } = await import("@opencode-ai/core/database/database")
  const { SessionTable } = await import("@opencode-ai/core/session/sql")
  const { AppNodeBuilder } = await import("@opencode-ai/core/effect/app-node-builder")
  const { makeRuntime } = await import("@opencode-ai/core/effect/runtime")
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
