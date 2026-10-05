import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir, readdir } from "node:fs/promises"
import { Effect } from "effect"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionHost } from "../../src/cli/session-host"
import { TuiSessionHost } from "../../src/cli/tui/session-host"
import { tmpdir } from "../fixture/fixture"

test.each(["idle", "completed", "removed"] as const)(
  "Background control API stays reachable while its terminal owns a lease: %s",
  async (scenario) => {
    await using temp = await tmpdir()
    const previous = process.env.STODEX_AGENT_HOST_STATE
    process.env.STODEX_AGENT_HOST_STATE = temp.path
    const sessionID = SessionSchema.ID.create()
    const requests: string[] = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const pathname = new URL(request.url).pathname
        if (pathname === "/api/health") return Response.json({ healthy: true })
        if (pathname.endsWith("/status")) return Response.json({ data: {
          sessionID, title: "Control API", directory: temp.path, sourceDirectory: temp.path,
          status: scenario === "completed" ? "completed" : "idle",
          pinned: false, connected: true, createdAt: 1, updatedAt: 1,
        } })
        requests.push(pathname)
        // Refuse retirement before it can signal the test process.
        return new Response("controlled retirement boundary", { status: 503 })
      },
    })
    let client: Awaited<ReturnType<typeof TuiSessionHost.prepare>> | undefined
    try {
      await mkdir(path.join(temp.path, "agent-hosts"))
      const registration = path.join(temp.path, "agent-hosts", `${sessionID}.json`)
      await Bun.write(registration, JSON.stringify({
        schemaVersion: 1, hostID: "background-control", sessionID, pid: process.pid,
        url: server.url.origin, directory: temp.path, version: "test",
        background: true, startedAt: Date.now(),
      }))
      await Bun.write(path.join(temp.path, "agent-hosts", `${sessionID}.secret`),
        JSON.stringify({ hostID: "background-control", password: "test" }))
      client = await TuiSessionHost.prepare({ directory: temp.path, sessionID })
      const manager = SessionHost.manager()
      if (scenario === "removed") await Effect.runPromise(manager.retain(sessionID, false))
      const start = Date.now()
      for (let minute = 0; minute <= 10; minute++)
        expect(await Effect.runPromise(manager.collectIdle(sessionID, start + minute * 60_000))).toBe(false)
      expect(requests).toEqual([])
      expect((await fetch(`${client.url}/api/health`)).ok).toBe(true)
      expect((await SessionHost.attachment(sessionID)).attached).toBe(true)
      // Leaving the board still releases its lease, so ordinary idle retirement works.
      await client.host.release(sessionID)
      for (let minute = 11; minute < 15; minute++)
        expect(await Effect.runPromise(manager.collectIdle(sessionID, start + minute * 60_000))).toBe(false)
      await expect(Effect.runPromise(manager.collectIdle(sessionID, start + 15 * 60_000))).rejects.toThrow("503")
      expect(requests).toEqual([`/api/session/${sessionID}/runtime/close`])
      expect((await Bun.file(registration).json()).closing).toBe(true)
    } finally {
      await client?.host.release(sessionID)
      await server.stop(true)
      if (previous === undefined) delete process.env.STODEX_AGENT_HOST_STATE
      else process.env.STODEX_AGENT_HOST_STATE = previous
    }
  },
  30_000,
)

test.each(["shared", "background", "replaced"] as const)(
  "terminal exit respects real host leases: %s",
  async (scenario) => {
    await using temp = await tmpdir()
    const previous = process.env.STODEX_AGENT_HOST_STATE
    process.env.STODEX_AGENT_HOST_STATE = temp.path
    const sessionID = SessionSchema.ID.create()
    const closing = Promise.withResolvers<void>()
    const settle = Promise.withResolvers<void>()
    const requests: string[] = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname === "/api/health") return Response.json({ healthy: true })
        requests.push(request.url)
        closing.resolve()
        await settle.promise
        // Never allow this controlled host record to reach process signalling.
        return new Response("settlement unavailable", { status: 503 })
      },
    })
    const clients: Array<Awaited<ReturnType<typeof TuiSessionHost.prepare>>> = []
    try {
      await mkdir(path.join(temp.path, "agent-hosts"))
      const registration = path.join(temp.path, "agent-hosts", `${sessionID}.json`)
      const record = {
        schemaVersion: 1,
        hostID: "lease-test",
        sessionID,
        pid: process.pid,
        url: server.url.origin,
        directory: temp.path,
        version: "test",
        background: scenario === "background",
        startedAt: Date.now(),
      }
      await Bun.write(registration, JSON.stringify(record))
      await Bun.write(
        path.join(temp.path, "agent-hosts", `${sessionID}.secret`),
        JSON.stringify({ hostID: record.hostID, password: "test" }),
      )
      clients.push(await TuiSessionHost.prepare({ directory: temp.path, sessionID }))
      clients.push(await TuiSessionHost.prepare({ directory: temp.path, sessionID }))
      expect(clients[0]!.url).toBe(clients[1]!.url)
      expect(await readdir(path.join(temp.path, "agent-hosts", `${sessionID}.clients`))).toHaveLength(2)
      await clients[0]!.host.close(sessionID)
      await clients[0]!.stop()
      expect(requests).toEqual([])
      expect((await SessionHost.attachment(sessionID)).attached).toBe(true)
      if (scenario === "replaced") {
        await Bun.write(registration, JSON.stringify({ ...record, hostID: "replacement" }))
        await Bun.write(
          path.join(temp.path, "agent-hosts", `${sessionID}.secret`),
          JSON.stringify({ hostID: "replacement", password: "replacement" }),
        )
      }
      if (scenario !== "shared") {
        await clients[1]!.stop()
        expect((await SessionHost.attachment(sessionID)).attached).toBe(false)
        expect(requests).toEqual([])
        expect((await Bun.file(registration).json()).closing).toBeUndefined()
        return
      }
      const stopped = clients[1]!.stop()
      const observed = stopped.catch((error: unknown) => error)
      expect(clients[1]!.stop()).toBe(stopped)
      await closing.promise
      expect((await SessionHost.attachment(sessionID)).attached).toBe(false)
      expect((await Bun.file(registration).json()).closing).toBe(true)
      await expect(SessionHost.attach(sessionID)).rejects.toThrow("closing")
      await expect(clients[1]!.host.connect(sessionID, temp.path)).rejects.toThrow("closing")
      expect(requests).toHaveLength(1)
      settle.resolve()
      expect(await observed).toMatchObject({ message: "Session runtime could not close (503)" })
      await expect(clients[1]!.stop()).rejects.toThrow("503")
      expect(requests).toHaveLength(2)
    } finally {
      settle.resolve()
      for (const client of clients) await client.host.release(sessionID)
      await server.stop(true)
      if (previous === undefined) delete process.env.STODEX_AGENT_HOST_STATE
      else process.env.STODEX_AGENT_HOST_STATE = previous
    }
  },
  30_000,
)

