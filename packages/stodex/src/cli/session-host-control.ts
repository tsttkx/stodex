import { randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import { closeSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { appendFile, mkdir, open, readFile, readdir, rm, stat } from "node:fs/promises"
import path from "node:path"
import { GlobalPaths } from "@stodex-ai/core/global-paths"
import { InstallationVersion } from "@stodex-ai/core/installation/version"
import type { AgentHost } from "@stodex-ai/core/session/agent-host"
import type { SessionID } from "@stodex-ai/schema/session-id"
import { SessionIDValue } from "@stodex-ai/schema/session-id-value"
import type { Registration } from "./session-host-schema"
import { FlockAsync } from "@stodex-ai/core/util/flock-async"
import { launchCommand } from "./session-host-launch"
import { SessionHostProcess } from "./session-host-process"

const idleRetentionMs = 5 * 60_000
const transportDrainMs = 2_000
const drainingHost = Symbol("draining Session host")

export type Options = {
  stateDirectory?: string
  env?: NodeJS.ProcessEnv
  readyTimeout?: number
  leaseDuration?: number
  prepareStartup?: boolean
  onSpawn?: (input: { sessionID: SessionID; hostID: string }) => void
}

function directory(options: Options) {
  return path.join(options.stateDirectory ?? process.env.STODEX_AGENT_HOST_STATE ?? GlobalPaths.Path.state, "agent-hosts")
}

function files(sessionID: SessionID, options: Options) {
  if (!/^ses_[a-zA-Z0-9_-]+$/.test(sessionID)) throw new Error("Invalid host Session ID")
  const root = directory(options)
  return {
    root,
    registration: path.join(root, `${sessionID}.json`),
    secret: path.join(root, `${sessionID}.secret`),
    log: path.join(root, `${sessionID}.log`),
  }
}

async function read(sessionID: SessionID, options: Options) {
  const content = await readFile(files(sessionID, options).registration, "utf8").catch(() => undefined)
  if (content === undefined) return
  const { decodeRegistration } = await import("./session-host-schema")
  const record = decodeRegistration(content).valueOrUndefined
  if (record && record.sessionID !== sessionID)
    throw new Error(`Session host identity conflict: requested ${sessionID}, but the registration belongs to ${record.sessionID}`)
  return record
}

function lockKey(sessionID: SessionID) {
  // Case-insensitive filesystems share the existing filenames; serialize their aliases everywhere.
  return `agent-host:${sessionID.toLowerCase()}`
}

export async function write(file: string, value: unknown) {
  const content = JSON.stringify(value)
  const temporary = `${file}.${randomUUID()}.tmp`
  const handle = openSync(temporary, "wx", 0o600)
  try {
    // These records are small. Publish them without yielding between each file
    // operation while the new host's background services initialize.
    try {
      writeFileSync(handle, content)
    } finally {
      closeSync(handle)
    }
    // Windows readers and antivirus scanners can briefly deny replacement.
    // Keep the old registration intact until atomic publication succeeds.
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(temporary, file)
        return
      } catch (error) {
        if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "") || attempt >= 10) throw error
      }
      await Bun.sleep(Math.min(25 * 2 ** attempt, 250))
    }
  } finally {
    try {
      rmSync(temporary, { force: true })
    } catch {}
  }
}

async function credentials(record: Registration, options: Options): Promise<AgentHost.Connection | undefined> {
  const content: unknown = await Bun.file(files(record.sessionID, options).secret).json().catch(() => undefined)
  if (content === undefined) return
  const { decodeSecret } = await import("./session-host-schema")
  const secret = decodeSecret(content).valueOrUndefined
  if (!secret || secret.hostID !== record.hostID) return
  if (!URL.canParse(record.url)) return
  const url = new URL(record.url)
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password) return
  const headers = { Authorization: `Basic ${Buffer.from(`stodex:${secret.password}`).toString("base64")}` }
  return { ...record, headers }
}

async function connection(record: Registration, options: Options, signal?: AbortSignal, timeoutMs = 1_500): Promise<AgentHost.Connection | undefined> {
  const host = await credentials(record, options)
  if (!host) return
  const response = await fetch(new URL("/api/health", host.url), {
    headers: host.headers,
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    redirect: "error",
  }).catch(() => undefined)
  if (!response?.ok) return
  const body = await response.json().catch(() => undefined)
  if (body?.healthy !== true) return
  return host
}

