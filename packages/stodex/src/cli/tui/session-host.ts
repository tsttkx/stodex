import type { SessionID } from "@stodex-ai/schema/session-id"
import type { SessionV2Info } from "@stodex-ai/sdk/v2"
import { SessionIDValue } from "@stodex-ai/schema/session-id-value"
import { SessionHostControl } from "../session-host-control"

export async function prepare(input: {
  directory: string
  sessionID?: string
  continue?: boolean
  agent?: string
  worktree?: string
  onSpawn?: () => void
  signal?: AbortSignal
}) {
  input.signal?.throwIfAborted()
  const initializing = { active: true }
  const spawned: { initial?: { sessionID: SessionID; hostID: string } } = {}
  const manager = SessionHostControl.manager({ prepareStartup: input.worktree === undefined, onSpawn: (host) => {
    if (initializing.active) spawned.initial = host
    input.onSpawn?.()
  } })
  const opened = new Map<SessionID, Awaited<ReturnType<typeof SessionHostControl.attach>>>()
  const sessions = new Map<SessionID, string>()
  const owners = new Map<SessionID, SessionID>()
  // Adjacent connects coalesce. A release between connects is an ownership
  // boundary: the later connect must wait for it and acquire a live lease.
  const operations = new Map<SessionID,
    | { type: "connect"; pending: Promise<{ url: string; headers: Readonly<Record<string, string>> }> }
    | { type: "release"; pending: Promise<void> }
  >()
  const closing = new Map<SessionID, Promise<void>>()
  let stopping: Promise<void> | undefined
  const host = {
    async connect(targetSessionID: string, directory: string) {
      const id = SessionIDValue.make(targetSessionID)
      if (stopping || closing.has(id)) throw new Error("The terminal connection is closing")
      const previousOperation = operations.get(id)
      if (previousOperation?.type === "connect") return previousOperation.pending
      const operation = (async () => {
        if (previousOperation) await previousOperation.pending
        const signal = initializing.active ? input.signal : undefined
        signal?.throwIfAborted()
        const placement = id === sessionID && !previous ? { sessionID: id, directory } : await webPlacement(id, directory, signal)
        const current = opened.get(id)
        const hostID = sessions.get(id)
        const { connection, lease } = await hostOperation(manager.connect(placement, signal,
          current && hostID ? { hostID, lease: current } : undefined,
        ), signal)
        if (current && current !== lease) {
          await current.release().catch(async (error: unknown) => {
            await lease.release()
            throw error
          })
        }
        owners.set(id, connection.sessionID)
        opened.set(id, lease)
        sessions.set(id, connection.hostID)
        if (signal?.aborted) {
          await opened.get(id)?.release()
          opened.delete(id)
          signal.throwIfAborted()
        }
        return { url: connection.url, headers: connection.headers }
      })().finally(() => {
        if (operations.get(id)?.pending === operation) operations.delete(id)
      })
      operations.set(id, { type: "connect", pending: operation })
      return operation
    },
    async release(sessionID: string) {
      const id = SessionIDValue.make(sessionID)
      const previousOperation = operations.get(id)
      if (previousOperation?.type === "release") return previousOperation.pending
      const operation = (async () => {
        if (previousOperation) await previousOperation.pending
        await opened.get(id)?.release()
        opened.delete(id)
      })().finally(() => {
        if (operations.get(id)?.pending === operation) operations.delete(id)
      })
      operations.set(id, { type: "release", pending: operation })
      return operation
    },
    close(sessionID: string) {
      const id = SessionIDValue.make(sessionID)
      const pending = closing.get(id)
      if (pending) return pending
      const operation = (async () => {
        await operations.get(id)?.pending.catch(() => undefined)
        await host.release(id)
        const hostID = sessions.get(id)
        if (!hostID) return
        await hostOperation(manager.stopIfUnattached(owners.get(id) ?? id, hostID))
        sessions.delete(id)
        owners.delete(id)
      })().finally(() => closing.delete(id))
      closing.set(id, operation)
      return operation
    },
  }
  const previous = input.sessionID ?? (input.continue ? await latest(input.directory, input.signal) : undefined)
  const sessionID = previous ? SessionIDValue.make(previous) : SessionIDValue.create()
  try {
    const transport = await host.connect(sessionID, input.directory)
    let created: SessionV2Info | undefined
    if (!previous) {
      await (async () => {
        const response = await fetch(`${transport.url}/api/session`, {
          method: "POST",
          signal: input.signal,
          headers: { ...transport.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ id: sessionID, agent: input.agent, location: { directory: input.directory } }),
        })
        if (!response.ok) {
          throw new Error(`Could not create the session: ${await response.text()}`)
        }
        if (input.worktree === undefined) {
          const body: { data?: SessionV2Info } | undefined = await response.json().catch(() => undefined)
          if (body?.data?.id === sessionID && typeof body.data.location?.directory === "string") created = body.data
        }
      })().catch(async (error) => {
        await host.close(sessionID)
        throw error
      })
    }
    if (input.worktree !== undefined) {
      const response = await fetch(`${transport.url}/api/session/${sessionID}/worktree/enter`, {
        method: "POST",
        signal: input.signal,
        headers: { ...transport.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ ...(input.worktree ? { name: input.worktree } : {}) }),
      })
      if (!response.ok) {
        if (previous) await host.release(sessionID)
        if (!previous) await host.close(sessionID)
        throw new Error(`Could not enter worktree: ${await response.text()}`)
      }
    }
    input.signal?.throwIfAborted()
    return {
      ...transport,
      sessionID,
      createdHost: Boolean(spawned.initial),
      takeCreatedSession() {
        const session = created
        created = undefined
        return session
      },
      host,
      stop() {
        if (stopping) return stopping
        stopping = Promise.allSettled([...new Set([...sessions.keys(), ...operations.keys()])].map((id) => host.close(id)))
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
  } catch (error) {
    const released = await Promise.allSettled([...opened.values()].map((lease) => lease.release()))
    const failures: unknown[] = released.flatMap((result) => result.status === "rejected" ? [result.reason] : [])
    if (spawned.initial) {
      // The spawn identity is recorded before ensure resolves. It remains
      // available if cancellation wins the handoff after the host is ready.
      await hostOperation(manager.stopIfUnattached(spawned.initial.sessionID, spawned.initial.hostID))
        .catch((failure: unknown) => { failures.push(failure) })
    }
    if (failures.length) throw new AggregateError([error, ...failures], "Terminal preparation cleanup failed")
    throw error
  } finally {
    initializing.active = false
  }
}

