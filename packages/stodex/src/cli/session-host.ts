import { randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import { appendFile, mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises"
import path from "node:path"
import { Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@stodex-ai/core/effect/app-node"
import { Global } from "@stodex-ai/core/global"
import { InstallationVersion } from "@stodex-ai/core/installation/version"
import { AgentHost } from "@stodex-ai/core/session/agent-host"
import { AgentView } from "@stodex-ai/schema/agent-view"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { Flock } from "@stodex-ai/core/util/flock"
import { launchCommand } from "./session-host-launch"
import { SessionHostProcess } from "./session-host-process"

const Registration = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  hostID: Schema.String,
  sessionID: SessionSchema.ID,
  pid: Schema.Number,
  url: Schema.String,
  directory: Schema.String,
  version: Schema.String,
  background: Schema.Boolean,
  closing: Schema.optional(Schema.Boolean),
  shared: Schema.optional(Schema.Boolean),
  startedAt: Schema.Number,
  processStartedAt: Schema.optional(Schema.Number),
})
type Registration = typeof Registration.Type
const Secret = Schema.Struct({ hostID: Schema.String, password: Schema.String })
const decodeRegistration = Schema.decodeUnknownOption(Schema.fromJsonString(Registration))
const decodeSecret = Schema.decodeUnknownOption(Secret)
const ClientLease = Schema.Struct({ hostID: Schema.String, clientID: Schema.String, expiresAt: Schema.Number })
const idleRetentionMs = 5 * 60_000

export type Options = {
  stateDirectory?: string
  env?: NodeJS.ProcessEnv
  readyTimeout?: number
  leaseDuration?: number
  onSpawn?: () => void
}

function directory(options: Options) {
  return path.join(options.stateDirectory ?? process.env.STODEX_AGENT_HOST_STATE ?? Global.Path.state, "agent-hosts")
}

function files(sessionID: SessionSchema.ID, options: Options) {
  if (!/^ses_[a-zA-Z0-9_-]+$/.test(sessionID)) throw new Error("Invalid host Session ID")
  const root = directory(options)
  return {
    root,
    registration: path.join(root, `${sessionID}.json`),
    secret: path.join(root, `${sessionID}.secret`),
    log: path.join(root, `${sessionID}.log`),
  }
}

async function read(sessionID: SessionSchema.ID, options: Options) {
  const record = decodeRegistration(
    await readFile(files(sessionID, options).registration, "utf8")
      .catch(() => undefined),
  ).valueOrUndefined
  if (record && record.sessionID !== sessionID)
    throw new Error(`Session host identity conflict: requested ${sessionID}, but the registration belongs to ${record.sessionID}`)
  return record
}

function lockKey(sessionID: SessionSchema.ID) {
  // Case-insensitive filesystems share the existing filenames; serialize their aliases everywhere.
  return `agent-host:${sessionID.toLowerCase()}`
}

export async function write(file: string, value: unknown) {
  const content = JSON.stringify(value)
  const temporary = `${file}.${randomUUID()}.tmp`
  const handle = await open(temporary, "wx", 0o600)
  try {
    await handle.writeFile(content).finally(() => handle.close())
    // Windows readers and antivirus scanners can briefly deny replacement.
    // Keep the old registration intact until atomic publication succeeds.
    for (let attempt = 0; ; attempt++) {
      const failure = await rename(temporary, file).then(() => undefined, (error: NodeJS.ErrnoException) => error)
      if (!failure) return
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(failure.code ?? "") || attempt >= 10) throw failure
      await Bun.sleep(Math.min(25 * 2 ** attempt, 250))
    }
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}

async function credentials(record: Registration, options: Options): Promise<AgentHost.Connection | undefined> {
  const secret = decodeSecret(
    await Bun.file(files(record.sessionID, options).secret)
      .json()
      .catch(() => undefined),
  ).valueOrUndefined
  if (!secret || secret.hostID !== record.hostID) return
  if (!URL.canParse(record.url)) return
  const url = new URL(record.url)
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password) return
  const headers = { Authorization: `Basic ${Buffer.from(`stodex:${secret.password}`).toString("base64")}` }
  return { ...record, headers }
}

async function connection(record: Registration, options: Options): Promise<AgentHost.Connection | undefined> {
  const host = await credentials(record, options)
  if (!host) return
  const response = await fetch(new URL("/api/health", host.url), {
    headers: host.headers,
    signal: AbortSignal.timeout(1500),
    redirect: "error",
  }).catch(() => undefined)
  if (!response?.ok) return
  const body = await response.json().catch(() => undefined)
  if (body?.healthy !== true) return
  return host
}

const failure = (cause: unknown) =>
  new AgentHost.Error({ message: cause instanceof Error ? cause.message : String(cause) })