/** Lookup for interruption must never start a missing host. */
export async function find(sessionID: SessionID, options: Options = {}) {
  const record = await read(sessionID, options)
  if (!record) return
  const live = await connection(record, options)
  if (!live && await SessionHostProcess.matches(record)) throw new Error("The Session host is alive but unavailable")
  return live
}

/** One authenticated process per complete Session ID. This owns processes, never model execution. */
export function manager(options: Options = {}) {
  const idle = new Map<SessionID, Idle>()
  const stopping = new Map<string, Promise<boolean>>()
  const locked = <A>(sessionID: SessionID, operation: (signal: AbortSignal) => Promise<A>, signal = new AbortController().signal) =>
    FlockAsync.withLock(lockKey(sessionID), () => operation(signal), {
      dir: path.join(directory(options), "locks"),
      signal,
      timeoutMs: (options.readyTimeout ?? 60_000) + 10_000,
    })
  const admit = async <A>(sessionID: SessionID, operation: (signal: AbortSignal) => Promise<A | typeof drainingHost>, signal?: AbortSignal) => {
    const deadline = performance.now() + transportDrainMs + 1_000
    for (;;) {
      const result = await locked(sessionID, operation, signal)
      if (result !== drainingHost) return result
      if (performance.now() >= deadline) throw new Error("The Session host is still finishing shutdown; retry connecting")
      // Let graceful shutdown acquire the same lock to release its registration.
      await Bun.sleep(75)
    }
  }
  const retire = (target: { record: Registration; live: AgentHost.Connection; reason: string } | undefined, signal?: AbortSignal) => {
    // The Effect adapter previously checked interruption between its locked
    // operation and flatMap(retire). Keep that boundary for both callers.
    signal?.throwIfAborted()
    if (!target) return Promise.resolve(false)
    const previous = stopping.get(target.record.hostID)
    if (previous) return previous
    // Runtime settlement can call back into host admission. Never hold its file lock while waiting.
    const pending = stopHost(target.record, target.live, options, target.reason)
      .then(stopped => { idle.delete(target.record.sessionID); return stopped })
      .finally(() => { stopping.delete(target.record.hostID) })
    stopping.set(target.record.hostID, pending)
    return pending
  }
  const ensureLocked = async ({ sessionID, directory: cwd }: { sessionID: SessionID; directory: string }, signal: AbortSignal) => {
    signal.throwIfAborted()
    const previous = await read(sessionID, options)
    // Recovery is safe only after the runtime acknowledged shutdown. A timeout,
    // an old closing flag, or an unresponsive healthy owner cannot authorize a kill.
    if (previous?.closing && previous.runtimeSettledAt !== undefined && await SessionHostProcess.matches(previous)) {
      if (Date.now() - previous.runtimeSettledAt < transportDrainMs) return drainingHost
      if (process.platform === "win32" && previous.processStartedAt !== undefined &&
        previous.pid !== process.pid && !previous.shared && !previous.background && !(await attachment(sessionID, options)).attached) {
        await terminateRetiredHost(previous)
      }
    }
    // A loaded owner may answer after the short discovery timeout. Keep the
    // same authenticated probe for interactive admission, with room to respond.
    const live = previous && previous.runtimeSettledAt === undefined && (await connection(previous, options, signal, 4_000))
    signal.throwIfAborted()
    if (live && previous?.closing) throw new Error("The Session host is closing; wait for it to settle")
    if (live) return live
    if (previous && await SessionHostProcess.matches(previous))
      throw new Error(
        "The existing Session host is alive but unavailable; it must settle before another host can start",
      )
    const target = files(sessionID, options)
    await mkdir(target.root, { recursive: true, mode: 0o700 })
    const hostID = randomUUID()
    await write(target.secret, { hostID, password: randomUUID() + randomUUID() })
    const command = await launchCommand()
    signal.throwIfAborted()
    // The file spans many launches. Mark this attempt, and keep its raw
    // diagnostics out of single-line UI errors such as the resume picker.
    await appendFile(target.log, `\n${JSON.stringify({
      event: "session-host-launch", hostID,
      ...(previous && { previousHostID: previous.hostID, previousExit: previous.runtimeSettledAt ? "settled" : "exit-unconfirmed" }),
      startedAt: new Date().toISOString(), entry: command[0],
    })}\n`, { mode: 0o600 })
    const log = await open(target.log, "a", 0o600)
    if (signal.aborted) {
      await log.close()
      signal.throwIfAborted()
    }
    const argv = [
      ...command.slice(1),
      "session-host",
      "--session",
      sessionID,
      "--directory",
      cwd,
      "--host-id",
      hostID,
    ]
    const child = spawn(command[0]!, argv, {
      cwd: await workingDirectory(cwd, options.env?.STODEX_TEST_HOME ?? GlobalPaths.Path.home),
      env: {
        ...process.env,
        ...options.env,
        STODEX_AGENT_HOST_STATE: options.stateDirectory ?? process.env.STODEX_AGENT_HOST_STATE ?? GlobalPaths.Path.state,
        STODEX_HOST_PREPARE_STARTUP: options.prepareStartup ? "1" : "0",
      },
      detached: true,
      windowsHide: true,
      stdio: ["ignore", log.fd, log.fd],
    })
    const cancel = () => { child.kill() }
    signal.addEventListener("abort", cancel, { once: true })
    if (signal.aborted) cancel()
    const exit: { error?: string } = {}
    child.once("spawn", () => options.onSpawn?.({ sessionID, hostID }))
    child.on("error", (error) => {
      exit.error = error.message
    })
    child.on("exit", (code, signal) => {
      exit.error = `Session host exited (${code ?? signal})`
    })
    child.unref()
    await log.close()
    const deadline = Date.now() + (options.readyTimeout ?? 60_000)
    try {
      while (Date.now() < deadline) {
        signal.throwIfAborted()
        const record = await read(sessionID, options)
        const ready = record?.hostID === hostID && (await connection(record, options, signal))
        signal.throwIfAborted()
        if (ready) return ready
        if (exit.error) throw new Error(`${exit.error.replace(/\s+/g, " ")}. Log: ${target.log} (attempt ${hostID})`)
        await Bun.sleep(50)
      }
      throw new Error(
        `Session host did not become ready within ${(options.readyTimeout ?? 60_000) / 1000}s. Log: ${target.log} (attempt ${hostID})`,
      )
    } catch (error) {
      // Only this not-yet-published attempt owns the spawned process. A
      // reused host returns above and must never be killed on cancellation.
      child.kill()
      throw error
    } finally {
      signal.removeEventListener("abort", cancel)
    }
  }
  return {
    ensure: (input: { sessionID: SessionID; directory: string }, signal?: AbortSignal) =>
      admit(input.sessionID, (signal) => ensureLocked(input, signal), signal),
    // A renderer must own its lease before another process can retire this host.
    // Health was authenticated under this same lock; standalone ensure never attaches.
    connect: async (input: { sessionID: SessionID; directory: string }, signal?: AbortSignal,
      existing?: { hostID: string; lease: Awaited<ReturnType<typeof rendererLease>> }) => {
      let issued: Awaited<ReturnType<typeof rendererLease>> | undefined
      return admit(input.sessionID, async (active) => {
        const verified = await ensureLocked(input, active)
        if (verified === drainingHost) return drainingHost
        // Another host can publish its own registration during the probe.
        // Recheck its identity without probing the same authenticated endpoint twice.
        const record = await read(input.sessionID, options)
        if (!record || record.hostID !== verified.hostID)
          throw new Error("The Session host changed before terminal attachment; retry connecting")
        if (record.closing) throw new Error("The Session host is closing")
        const current = await credentials(record, options)
        if (!current) throw new Error("Session host is unavailable")
        const connected = current.url === verified.url && current.pid === verified.pid &&
          current.headers.Authorization === verified.headers.Authorization
          ? current
          : await connection(record, options, active)
        active.throwIfAborted()
        if (!connected) throw new Error("Session host is unavailable")
        if (existing?.hostID === connected.hostID && !existing.lease.released) return { connection: connected, lease: existing.lease }
        issued = await rendererLease(input.sessionID, connected.hostID, options, active)
        return { connection: connected, lease: issued }
      }, signal).catch(async (error: unknown) => {
        // A lock release error can occur after the lease was written.
        await issued?.release()
        throw error
      })
    },
    list: async () => {
      const names = await readdir(directory(options)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return []
        throw error
      })
      const records = await Promise.all(
        names
          .filter((name) => /^ses_[a-zA-Z0-9_-]+\.json$/.test(name))
          .map(async (name) => {
            const record = await read(SessionIDValue.make(name.slice(0, -5)), options)
            return record && (await connection(record, options))
          }),
      )
      return records.filter((record): record is AgentHost.Connection => !!record)
    },
    retain: (sessionID: SessionID, background: boolean, signal?: AbortSignal) =>
      locked(sessionID, async () => {
        const record = await read(sessionID, options)
        if (!record || !(await connection(record, options))) throw new Error("Session host is unavailable")
        if (record.closing) throw new Error("The Session host is closing")
        await write(files(sessionID, options).registration, { ...record, background })
      }, signal),
    stop: (sessionID: SessionID, signal?: AbortSignal) =>
      locked(sessionID, async () => {
        const record = await read(sessionID, options)
        if (!record || !await SessionHostProcess.matches(record)) return
        const live = await credentials(record, options)
        if (!live) throw new Error("Session host credentials are unavailable; retry closing it")
        await write(files(sessionID, options).registration, { ...record, closing: true })
        return { record, live, reason: "explicit-stop" }
      }, signal).then(async target => { if (!await retire(target, signal) && target) throw new Error("Session host is still running; retry stopping it") }),
    stopIfUnattached: (sessionID: SessionID, hostID: string, signal?: AbortSignal) =>
      locked(sessionID, async () => {
        const record = await read(sessionID, options)
        if (!record || record.hostID !== hostID || record.background || !record.idleClose) return
        if ((await attachment(sessionID, options)).attached || !await SessionHostProcess.matches(record)) return
        // Closing has its own authenticated settlement request and timeout. A short health
        // probe must not prevent a busy host from receiving that request in the first place.
        const live = await credentials(record, options)
        if (!live) throw new Error("Session host credentials are unavailable; retry closing it")
        if (record.shared && await sharedWork(live, sessionID)) return
        // Attachment admission uses this same lock. Once closing is persisted,
        // a new renderer cannot attach between this check and runtime settlement.
        await write(files(sessionID, options).registration, { ...record, closing: true })
        return { record, live, reason: "last-client-detached" }
      }, signal).then(async target => { await retire(target, signal) }),
    collectIdle: (sessionID: SessionID, now = Date.now(), signal?: AbortSignal) =>
      locked(sessionID, async () => {
        const record = await read(sessionID, options)
        const live = record && (await connection(record, options))
        if (!record || !live || record.closing || !record.idleClose) {
          idle.delete(sessionID)
          return
        }
        const response = await fetch(`${live.url}/api/agent-view/${sessionID}/status`, {
          headers: live.headers,
          signal: AbortSignal.timeout(10_000),
        })
        const info = response.ok
          ? await (async () => {
              const { Schema } = await import("effect")
              const { AgentView } = await import("@stodex-ai/schema/agent-view")
              return Schema.decodeUnknownSync(Schema.Struct({ data: AgentView.Info }))(await response.json()).data
            })()
          : await missingSession(live, sessionID, response.status).then(missing => missing ? undefined : false)
        if (info === false) {
          idle.delete(sessionID)
          return
        }
        const lease = await attachment(sessionID, options)
        const shared = record.shared && await sharedWork(live, sessionID)
        const state = idleTime(idle.get(sessionID), {
          now,
          updatedAt: info?.updatedAt ?? -1,
          eligible: !shared && !lease.attached && !info?.pinned && info?.status !== "working" && info?.status !== "needs_input",
        })
        idle.set(sessionID, state)
        if (state.elapsed < idleRetentionMs) return
        await write(files(sessionID, options).registration, { ...record, closing: true })
        return { record, live, reason: "idle-expired" }
      }, signal).then(target => retire(target, signal)),
  }
}

