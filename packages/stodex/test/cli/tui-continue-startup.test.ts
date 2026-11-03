import { expect, test } from "bun:test"
import { mkdir, readdir } from "node:fs/promises"
import path from "node:path"
import { Effect, ManagedRuntime } from "effect"
import { Database } from "@stodex-ai/core/database/database"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { memoMap } from "@stodex-ai/core/effect/memo-map"
import { ProjectSchema } from "@stodex-ai/core/project/schema"
import { ProjectTable } from "@stodex-ai/core/project/sql"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { SessionTable } from "@stodex-ai/core/session/sql"
import { SessionHost } from "../../src/cli/session-host"
import { TuiSessionHost } from "../../src/cli/tui/session-host"
import { createTuiStartup } from "../../src/cli/tui/startup"
import { tmpdir } from "../fixture/fixture"

test.each(["ready", "failure", "cancel"] as const)("continue selects the latest eligible root and preserves it on %s", async (mode) => {
  await using temp = await tmpdir()
  const previous = process.env.STODEX_AGENT_HOST_STATE
  process.env.STODEX_AGENT_HOST_STATE = temp.path
  const sessionID = SessionSchema.ID.create()
  const runtime = ManagedRuntime.make(AppNodeBuilder.build(Database.node), { memoMap })
  const metadata = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const pathname = new URL(request.url).pathname
    if (pathname === "/api/health") return Response.json({ healthy: true })
    if (pathname === `/api/session/${sessionID}`) {
      metadata.resolve()
      if (mode === "cancel") await release.promise
      if (mode === "failure") return new Response("Metadata unavailable", { status: 503 })
      return Response.json({ data: { id: sessionID, location: { directory: temp.path }, metadata: {} } })
    }
    if (pathname.endsWith("/runtime/open")) return Response.json({ data: true })
    if (pathname === "/config/providers") return Response.json({ providers: [], default: {} })
    return new Response("Unexpected request", { status: 500 })
  } })
  const startup = createTuiStartup({ directory: temp.path, continue: true, configuration: async () => {} })
  try {
    await runtime.runPromise(Effect.gen(function* () {
      const database = yield* Database.Service
      const projectID = ProjectSchema.ID.make(`continue-${sessionID}`)
      yield* database.db.insert(ProjectTable).values({
        id: projectID, worktree: AbsolutePath.make(temp.path), sandboxes: [],
      }).run()
      yield* database.db.insert(SessionTable).values([
        { id: SessionSchema.ID.create(), time_updated: 1 },
        { id: sessionID, time_updated: 2 },
        { id: SessionSchema.ID.create(), time_updated: 3, parent_id: sessionID },
        { id: SessionSchema.ID.create(), time_updated: 4, time_archived: 4 },
        { id: SessionSchema.ID.create(), time_updated: 5, directory: path.join(temp.path, "elsewhere") },
      ].map((row) => ({
        project_id: projectID, slug: row.id, directory: temp.path, title: row.id, version: "test", ...row,
      }))).run()
    }))
    await mkdir(path.join(temp.path, "agent-hosts"))
    const registration = path.join(temp.path, "agent-hosts", `${sessionID}.json`)
    await Bun.write(registration, JSON.stringify({
      schemaVersion: 1, hostID: "continue-test", sessionID, pid: process.pid,
      url: server.url.origin, directory: temp.path, version: "test", background: true, startedAt: Date.now(),
    }))
    await Bun.write(path.join(temp.path, "agent-hosts", `${sessionID}.secret`),
      JSON.stringify({ hostID: "continue-test", password: "test" }))
    const pending = startup.connect()
    const failed = pending.catch((error: unknown) => error)
    await Promise.race([metadata.promise, pending])
    if (mode === "cancel") startup.cancel()
    if (mode === "ready") {
      const connection = await pending
      expect(connection.sessionID).toBe(sessionID)
      expect(connection.startupSession?.id).toBe(sessionID)
      await connection.runtime?.pending
    } else {
      expect(await failed).toBeInstanceOf(Error)
    }
    await startup.stop()
    expect((await SessionHost.attachment(sessionID)).attached).toBe(false)
    expect(await Bun.file(registration).exists()).toBe(true)
    expect((await readdir(path.join(temp.path, "agent-hosts"))).filter((name) => name.endsWith(".secret"))).toHaveLength(1)
  } finally {
    release.resolve()
    await startup.stop()
    await runtime.dispose()
    await server.stop(true)
    if (previous === undefined) delete process.env.STODEX_AGENT_HOST_STATE
    else process.env.STODEX_AGENT_HOST_STATE = previous
  }
}, 15_000)

test("continue without history creates a new session and retires only its own host", async () => {
  await using temp = await tmpdir()
  const previous = process.env.STODEX_AGENT_HOST_STATE
  process.env.STODEX_AGENT_HOST_STATE = temp.path
  const spawned: string[] = []
  let prepared: Awaited<ReturnType<typeof TuiSessionHost.prepare>> | undefined
  try {
    prepared = await TuiSessionHost.prepare({ directory: temp.path, continue: true, onSpawn: () => { spawned.push("spawn") } })
    expect(spawned).toHaveLength(1)
    expect(prepared.createdHost).toBe(true)
    const response = await fetch(`${prepared.url}/api/session/${prepared.sessionID}`, { headers: prepared.headers })
    expect(response.ok).toBe(true)
    expect((await response.json()).data.location.directory).toBe(temp.path)
    const registration = path.join(temp.path, "agent-hosts", `${prepared.sessionID}.json`)
    const pid = (await Bun.file(registration).json()).pid
    await prepared.stop()
    expect(await Bun.file(registration).exists()).toBe(false)
    expect(() => process.kill(pid, 0)).toThrow()
  } finally {
    await prepared?.stop()
    if (previous === undefined) delete process.env.STODEX_AGENT_HOST_STATE
    else process.env.STODEX_AGENT_HOST_STATE = previous
  }
}, 30_000)
