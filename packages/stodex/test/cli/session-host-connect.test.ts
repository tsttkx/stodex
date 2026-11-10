import { expect, test } from "bun:test"
import { mkdir, readdir, unlink } from "node:fs/promises"
import path from "node:path"
import { SessionID } from "@stodex-ai/schema/session-id"
import { SessionHostControl } from "../../src/cli/session-host-control"
import { tmpdir } from "../fixture/fixture"
import { isolatedEnv } from "../lib/cli-process"

test("fresh and resumed terminals release their leases and retain one in-flight provider turn across last-client exit", async () => {
  await using temp = await tmpdir()
  const child = Bun.spawn([process.execPath, "--conditions=browser", path.join(import.meta.dir, "fixtures", "connected-terminal.ts")], {
    cwd: temp.path,
    env: { ...isolatedEnv(temp.path, "{}"), STODEX_AGENT_HOST_STATE: temp.path },
    stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(60_000),
  })
  const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  if (exit !== 0) throw new Error(stderr || stdout)
  expect(stdout).toContain("FRESH_AND_RESUMED_TERMINAL_CONNECTED")
}, 75_000)

async function registeredHost(directory: string, onHealth?: () => Promise<void>) {
  const sessionID = SessionID.create()
  const hostID = crypto.randomUUID()
  const root = path.join(directory, "agent-hosts")
  const registration = path.join(root, sessionID + ".json")
  const requests: { pathname: string; authorization: string | null }[] = []
  const authorization = "Basic " + Buffer.from("stodex:control-password").toString("base64")
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const pathname = new URL(request.url).pathname
      requests.push({ pathname, authorization: request.headers.get("authorization") })
      if (request.headers.get("authorization") !== authorization) return new Response(null, { status: 401 })
      if (pathname !== "/api/health") return new Response("controlled retirement boundary", { status: 503 })
      await onHealth?.()
      return Response.json({ healthy: true })
    },
  })
  try {
    await mkdir(root)
    await Bun.write(registration, JSON.stringify({
      schemaVersion: 1, sessionID, hostID, pid: process.pid, url: server.url.origin, directory,
      version: "test", startedAt: Date.now(), background: false, idleClose: true,
    }))
    await Bun.write(path.join(root, sessionID + ".secret"), JSON.stringify({ hostID, password: "control-password" }))
    return { sessionID, hostID, authorization, requests, registration, clients: path.join(root, sessionID + ".clients"),
      [Symbol.asyncDispose]: () => server.stop(true) }
  } catch (error) {
    await server.stop(true)
    throw error
  }
}

async function marker(file: string) {
  const timeout = AbortSignal.timeout(5000)
  while (!await Bun.file(file).exists()) {
    timeout.throwIfAborted()
    await Bun.sleep(5)
  }
}

test("manager.connect authenticates once and holds the lease before a contending process can retire the host", async () => {
  await using temp = await tmpdir()
  const received = Promise.withResolvers<void>()
  const respond = Promise.withResolvers<void>()
  await using host = await registeredHost(temp.path, () => { received.resolve(); return respond.promise })
  const options = { stateDirectory: temp.path }
  const manager = SessionHostControl.manager(options)
  const contender = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures", "retire-connecting-host.ts"),
    temp.path, host.sessionID, host.hostID], { stdin: "pipe", stdout: "ignore", stderr: "pipe", signal: AbortSignal.timeout(15_000) })
  let lease: Awaited<ReturnType<typeof SessionHostControl.attach>> | undefined
  try {
    await marker(path.join(temp.path, "contender-ready"))
    const connecting = manager.connect({ sessionID: host.sessionID, directory: temp.path })
    await received.promise
    contender.stdin.end()
    await marker(path.join(temp.path, "contender-blocked"))
    expect((await SessionHostControl.attachment(host.sessionID, options)).attached).toBe(false)
    respond.resolve()
    const connected = await connecting
    lease = connected.lease
    const [exit, stderr] = await Promise.all([contender.exited, new Response(contender.stderr).text()])
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" })
    expect(connected.connection.hostID).toBe(host.hostID)
    expect(host.requests).toEqual([{ pathname: "/api/health", authorization: host.authorization }])
    expect(await readdir(host.clients)).toHaveLength(1)
    expect((await SessionHostControl.attachment(host.sessionID, options)).attached).toBe(true)
    expect((await Bun.file(host.registration).json()).closing).not.toBe(true)
    await lease.release()
    expect(await readdir(host.clients)).toHaveLength(0)
    // The registration is genuinely eligible for retirement without that lease.
    await expect(manager.stopIfUnattached(host.sessionID, host.hostID)).rejects.toThrow("503")
    expect((await Bun.file(host.registration).json()).closing).toBe(true)
  } finally {
    respond.resolve()
    await lease?.release()
    contender.kill()
    await contender.exited
  }
}, 25_000)