async function sharedWork(host: AgentHost.Connection, owner: SessionID) {
  const response = await fetch(`${host.url}/api/session/active`, {
    headers: host.headers,
    signal: AbortSignal.timeout(10_000),
  })
  // Failure to inspect shared execution must never authorize process retirement.
  if (!response.ok) return true
  const { Schema } = await import("effect")
  const statuses = Schema.decodeUnknownSync(Schema.Struct({
    data: Schema.Record(Schema.String, Schema.Struct({ type: Schema.Literal("running") })),
  }))(await response.json())
  return Object.keys(statuses.data).some((id) => id !== owner)
}

export async function share(sessionID: SessionID, options: Options = {}) {
  await using lock = await FlockAsync.acquire(lockKey(sessionID), {
    dir: path.join(directory(options), "locks"),
    timeoutMs: 70_000,
  })
  const record = await read(sessionID, options)
  if (!record || record.closing || !await SessionHostProcess.matches(record)) throw new Error("The shared Session host is unavailable")
  if (!record.shared) await write(files(sessionID, options).registration, { ...record, shared: true })
}

async function missingSession(live: AgentHost.Connection, sessionID: SessionID, status: number) {
  if (status !== 400 && status !== 404) return false
  // Agent View rejects both deleted sessions and managed children. Only an authoritative
  // missing-session response may start the normal idle grace period for a deleted host.
  const response = await fetch(`${live.url}/api/session/${sessionID}`, {
    headers: live.headers,
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  })
  if (response.status !== 404) return false
  const body = await response.json().catch(() => undefined)
  return body?._tag === "SessionNotFoundError" && body.sessionID === sessionID
}

