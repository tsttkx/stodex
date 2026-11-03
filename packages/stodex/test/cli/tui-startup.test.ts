import { expect, test } from "bun:test"
import { mkdir, readdir } from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { Flock } from "@stodex-ai/core/util/flock"
import { SessionHost } from "../../src/cli/session-host"
import { createTuiStartup } from "../../src/cli/tui/startup"
import { tmpdir } from "../fixture/fixture"

test("startup exposes a real connection while providers and owned runtime prepare in parallel", async () => {
  await using temp = await tmpdir()
  const configuration = Promise.withResolvers<void>()
  const providers = Promise.withResolvers<void>()
  const runtime = Promise.withResolvers<void>()
  const providerStarted = Promise.withResolvers<void>()
  const runtimeStarted = Promise.withResolvers<void>()
  const requests: string[] = []
  await using host = await registeredHost(temp.path, async (request, sessionID) => {
    const pathname = new URL(request.url).pathname
    requests.push(pathname)
    if (pathname === `/api/session/${sessionID}`) return Response.json({ data: {
      id: sessionID, location: { directory: temp.path }, metadata: {},
    } })
    if (pathname === "/config/providers") {
      providerStarted.resolve()
      await providers.promise
      return Response.json({ providers: [], default: {} })
    }
    if (pathname.endsWith("/runtime/open")) {
      runtimeStarted.resolve()
      await runtime.promise
      return Response.json({ data: true })
    }
    return new Response("Unexpected request", { status: 500 })
  })
  const startup = createTuiStartup({ directory: temp.path, sessionID: host.sessionID, configuration: () => configuration.promise })
  try {
    const pending = startup.connect()
    expect(startup.connect()).toBe(pending)
    await host.health.promise
    expect(requests).toEqual([])
    configuration.resolve()
    const connection = await pending
    await Promise.all([providerStarted.promise, runtimeStarted.promise])
    expect(connection.sessionID).toBe(host.sessionID)
    expect(connection.startupSession?.id).toBe(host.sessionID)
    expect(connection.runtime?.sessionID).toBe(host.sessionID)
    expect(connection.url).toBe(host.url)
    expect((await startup.connect()).runtime?.pending).toBe(connection.runtime?.pending)
    const stopped = startup.stop()
    expect(startup.stop()).toBe(stopped)
    expect((await SessionHost.attachment(host.sessionID)).attached).toBe(true)
    runtime.resolve()
    await stopped
    expect((await SessionHost.attachment(host.sessionID)).attached).toBe(false)
    expect(requests.filter((request) => request.endsWith("/runtime/open"))).toHaveLength(1)
    expect(requests.some((request) => request.endsWith("/runtime/close"))).toBe(false)
    expect(await Bun.file(host.registration).exists()).toBe(true)
  } finally {
    configuration.resolve()
    providers.resolve()
    runtime.resolve()
    await startup.stop()
  }
})

test("startup retry reuses its prepared session and lease after a metadata failure", async () => {
  await using temp = await tmpdir()
  const requests: string[] = []
  await using host = await registeredHost(temp.path, async (request, sessionID) => {
    const pathname = new URL(request.url).pathname
    requests.push(pathname)
    if (pathname === `/api/session/${sessionID}`) {
      if (requests.length === 1) return Response.json({ message: "Metadata unavailable" }, { status: 503 })
      return Response.json({ data: { id: sessionID, location: { directory: temp.path }, metadata: {} } })
    }
    return Response.json({ data: true })
  })
  const startup = createTuiStartup({ directory: temp.path, sessionID: host.sessionID, configuration: async () => {} })
  try {
    await expect(startup.connect()).rejects.toThrow()
    const connection = await startup.connect()
    await connection.runtime?.pending
    expect(connection.sessionID).toBe(host.sessionID)
    expect(await readdir(path.join(temp.path, "agent-hosts", `${host.sessionID}.clients`))).toHaveLength(1)
    expect(requests.filter((request) => request === `/api/session/${host.sessionID}`)).toHaveLength(2)
  } finally {
    await startup.stop()
  }
})