test("concurrent terminal connects own one lease and an existing attachment wins retirement", async () => {
  await using temp = await tmpdir()
  const previous = process.env.STODEX_AGENT_HOST_STATE
  process.env.STODEX_AGENT_HOST_STATE = temp.path
  const sessionID = SessionSchema.ID.create()
  const requests: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === "/api/health") return Response.json({ healthy: true })
      requests.push(request.url)
      return new Response("no runtime close expected", { status: 503 })
    },
  })
  let client: Awaited<ReturnType<typeof TuiSessionHost.prepare>> | undefined
  try {
    await mkdir(path.join(temp.path, "agent-hosts"))
    await Bun.write(
      path.join(temp.path, "agent-hosts", `${sessionID}.json`),
      JSON.stringify({
        schemaVersion: 1,
        hostID: "concurrent",
        sessionID,
        pid: process.pid,
        url: server.url.origin,
        directory: temp.path,
        version: "test",
        background: false,
        startedAt: Date.now(),
      }),
    )
    await Bun.write(
      path.join(temp.path, "agent-hosts", `${sessionID}.secret`),
      JSON.stringify({ hostID: "concurrent", password: "test" }),
    )
    client = await TuiSessionHost.prepare({ directory: temp.path, sessionID })
    await client.host.release(sessionID)
    await Promise.all([client.host.connect(sessionID, temp.path), client.host.connect(sessionID, temp.path)])
    expect(await readdir(path.join(temp.path, "agent-hosts", `${sessionID}.clients`))).toHaveLength(1)
    await Effect.runPromise(SessionHost.manager().stopIfUnattached(sessionID, "concurrent"))
    expect(requests).toEqual([])
    expect((await SessionHost.attachment(sessionID)).attached).toBe(true)
  } finally {
    await client?.host.release(sessionID)
    await server.stop(true)
    if (previous === undefined) delete process.env.STODEX_AGENT_HOST_STATE
    else process.env.STODEX_AGENT_HOST_STATE = previous
  }
}, 30_000)

test("terminal attachment rejects a host replaced after ensure without leaking a lease", async () => {
  await using temp = await tmpdir()
  const previous = process.env.STODEX_AGENT_HOST_STATE
  process.env.STODEX_AGENT_HOST_STATE = temp.path
  const sessionID = SessionSchema.ID.create()
  const registration = path.join(temp.path, "agent-hosts", `${sessionID}.json`)
  const secret = path.join(temp.path, "agent-hosts", `${sessionID}.secret`)
  const fault = { replace: false }
  const requests: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === "/api/health") {
        if (fault.replace) {
          fault.replace = false
          await Bun.write(
            registration,
            JSON.stringify({ ...(await Bun.file(registration).json()), hostID: "replacement" }),
          )
          await Bun.write(secret, JSON.stringify({ hostID: "replacement", password: "replacement" }))
        }
        return Response.json({ healthy: true })
      }
      requests.push(request.url)
      return new Response("no close expected", { status: 503 })
    },
  })
  let client: Awaited<ReturnType<typeof TuiSessionHost.prepare>> | undefined
  try {
    await mkdir(path.join(temp.path, "agent-hosts"))
    await Bun.write(
      registration,
      JSON.stringify({
        schemaVersion: 1,
        hostID: "original",
        sessionID,
        pid: process.pid,
        url: server.url.origin,
        directory: temp.path,
        version: "test",
        background: false,
        startedAt: Date.now(),
      }),
    )
    await Bun.write(secret, JSON.stringify({ hostID: "original", password: "original" }))
    client = await TuiSessionHost.prepare({ directory: temp.path, sessionID })
    await client.host.release(sessionID)
    fault.replace = true
    await expect(client.host.connect(sessionID, temp.path)).rejects.toThrow("changed before terminal attachment")
    expect(await readdir(path.join(temp.path, "agent-hosts", `${sessionID}.clients`))).toEqual([])
    await client.stop()
    expect(requests).toEqual([])
    await client.host.connect(sessionID, temp.path)
    expect((await SessionHost.attachment(sessionID)).attached).toBe(true)
    expect(await readdir(path.join(temp.path, "agent-hosts", `${sessionID}.clients`))).toHaveLength(1)
  } finally {
    await client?.host.release(sessionID)
    await server.stop(true)
    if (previous === undefined) delete process.env.STODEX_AGENT_HOST_STATE
    else process.env.STODEX_AGENT_HOST_STATE = previous
  }
}, 30_000)