type Idle = { observedAt: number; updatedAt: number; elapsed: number }

/** Sleep gaps and any new activity reset the idle clock instead of retiring a session on wake. */
export function idleTime(
  previous: Idle | undefined,
  input: { now: number; updatedAt: number; eligible: boolean },
): Idle {
  const gap = previous ? input.now - previous.observedAt : 0
  return {
    observedAt: input.now,
    updatedAt: input.updatedAt,
    elapsed:
      input.eligible && previous?.updatedAt === input.updatedAt && gap >= 0 && gap <= 120_000
        ? previous.elapsed + gap
        : 0,
  }
}

async function stopHost(record: Registration, live: AgentHost.Connection, options: Options, reason: string) {
  if (!await SessionHostProcess.matches(record)) return true
  const conditional = reason !== "explicit-stop"
  const self = record.pid === process.pid
  const response = await fetch(`${live.url}/api/session/${record.sessionID}/runtime/close?force=true${conditional ? "&ifIdle=true" : ""}`, {
    method: "POST",
    headers: live.headers,
    signal: AbortSignal.timeout(60_000),
    redirect: "error",
  })
  const result = await response.json().catch(() => undefined)
  const settled = response.ok && typeof result?.data === "boolean"
  const missing = response.status === 404 && result?._tag === "SessionNotFoundError" && result.sessionID === record.sessionID
  if (!settled && !missing) throw new Error(`Session runtime could not close (${response.status})`)
  if (conditional && settled && result.data === false) {
    await FlockAsync.withLock(lockKey(record.sessionID), async () => {
      const current = await read(record.sessionID, options)
      if (current?.hostID === record.hostID && !current.runtimeSettledAt) {
        await write(files(record.sessionID, options).registration, { ...current, closing: false })
      }
    }, { dir: path.join(directory(options), "locks"), timeoutMs: 10_000 })
    return false
  }
  await FlockAsync.withLock(
    lockKey(record.sessionID),
    async () => {
      const current = await read(record.sessionID, options)
      if (current?.hostID !== record.hostID)
        throw new Error("Session host ownership changed")
      if (!await SessionHostProcess.matches(record)) return
      await write(files(record.sessionID, options).registration, {
        ...current, closing: true, runtimeSettledAt: current.runtimeSettledAt ?? Date.now(),
      })
      await appendFile(files(record.sessionID, options).log, JSON.stringify({ event: "session-host-retire", hostID: record.hostID, reason, at: new Date().toISOString() }) + "\n").catch(() => undefined)
      // Self-retirement must run the host's cleanup and cannot wait for its own PID to exit.
      // Windows SIGTERM would terminate immediately, bypassing those cleanup handlers.
      if (self) {
        process.emit("SIGTERM", "SIGTERM")
        return
      }
      await SessionHostProcess.signal(record, "SIGTERM")
    },
    { dir: path.join(directory(options), "locks"), timeoutMs: 10_000 },
  )
  if (self) return true
  const exited = Date.now() + transportDrainMs
  while (await SessionHostProcess.matches(record) && Date.now() < exited) await Bun.sleep(50)
  await terminateRetiredHost(record)
  await removeRegistration(record, options)
  return true
}