/** Lookup for interruption must never start a missing host. */
export async function find(sessionID: SessionSchema.ID, options: Options = {}) {
  const record = await read(sessionID, options)
  if (!record) return
  const live = await connection(record, options)
  if (!live && await SessionHostProcess.matches(record)) throw new Error("The Session host is alive but unavailable")
  return live
}

/** One authenticated process per complete Session ID. This owns processes, never model execution. */
export function manager(options: Options = {}): AgentHost.Interface & {
  collectIdle: (sessionID: SessionSchema.ID, now?: number) => Effect.Effect<boolean, AgentHost.Error>
  stopIfUnattached: (sessionID: SessionSchema.ID, hostID: string) => Effect.Effect<void, AgentHost.Error>
} {
  const idle = new Map<SessionSchema.ID, Idle>()
  const stopping = new Map<string, Promise<void>>()
  const locked = <A>(sessionID: SessionSchema.ID, operation: () => Promise<A>) =>
    Effect.tryPromise({
      try: (signal) =>
        Flock.withLock(lockKey(sessionID), operation, {
          dir: path.join(directory(options), "locks"),
          signal,
          timeoutMs: (options.readyTimeout ?? 60_000) + 10_000,
        }),
      catch: failure,
    })
  const retire = (target: { record: Registration; live: AgentHost.Connection } | undefined) =>
    Effect.tryPromise({
      try: () => {
        if (!target) return Promise.resolve()
        const previous = stopping.get(target.record.hostID)
        if (previous) return previous
        // Runtime settlement can call back into host admission. Never hold its file lock while waiting.
        const pending = stopHost(target.record, target.live, options)
          .then(() => { idle.delete(target.record.sessionID) })
          .finally(() => { stopping.delete(target.record.hostID) })
        stopping.set(target.record.hostID, pending)
        return pending
      },
      catch: failure,
    })
  return {
    ensure: ({ sessionID, directory: cwd }) =>
      locked(sessionID, async () => {
        const previous = await read(sessionID, options)
        const live = previous && (await connection(previous, options))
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
        // The file spans many launches. Mark this attempt, and keep its raw
        // diagnostics out of single-line UI errors such as the resume picker.
        await appendFile(target.log, `\n${JSON.stringify({
          event: "session-host-launch", hostID, startedAt: new Date().toISOString(), entry: command[0],
        })}\n`, { mode: 0o600 })
        const log = await open(target.log, "a", 0o600)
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
          cwd,
          env: {
            ...process.env,
            ...options.env,
            STODEX_AGENT_HOST_STATE: options.stateDirectory ?? process.env.STODEX_AGENT_HOST_STATE ?? Global.Path.state,
          },
          detached: true,
          windowsHide: true,
          stdio: ["ignore", log.fd, log.fd],
        })
        const exit: { error?: string } = {}
        child.once("spawn", () => options.onSpawn?.())
        child.on("error", (error) => {
          exit.error = error.message
        })
        child.on("exit", (code, signal) => {
          exit.error = `Session host exited (${code ?? signal})`
        })
        child.unref()
        await log.close()
        const deadline = Date.now() + (options.readyTimeout ?? 60_000)
        while (Date.now() < deadline) {
          const record = await read(sessionID, options)
          const ready = record?.hostID === hostID && (await connection(record, options))
          if (ready) return ready
          if (exit.error) throw new Error(`${exit.error.replace(/\s+/g, " ")}. Log: ${target.log} (attempt ${hostID})`)
          await Bun.sleep(50)
        }
        // Only the child created by this attempt may be terminated on startup failure.
        child.kill()
        throw new Error(
          `Session host did not become ready within ${(options.readyTimeout ?? 60_000) / 1000}s. Log: ${target.log} (attempt ${hostID})`,
        )
      }),
    list: () =>
      Effect.tryPromise({
        try: async () => {
          const names = await readdir(directory(options)).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return []
            throw error
          })
          const records = await Promise.all(
            names
              .filter((name) => /^ses_[a-zA-Z0-9_-]+\.json$/.test(name))
              .map(async (name) => {
                const record = await read(SessionSchema.ID.make(name.slice(0, -5)), options)
                return record && (await connection(record, options))
              }),
          )
          return records.filter((record): record is AgentHost.Connection => !!record)
        },
        catch: failure,
      }),
    retain: (sessionID, background) =>
      locked(sessionID, async () => {
        const record = await read(sessionID, options)
        if (!record || !(await connection(record, options))) throw new Error("Session host is unavailable")
        if (record.closing) throw new Error("The Session host is closing")
        await write(files(sessionID, options).registration, { ...record, background })
      }),
    stop: (sessionID) =>
      locked(sessionID, async () => {
        const record = await read(sessionID, options)
        if (!record || !await SessionHostProcess.matches(record)) return
        const live = await credentials(record, options)
        if (!live) throw new Error("Session host credentials are unavailable; retry closing it")
        await write(files(sessionID, options).registration, { ...record, closing: true })
        return { record, live }
      }).pipe(Effect.flatMap(retire)),
    stopIfUnattached: (sessionID, hostID) =>
      locked(sessionID, async () => {
        const record = await read(sessionID, options)
        if (!record || record.hostID !== hostID || record.background) return
        if ((await attachment(sessionID, options)).attached || !await SessionHostProcess.matches(record)) return
        // Closing has its own authenticated settlement request and timeout. A short health
        // probe must not prevent a busy host from receiving that request in the first place.
        const live = await credentials(record, options)
        if (!live) throw new Error("Session host credentials are unavailable; retry closing it")
        if (record.shared && await sharedWork(live, sessionID)) return
        // Attachment admission uses this same lock. Once closing is persisted,
        // a new renderer cannot attach between this check and runtime settlement.
        await write(files(sessionID, options).registration, { ...record, closing: true })
        return { record, live }
      }).pipe(Effect.flatMap(retire)),
    collectIdle: (sessionID, now = Date.now()) =>
      locked(sessionID, async () => {
        const record = await read(sessionID, options)
        const live = record && (await connection(record, options))
        if (!record || !live || record.closing) {
          idle.delete(sessionID)
          return
        }
        const response = await fetch(`${live.url}/api/agent-view/${sessionID}/status`, {
          headers: live.headers,
          signal: AbortSignal.timeout(10_000),
        })
        const info = response.ok
          ? Schema.decodeUnknownSync(Schema.Struct({ data: AgentView.Info }))(await response.json()).data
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
        return { record, live }
      }).pipe(Effect.flatMap((target) => retire(target).pipe(Effect.as(!!target)))),
  }
}