test.each(["worktree", "isolated", "child", "relocated"])("startup preserves the existing runtime ordering for %s sessions", async (scenario) => {
  await using temp = await tmpdir()
  const requests: string[] = []
  await using host = await registeredHost(temp.path, async (request, sessionID) => {
    const pathname = new URL(request.url).pathname
    requests.push(pathname)
    if (pathname === `/api/session/${sessionID}`) return Response.json({ data: {
      id: sessionID,
      ...(scenario === "child" ? { parentID: "ses_parent" } : {}),
      location: { directory: scenario === "relocated" ? path.join(temp.path, "other") : temp.path },
      metadata: scenario === "worktree" ? { sessionWorktree: {} } : scenario === "isolated" ? { taskIsolation: {} } : {},
    } })
    return Response.json({ providers: [], default: {} })
  })
  const startup = createTuiStartup({ directory: temp.path, sessionID: host.sessionID, configuration: async () => {} })
  try {
    expect((await startup.connect()).runtime).toBeUndefined()
    expect(requests.some((request) => request.endsWith("/runtime/open"))).toBe(false)
  } finally {
    await startup.stop()
  }
})

test("cancelled metadata releases only this terminal lease and preserves a reused background host", async () => {
  await using temp = await tmpdir()
  const metadata = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await using host = await registeredHost(temp.path, async () => {
    metadata.resolve()
    await release.promise
    return new Response(null, { status: 204 })
  })
  const startup = createTuiStartup({ directory: temp.path, sessionID: host.sessionID, configuration: async () => {} })
  try {
    const pending = startup.connect()
    const failed = pending.catch((error: unknown) => error)
    await metadata.promise
    startup.cancel()
    await startup.stop()
    expect(await failed).toBeInstanceOf(Error)
    expect((await SessionHost.attachment(host.sessionID)).attached).toBe(false)
    expect(await Bun.file(host.registration).exists()).toBe(true)
    expect((await fetch(`${host.url}/api/health`)).ok).toBe(true)
  } finally {
    release.resolve()
    await startup.stop()
  }
})

test("host acquisition cancellation interrupts a pending health request without retiring its existing owner", async () => {
  await using temp = await tmpdir()
  const release = Promise.withResolvers<void>()
  await using host = await registeredHost(temp.path, async () => new Response("Unexpected request", { status: 500 }), release.promise)
  const controller = new AbortController()
  try {
    const pending = Effect.runPromise(SessionHost.manager().ensure({ sessionID: host.sessionID, directory: temp.path }), {
      signal: controller.signal,
    })
    const failed = pending.catch((error: unknown) => error)
    await host.health.promise
    controller.abort()
    expect(await failed).toBeInstanceOf(Error)
    expect((await Bun.file(host.registration).json()).pid).toBe(process.pid)
    expect((await SessionHost.attachment(host.sessionID)).attached).toBe(false)
  } finally {
    release.resolve()
  }
}, 5000)

test("attachment cancellation leaves an occupied ownership lock and existing host intact", async () => {
  await using temp = await tmpdir()
  await using host = await registeredHost(temp.path, async () => new Response("Unexpected request", { status: 500 }))
  await using lock = await Flock.acquire(`agent-host:${host.sessionID.toLowerCase()}`, {
    dir: path.join(temp.path, "agent-hosts", "locks"),
  })
  const controller = new AbortController()
  const failed = SessionHost.attach(host.sessionID, {}, "startup-test", controller.signal).catch((error: unknown) => error)
  controller.abort()
  expect(await failed).toBeInstanceOf(Error)
  expect((await SessionHost.attachment(host.sessionID)).attached).toBe(false)
  expect(await Bun.file(host.registration).exists()).toBe(true)
}, 5000)

async function registeredHost(directory: string, handler: (request: Request, sessionID: string) => Promise<Response>, healthWait?: Promise<void>) {
  const previous = process.env.STODEX_AGENT_HOST_STATE
  process.env.STODEX_AGENT_HOST_STATE = directory
  const sessionID = SessionSchema.ID.create()
  const health = Promise.withResolvers<void>()
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === "/api/health") {
        health.resolve()
        await healthWait
        return Response.json({ healthy: true })
      }
      return handler(request, sessionID)
    },
  })
  await mkdir(path.join(directory, "agent-hosts"))
  const registration = path.join(directory, "agent-hosts", `${sessionID}.json`)
  await Bun.write(registration, JSON.stringify({
    schemaVersion: 1, hostID: "startup-test", sessionID, pid: process.pid,
    url: server.url.origin, directory, version: "test", background: true, startedAt: Date.now(),
  }))
  await Bun.write(path.join(directory, "agent-hosts", `${sessionID}.secret`), JSON.stringify({ hostID: "startup-test", password: "test" }))
  return {
    sessionID, registration, health, url: server.url.origin,
    async [Symbol.asyncDispose]() {
      await server.stop(true)
      if (previous === undefined) delete process.env.STODEX_AGENT_HOST_STATE
      else process.env.STODEX_AGENT_HOST_STATE = previous
    },
  }
}