async function terminateRetiredHost(record: Registration) {
  if (!await SessionHostProcess.matches(record)) return
  await SessionHostProcess.signal(record, "SIGKILL")
  const killed = Date.now() + 5_000
  while (await SessionHostProcess.matches(record)) {
    if (Date.now() > killed) throw new Error("The retired Session host process did not exit")
    await Bun.sleep(50)
  }
}

async function removeRegistration(record: Pick<Registration, "sessionID" | "hostID">, options: Options) {
  await FlockAsync.withLock(
    lockKey(record.sessionID),
    async () => {
      if ((await read(record.sessionID, options))?.hostID !== record.hostID) return
      await rm(files(record.sessionID, options).registration, { force: true })
      await rm(files(record.sessionID, options).secret, { force: true })
    },
    { dir: path.join(directory(options), "locks"), timeoutMs: 10_000 },
  )
}

/** A renderer owns this lease; ensuring or retaining a host does not attach a terminal. */
export async function attach(sessionID: SessionID, options: Options = {}, expectedHostID?: string, signal?: AbortSignal) {
  await using lock = await FlockAsync.acquire(lockKey(sessionID), {
    dir: path.join(directory(options), "locks"),
    timeoutMs: 70_000,
    signal,
  })
  signal?.throwIfAborted()
  const record = await read(sessionID, options)
  if (expectedHostID && record?.hostID !== expectedHostID)
    throw new Error("The Session host changed before terminal attachment; retry connecting")
  const live = record && await connection(record, options, signal)
  signal?.throwIfAborted()
  if (!record || !live) throw new Error("Session host is unavailable")
  if (record.closing) throw new Error("The Session host is closing")
  return await rendererLease(sessionID, record.hostID, options, signal)
}