async function sharedWork(host: AgentHost.Connection, owner: SessionSchema.ID) {
  const response = await fetch(`${host.url}/api/session/active`, {
    headers: host.headers,
    signal: AbortSignal.timeout(10_000),
  })
  // Failure to inspect shared execution must never authorize process retirement.
  if (!response.ok) return true
  const statuses = Schema.decodeUnknownSync(Schema.Struct({
    data: Schema.Record(Schema.String, Schema.Struct({ type: Schema.Literal("running") })),
  }))(await response.json())
  return Object.keys(statuses.data).some((id) => id !== owner)
}

export async function share(sessionID: SessionSchema.ID, options: Options = {}) {
  await using lock = await Flock.acquire(lockKey(sessionID), {
    dir: path.join(directory(options), "locks"),
    timeoutMs: 70_000,
  })
  const record = await read(sessionID, options)
  if (!record || record.closing || !await SessionHostProcess.matches(record)) throw new Error("The shared Session host is unavailable")
  if (!record.shared) await write(files(sessionID, options).registration, { ...record, shared: true })
}

async function missingSession(live: AgentHost.Connection, sessionID: SessionSchema.ID, status: number) {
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

async function stopHost(record: Registration, live: AgentHost.Connection, options: Options) {
  if (!await SessionHostProcess.matches(record)) return
  const self = record.pid === process.pid
  const response = await fetch(`${live.url}/api/session/${record.sessionID}/runtime/close?force=true`, {
    method: "POST",
    headers: live.headers,
    signal: AbortSignal.timeout(60_000),
    redirect: "error",
  })
  if (!response.ok && response.status !== 404) throw new Error(`Session runtime could not close (${response.status})`)
  await Flock.withLock(
    lockKey(record.sessionID),
    async () => {
      if ((await read(record.sessionID, options))?.hostID !== record.hostID)
        throw new Error("Session host ownership changed")
      if (!await SessionHostProcess.matches(record)) return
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
  if (self) return
  const deadline = Date.now() + 10_000
  while (await connection(record, options)) {
    if (Date.now() > deadline) throw new Error("Session host did not stop")
    await Bun.sleep(50)
  }
  const exited = Date.now() + 2_000
  while (SessionHostProcess.alive(record.pid) && Date.now() < exited) await Bun.sleep(50)
  // Model ownership has already settled. A lingering transport/MCP handle must not leak the retired host.
  await SessionHostProcess.signal(record, "SIGKILL")
  const killed = Date.now() + 5_000
  while (await SessionHostProcess.matches(record)) {
    if (Date.now() > killed) throw new Error("The retired Session host process did not exit")
    await Bun.sleep(50)
  }
  await removeRegistration(record, options)
}

async function removeRegistration(record: Pick<Registration, "sessionID" | "hostID">, options: Options) {
  await Flock.withLock(
    lockKey(record.sessionID),
    async () => {
      if ((await read(record.sessionID, options))?.hostID !== record.hostID) return
      await rm(files(record.sessionID, options).registration, { force: true })
      await rm(files(record.sessionID, options).secret, { force: true })
    },
    { dir: path.join(directory(options), "locks"), timeoutMs: 10_000 },
  )
}

export const node = makeGlobalNode({
  service: AgentHost.Service,
  layer: Layer.sync(AgentHost.Service, () => manager()),
  deps: [],
})

/** A renderer owns this lease; ensuring or retaining a host does not attach a terminal. */
export async function attach(sessionID: SessionSchema.ID, options: Options = {}, expectedHostID?: string) {
  await using lock = await Flock.acquire(lockKey(sessionID), {
    dir: path.join(directory(options), "locks"),
    timeoutMs: 70_000,
  })
  const record = await read(sessionID, options)
  if (expectedHostID && record?.hostID !== expectedHostID)
    throw new Error("The Session host changed before terminal attachment; retry connecting")
  if (!record || !(await connection(record, options))) throw new Error("Session host is unavailable")
  if (record.closing) throw new Error("The Session host is closing")
  const clients = path.join(files(sessionID, options).root, `${sessionID}.clients`)
  await mkdir(clients, { recursive: true, mode: 0o700 })
  const clientID = randomUUID()
  const file = path.join(clients, `${clientID}.json`)
  const duration = options.leaseDuration ?? 15_000
  const heartbeat = () => write(file, { hostID: record.hostID, clientID, expiresAt: Date.now() + duration })
  await heartbeat()
  const state = { pending: Promise.resolve() }
  const timer = setInterval(
    () => {
      state.pending = state.pending.then(heartbeat).catch(() => {})
    },
    Math.max(50, Math.floor(duration / 3)),
  )
  timer.unref()
  return {
    async release() {
      clearInterval(timer)
      await state.pending
      await rm(file, { force: true })
    },
  }
}

export async function attachment(sessionID: SessionSchema.ID, options: Options = {}) {
  const record = await read(sessionID, options)
  if (!record) return { attached: false, background: false }
  const clients = path.join(files(sessionID, options).root, `${sessionID}.clients`)
  const names = await readdir(clients).catch(() => [])
  const leases = await Promise.all(
    names
      .filter((name) => /^[a-f0-9-]+\.json$/.test(name))
      .map(
        async (name) =>
          Schema.decodeUnknownOption(ClientLease)(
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

export async function run(input: { sessionID: SessionSchema.ID; directory: string; hostID: string }) {
  const options = { stateDirectory: process.env.STODEX_AGENT_HOST_STATE }
  const target = files(input.sessionID, options)
  const secret = decodeSecret(await Bun.file(target.secret).json()).valueOrUndefined
  if (!secret || secret.hostID !== input.hostID) throw new Error("Session host launch ownership changed")
  process.env.STODEX_SERVER_PASSWORD = secret.password
  process.env.STODEX_SERVER_USERNAME = "stodex"
  process.env.STODEX_HOST_SESSION_ID = input.sessionID
  process.env.STODEX_CLIENT = "tui"
  process.chdir(input.directory)
  const started = performance.now()
  const processStartedAt = await SessionHostProcess.startedAt(process.pid)
  const { Server } = await import("../server/server")
  console.info("session host startup", { stage: "modules-ready", elapsedMs: Math.round(performance.now() - started) })
  // Hosts publish their address through registration and do not need port 4096.
  // Avoid constructing a failed listener first when another host already owns it.
  const server = await Server.listen({ hostname: "127.0.0.1", port: 0, preferDefaultPort: false })
  console.info("session host startup", { stage: "listener-ready", elapsedMs: Math.round(performance.now() - started) })
  await write(target.registration, {
    schemaVersion: 1,
    hostID: input.hostID,
    sessionID: input.sessionID,
    pid: process.pid,
    url: server.url.origin,
    directory: input.directory,
    version: InstallationVersion,
    background: false,
    startedAt: Date.now(),
    processStartedAt,
  } satisfies Registration).catch(async (error) => {
    await server.stop(true)
    throw error
  })
  const supervisor = manager(options)
  const pending = { active: false, task: Promise.resolve(false) }
  const maintenance = setInterval(() => {
    if (pending.active) return
    pending.active = true
    pending.task = Effect.runPromise(supervisor.collectIdle(input.sessionID))
      .catch(() => false)
      .finally(() => {
        pending.active = false
      })
  }, 60_000)
  maintenance.unref()
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve)
    process.once("SIGTERM", resolve)
  })
  clearInterval(maintenance)
  await server.stop(true)
  await pending.task
  await removeRegistration(input, options)
}

export * as SessionHost from "./session-host"