test("standalone ensure remains lease-free, while a connected owner reuses only its existing lease", async () => {
  await using temp = await tmpdir()
  await using host = await registeredHost(temp.path)
  const options = { stateDirectory: temp.path }
  const manager = SessionHostControl.manager(options)
  const target = { sessionID: host.sessionID, directory: temp.path }
  const ensured = await manager.ensure(target)
  expect((await SessionHostControl.attachment(host.sessionID, options)).attached).toBe(false)
  const direct = await SessionHostControl.attach(host.sessionID, options, ensured.hostID)
  await direct.release()
  expect(host.requests).toHaveLength(2)
  const first = await manager.connect(target)
  try {
    const reused = await manager.connect(target, undefined, { hostID: host.hostID, lease: first.lease })
    expect(reused.lease).toBe(first.lease)
    expect(await readdir(host.clients)).toHaveLength(1)
    const independent = await manager.connect(target)
    try {
      expect(await readdir(host.clients)).toHaveLength(2)
      expect(host.requests).toEqual(Array.from({ length: 5 }, () => ({ pathname: "/api/health", authorization: host.authorization })))
    } finally { await independent.lease.release() }
  } finally { await first.lease.release() }
  expect(await readdir(host.clients)).toHaveLength(0)
  const renewed = await manager.connect(target, undefined, { hostID: host.hostID, lease: first.lease })
  try {
    expect(renewed.lease).not.toBe(first.lease)
    await first.lease.release()
    expect(await readdir(host.clients)).toHaveLength(1)
    expect((await SessionHostControl.attachment(host.sessionID, options)).attached).toBe(true)
  } finally { await renewed.lease.release() }
  expect(await readdir(host.clients)).toHaveLength(0)
})

test("foreground admission reuses a slow authenticated owner without launching a second host", async () => {
  await using temp = await tmpdir()
  await using host = await registeredHost(temp.path, () => Bun.sleep(1_700))
  const manager = SessionHostControl.manager({ stateDirectory: temp.path })
  const connected = await manager.connect({ sessionID: host.sessionID, directory: temp.path })
  try {
    expect(connected.connection.hostID).toBe(host.hostID)
    expect(host.requests).toHaveLength(1)
  } finally {
    await connected.lease.release()
  }
})

test("cancelled health and failed lease publication preserve a reused host without a client record", async () => {
  await using temp = await tmpdir()
  const reached = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  await using host = await registeredHost(temp.path, () => { reached.resolve(); return resume.promise })
  const options = { stateDirectory: temp.path }
  const control = SessionHostControl.manager(options)
  const target = { sessionID: host.sessionID, directory: temp.path }
  const cancellation = new AbortController()
  const pending = control.connect(target, cancellation.signal)
  await reached.promise
  cancellation.abort(new Error("cancel terminal"))
  resume.resolve()
  await expect(pending).rejects.toThrow("cancel terminal")
  expect((await SessionHostControl.attachment(host.sessionID, options)).attached).toBe(false)
  await Bun.write(host.clients, "existing file")
  await expect(control.connect(target)).rejects.toThrow()
  expect(await Bun.file(host.clients).text()).toBe("existing file")
  expect((await Bun.file(host.registration).json()).hostID).toBe(host.hostID)
  expect(host.requests.every(request => request.pathname === "/api/health" && request.authorization === host.authorization)).toBe(true)
})

test("a changed endpoint and password for the same host must pass a new authenticated probe before leasing", async () => {
  await using temp = await tmpdir()
  const pending = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  await using host = await registeredHost(temp.path, () => { pending.resolve(); return resume.promise })
  const checks: (string | null)[] = []
  const expected = "Basic " + Buffer.from("stodex:rotated").toString("base64")
  const changed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    checks.push(request.headers.get("authorization"))
    return new URL(request.url).pathname === "/api/health" && checks.at(-1) === expected
      ? Response.json({ healthy: true }) : new Response(null, { status: 401 })
  } })
  const control = SessionHostControl.manager({ stateDirectory: temp.path })
  let lease: Awaited<ReturnType<typeof SessionHostControl.attach>> | undefined
  try {
    const connecting = control.connect({ sessionID: host.sessionID, directory: temp.path })
    await pending.promise
    await SessionHostControl.write(host.registration, { ...await Bun.file(host.registration).json(), url: changed.url.origin })
    await SessionHostControl.write(path.join(temp.path, "agent-hosts", host.sessionID + ".secret"), { hostID: host.hostID, password: "rotated" })
    resume.resolve()
    const connected = await connecting
    lease = connected.lease
    expect(host.requests).toEqual([{ pathname: "/api/health", authorization: host.authorization }])
    expect(checks).toEqual([expected])
    expect(connected.connection.url).toBe(changed.url.origin)
    expect(connected.connection.headers.Authorization).toBe(expected)
    expect(await readdir(host.clients)).toHaveLength(1)
  } finally {
    resume.resolve()
    await lease?.release()
    await changed.stop(true)
  }
})

test.each(["new", "held"] as const)("lock release failure rolls back only a newly issued lease (%s)", async (ownership) => {
  await using temp = await tmpdir()
  let compromise = false
  await using host = await registeredHost(temp.path, async () => {
    if (!compromise) return
    const locks = path.join(temp.path, "agent-hosts", "locks")
    const owned = (await readdir(locks)).filter(name => name.endsWith(".lock"))
    expect(owned).toHaveLength(1)
    // FlockAsync validates its real ownership record when releasing. Removing
    // that record makes unlock fail after connect has registered the lease.
    await unlink(path.join(locks, owned[0]!, "meta.json"))
  })
  const manager = SessionHostControl.manager({ stateDirectory: temp.path, leaseDuration: 3000 })
  const target = { sessionID: host.sessionID, directory: temp.path }
  const held = await manager.connect(target)
  try {
    const before = await readdir(host.clients)
    expect(before).toHaveLength(1)
    compromise = true
    const existing = ownership === "held" ? { hostID: host.hostID, lease: held.lease } : undefined
    await expect(manager.connect(target, undefined, existing)).rejects.toThrow("lock is compromised")
    expect(await readdir(host.clients)).toEqual(before)
    expect((await Bun.file(host.registration).json()).hostID).toBe(host.hostID)
  } finally { await held.lease.release() }
  expect(await readdir(host.clients)).toHaveLength(0)
})