async function rendererLease(sessionID: SessionID, hostID: string, options: Options, signal?: AbortSignal) {
  const clients = path.join(files(sessionID, options).root, `${sessionID}.clients`)
  await mkdir(clients, { recursive: true, mode: 0o700 })
  const clientID = randomUUID()
  const file = path.join(clients, `${clientID}.json`)
  const duration = options.leaseDuration ?? 15_000
  const heartbeat = () => write(file, { hostID, clientID, expiresAt: Date.now() + duration })
  await heartbeat()
  if (signal?.aborted) {
    await rm(file, { force: true })
    signal.throwIfAborted()
  }
  const state = { pending: Promise.resolve(), released: false }
  const timer = setInterval(
    () => {
      state.pending = state.pending.then(heartbeat).catch(() => {})
    },
    Math.max(50, Math.floor(duration / 3)),
  )
  timer.unref()
  return {
    get released() { return state.released },
    async release() {
      state.released = true
      clearInterval(timer)
      await state.pending
      await rm(file, { force: true })
    },
  }
}

export async function attachment(sessionID: SessionID, options: Options = {}) {
  const record = await read(sessionID, options)
  if (!record) return { attached: false, background: false }
  const clients = path.join(files(sessionID, options).root, `${sessionID}.clients`)
  const names = await readdir(clients).catch(() => [])
  const { decodeClientLease } = await import("./session-host-schema")
  const leases = await Promise.all(
    names
      .filter((name) => /^[a-f0-9-]+\.json$/.test(name))
      .map(
        async (name) =>
          decodeClientLease(
            await Bun.file(path.join(clients, name))
              .json()
              .catch(() => undefined),
          ).valueOrUndefined,
      ),
  )
  return {
    background: record.background,
    attached: leases.some((lease) => lease?.hostID === record.hostID && lease.expiresAt > Date.now()),
  }
}

// Prepare only catalog/configuration state. Opening runtime here would run hooks
// before the terminal has resolved placement and acquired its attachment.
export async function prepareStartup(input: {
  url: string
  sessionID: SessionID
  directory: string
  headers: Readonly<Record<string, string>>
  signal: AbortSignal
}) {
  const { Schema } = await import("effect")
  const response = await fetch(`${input.url}/api/session/${input.sessionID}`, { headers: input.headers, signal: input.signal })
  const session = response.ok
    ? Schema.decodeUnknownOption(Schema.Struct({
        data: Schema.Struct({
          location: Schema.Struct({ directory: Schema.String }),
          parentID: Schema.optional(Schema.String),
          metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
        }),
      }))(await response.json()).valueOrUndefined?.data
    : undefined
  if (!session && response.status !== 404) return
  if (session && (session.parentID || ["sessionWorktree", "taskIsolation", "staticWorkflow", "dynamicWorkflow"]
    .some((key) => session.metadata?.[key] !== undefined))) return
  const url = new URL("/config/providers", input.url)
  url.searchParams.set("directory", session?.location.directory ?? input.directory)
  const catalog = await fetch(url, { headers: input.headers, signal: input.signal })
  await catalog.arrayBuffer()
  return catalog.ok
}