async function hostOperation<A>(operation: Promise<A>, signal?: AbortSignal): Promise<A> {
  return operation.catch(async (cause: unknown) => {
    const { SessionHost } = await import("../session-host")
    return SessionHost.failed(cause, signal)
  })
}

async function webPlacement(sessionID: SessionID, directory: string, signal?: AbortSignal) {
  const { SessionLookup } = await import("./session-lookup")
  signal?.throwIfAborted()
  const placement = SessionLookup.placement(sessionID, directory)
  if (placement) return placement
  const { Database } = await import("@stodex-ai/core/database/database")
  const { SessionTable } = await import("@stodex-ai/core/session/sql")
  const { AppNodeBuilder } = await import("@stodex-ai/core/effect/app-node-builder")
  const { Effect, ManagedRuntime } = await import("effect")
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
        .where(eq(SessionTable.id, SessionIDValue.make(binding))).get()
      if (!owner) throw new Error("The Web session's host conversation is unavailable")
      return { sessionID: SessionIDValue.make(binding), directory: owner.directory }
    }), { signal })
  } finally {
    await runtime.dispose()
  }
}

async function latest(directory: string, signal?: AbortSignal) {
  const { SessionLookup } = await import("./session-lookup")
  signal?.throwIfAborted()
  const latest = SessionLookup.latest(directory)
  if (latest) return latest.sessionID
  const { Database } = await import("@stodex-ai/core/database/database")
  const { SessionTable } = await import("@stodex-ai/core/session/sql")
  const { AppNodeBuilder } = await import("@stodex-ai/core/effect/app-node-builder")
  const { makeRuntime } = await import("@stodex-ai/core/effect/runtime")
  const { Effect } = await import("effect")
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
    { signal },
  )
}

export * as TuiSessionHost from "./session-host"