export async function run(input: { sessionID: SessionID; directory: string; hostID: string }) {
  const options = { stateDirectory: process.env.STODEX_AGENT_HOST_STATE }
  const target = files(input.sessionID, options)
  const { decodeSecret } = await import("./session-host-schema")
  const secret = decodeSecret(await Bun.file(target.secret).json()).valueOrUndefined
  if (!secret || secret.hostID !== input.hostID) throw new Error("Session host launch ownership changed")
  process.env.STODEX_SERVER_PASSWORD = secret.password
  process.env.STODEX_SERVER_USERNAME = "stodex"
  process.env.STODEX_HOST_SESSION_ID = input.sessionID
  process.env.STODEX_CLIENT = "tui"
  process.chdir(await workingDirectory(input.directory))
  const started = performance.now()
  const processStartedAt = await SessionHostProcess.startedAt(process.pid)
  const { Server } = await import("../server/server")
  console.info("session host startup", { stage: "modules-ready", elapsedMs: Math.round(performance.now() - started) })
  // Hosts publish their address through registration and do not need port 4096.
  // Avoid constructing a failed listener first when another host already owns it.
  const startup = process.env.STODEX_HOST_PREPARE_STARTUP === "1"
    ? Promise.withResolvers<(signal: AbortSignal) => Promise<boolean | undefined>>()
    : undefined
  const server = await Server.listen({
    hostname: "127.0.0.1", port: 0, preferDefaultPort: false,
    sessionStartup: startup && { sessionID: input.sessionID, directory: input.directory, listening: startup.promise },
  })
  console.info("session host startup", { stage: "listener-ready", elapsedMs: Math.round(performance.now() - started) })
  const preparing = new AbortController()
  startup?.resolve((signal) => prepareStartup({
    url: server.url.origin,
    sessionID: input.sessionID,
    directory: input.directory,
    headers: { Authorization: `Basic ${Buffer.from(`stodex:${secret.password}`).toString("base64")}` },
    signal: AbortSignal.any([signal, preparing.signal]),
  }))
  await write(target.registration, {
    schemaVersion: 1,
    hostID: input.hostID,
    sessionID: input.sessionID,
    pid: process.pid,
    url: server.url.origin,
    directory: input.directory,
    version: InstallationVersion,
    background: false,
    idleClose: true,
    startedAt: Date.now(),
    processStartedAt,
  } satisfies Registration).catch(async (error) => {
    preparing.abort()
    await server.stop(true)
    throw error
  })
  const supervisor = manager(options)
  const pending = { active: false, task: Promise.resolve(false) }
  const maintenance = setInterval(() => {
    if (pending.active) return
    pending.active = true
    pending.task = supervisor.collectIdle(input.sessionID)
      .catch(() => false)
      .finally(() => {
        pending.active = false
      })
  }, 60_000)
  maintenance.unref()
  const signal = await new Promise<string>((resolve) => {
    process.once("SIGINT", () => resolve("SIGINT"))
    process.once("SIGTERM", () => resolve("SIGTERM"))
  })
  console.info(JSON.stringify({ event: "session-host-shutdown", hostID: input.hostID, signal, at: new Date().toISOString() }))
  clearInterval(maintenance)
  preparing.abort()
  const registration = await read(input.sessionID, options)
  const draining = server.stop(true).then(() => pending.task)
  if (registration?.hostID === input.hostID && registration.runtimeSettledAt !== undefined) {
    const timeout = Promise.withResolvers<boolean>()
    const timer = setTimeout(() => timeout.resolve(false), transportDrainMs)
    const drained = await Promise.race([draining.then(() => true), timeout.promise]).finally(() => clearTimeout(timer))
    if (!drained) {
      // The dedicated CLI exits when run returns. Keep ownership fenced until its PID exits.
      console.warn("Session runtime settled; exiting after transport shutdown timed out")
      return
    }
  } else {
    await draining
  }
  await removeRegistration(input, options)
}

export * as SessionHostControl from "./session-host-control"

async function workingDirectory(directory: string, fallback = GlobalPaths.Path.home) {
  const info = await stat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  // Only the process launch needs an existing cwd. The Session's Location and
  // filesystem tool paths must continue to point at the original project.
  if (!info) return fallback
  if (!info.isDirectory()) throw new Error(`Not a directory: ${directory}`)
  return directory
}
