import { randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import { mkdir, open, readdir, rename, rm } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { Global } from "@opencode-ai/core/global"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { AgentHost } from "@opencode-ai/core/session/agent-host"
import { AgentView } from "@opencode-ai/schema/agent-view"
import { CrossSession } from "@opencode-ai/core/session/cross-session"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { Flock } from "@opencode-ai/core/util/flock"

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
  startedAt: Schema.Number,
})
type Registration = typeof Registration.Type
const Secret = Schema.Struct({ hostID: Schema.String, password: Schema.String })
const decodeRegistration = Schema.decodeUnknownOption(Registration)
const decodeSecret = Schema.decodeUnknownOption(Secret)
const ClientLease = Schema.Struct({ hostID: Schema.String, clientID: Schema.String, expiresAt: Schema.Number })
const idleRetentionMs = 5 * 60_000

export type Options = {
  stateDirectory?: string
  env?: NodeJS.ProcessEnv
  readyTimeout?: number
  leaseDuration?: number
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
  return decodeRegistration(
    await Bun.file(files(sessionID, options).registration)
      .json()
      .catch(() => undefined),
  ).valueOrUndefined
}

async function write(file: string, value: unknown) {
  const temporary = `${file}.${randomUUID()}.tmp`
  const handle = await open(temporary, "wx", 0o600)
  await handle.writeFile(JSON.stringify(value)).finally(() => handle.close())
  await rename(temporary, file)
}

async function connection(record: Registration, options: Options): Promise<AgentHost.Connection | undefined> {
  const secret = decodeSecret(
    await Bun.file(files(record.sessionID, options).secret)
      .json()
      .catch(() => undefined),
  ).valueOrUndefined
  if (!secret || secret.hostID !== record.hostID) return
  if (!URL.canParse(record.url)) return
  const url = new URL(record.url)
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password) return
  const headers = { Authorization: `Basic ${Buffer.from(`opencode:${secret.password}`).toString("base64")}` }
  const response = await fetch(new URL("/api/health", url), {
    headers,
    signal: AbortSignal.timeout(1500),
    redirect: "error",
  }).catch(() => undefined)
  if (!response?.ok) return
  const body = await response.json().catch(() => undefined)
  if (body?.healthy !== true) return
  return { ...record, headers }
}

const failure = (cause: unknown) =>
  new AgentHost.Error({ message: cause instanceof Error ? cause.message : String(cause) })

/** One authenticated process per complete Session ID. This owns processes, never model execution. */
export function manager(options: Options = {}): AgentHost.Interface & {
  collectIdle: (sessionID: SessionSchema.ID, now?: number) => Effect.Effect<boolean, AgentHost.Error>
  stopIfUnattached: (sessionID: SessionSchema.ID, hostID: string) => Effect.Effect<void, AgentHost.Error>
} {
  const idle = new Map<SessionSchema.ID, Idle>()
  const locked = <A>(sessionID: SessionSchema.ID, operation: () => Promise<A>) =>
    Effect.tryPromise({
      try: (signal) =>
        Flock.withLock(`agent-host:${sessionID}`, operation, {
          dir: path.join(directory(options), "locks"),
          signal,
          timeoutMs: (options.readyTimeout ?? 60_000) + 10_000,
        }),
      catch: failure,
    })
  return {
    ensure: ({ sessionID, directory: cwd }) =>
      locked(sessionID, async () => {
        const previous = await read(sessionID, options)
        const live = previous && (await connection(previous, options))
        if (live && previous?.closing) throw new Error("The Session host is closing; wait for it to settle")
        if (live) return live
        if (previous && alive(previous.pid))
          throw new Error(
            "The existing Session host is alive but unavailable; it must settle before another host can start",
          )
        const target = files(sessionID, options)
        await mkdir(target.root, { recursive: true, mode: 0o700 })
        const hostID = randomUUID()
        await write(target.secret, { hostID, password: randomUUID() + randomUUID() })
        const log = await open(target.log, "a", 0o600)
        const source =
          !process.argv[1]?.includes("$bunfs") && /(?:bun|node)(?:\.exe)?$/i.test(path.basename(process.execPath))
        const argv = [
          ...(source ? ["run", "--conditions=browser", fileURLToPath(new URL("../cli.ts", import.meta.url))] : []),
          "session-host",
          "--session",
          sessionID,
          "--directory",
          cwd,
          "--host-id",
          hostID,
        ]
        const child = spawn(process.execPath, argv, {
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
          if (exit.error) throw new Error(`${exit.error}\n${(await Bun.file(target.log).text()).slice(-4000)}`)
          await Bun.sleep(50)
        }
        // Only the child created by this attempt may be terminated on startup failure.
        child.kill()
        throw new Error(`Session host did not become ready\n${(await Bun.file(target.log).text()).slice(-4000)}`)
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
        const live = record && (await connection(record, options))
        if (!record || !live) return
        await write(files(sessionID, options).registration, { ...record, closing: true })
        return { record, live }
      }).pipe(
        Effect.flatMap((target) =>
          Effect.tryPromise({
            try: async () => {
              if (!target) return
              // Runtime settlement can call back into host admission. Never hold its file lock while waiting.
              await stopHost(target.record, target.live, options)
              idle.delete(sessionID)
            },
            catch: failure,
          }),
        ),
      ),
    stopIfUnattached: (sessionID, hostID) =>
      locked(sessionID, async () => {
        const record = await read(sessionID, options)
        if (!record || record.hostID !== hostID || record.background) return
        const live = await connection(record, options)
        if (!live && alive(record.pid)) throw new Error("The Session host is alive but unavailable; retry closing it")
        if (!live || (await attachment(sessionID, options)).attached) return
        // Attachment admission uses this same lock. Once closing is persisted,
        // a new renderer cannot attach between this check and runtime settlement.
        await write(files(sessionID, options).registration, { ...record, closing: true })
        return { record, live }
      }).pipe(
        Effect.flatMap((target) =>
          Effect.tryPromise({
            try: async () => {
              if (!target) return
              await stopHost(target.record, target.live, options)
              idle.delete(sessionID)
            },
            catch: failure,
          }),
        ),
      ),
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
        if (!response.ok) {
          idle.delete(sessionID)
          return
        }
        const info = Schema.decodeUnknownSync(Schema.Struct({ data: AgentView.Info }))(await response.json()).data
        const lease = await attachment(sessionID, options)
        const state = idleTime(idle.get(sessionID), {
          now,
          updatedAt: info.updatedAt,
          eligible: !lease.attached && !info.pinned && info.status !== "working" && info.status !== "needs_input",
        })
        idle.set(sessionID, state)
        if (state.elapsed < idleRetentionMs) return
        await write(files(sessionID, options).registration, { ...record, closing: true })
        return { record, live }
      }).pipe(
        Effect.flatMap((target) =>
          Effect.tryPromise({
            try: async () => {
              if (!target) return false
              await stopHost(target.record, target.live, options)
              idle.delete(sessionID)
              return true
            },
            catch: failure,
          }),
        ),
      ),
  }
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
  const response = await fetch(`${live.url}/api/session/${record.sessionID}/runtime/close?force=true`, {
    method: "POST",
    headers: live.headers,
    signal: AbortSignal.timeout(60_000),
  })
  if (!response.ok && response.status !== 404) throw new Error(`Session runtime could not close (${response.status})`)
  await Flock.withLock(
    `agent-host:${record.sessionID}`,
    async () => {
      if ((await read(record.sessionID, options))?.hostID !== record.hostID)
        throw new Error("Session host ownership changed")
      if (alive(record.pid)) process.kill(record.pid, "SIGTERM")
    },
    { dir: path.join(directory(options), "locks"), timeoutMs: 10_000 },
  )
  const deadline = Date.now() + 10_000
  while (await connection(record, options)) {
    if (Date.now() > deadline) throw new Error("Session host did not stop")
    await Bun.sleep(50)
  }
  const exited = Date.now() + 2_000
  while (alive(record.pid) && Date.now() < exited) await Bun.sleep(50)
  // Model ownership has already settled. A lingering transport/MCP handle must not leak the retired host.
  if (alive(record.pid)) process.kill(record.pid, "SIGKILL")
  const killed = Date.now() + 5_000
  while (alive(record.pid)) {
    if (Date.now() > killed) throw new Error("The retired Session host process did not exit")
    await Bun.sleep(50)
  }
  if ((await read(record.sessionID, options))?.hostID !== record.hostID) return
  await rm(files(record.sessionID, options).registration, { force: true })
  await rm(files(record.sessionID, options).secret, { force: true })
}

export const node = makeGlobalNode({
  service: AgentHost.Service,
  layer: Layer.sync(AgentHost.Service, () => manager()),
  deps: [],
})

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** A renderer owns this lease; ensuring or retaining a host does not attach a terminal. */
export async function attach(sessionID: SessionSchema.ID, options: Options = {}, expectedHostID?: string) {
  await using lock = await Flock.acquire(`agent-host:${sessionID}`, {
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

export function transport(options: Options = {}): CrossSession.TransportInterface {
  const hosts = manager(options)
  const error = (cause: unknown) =>
    new CrossSession.Error({ message: cause instanceof Error ? cause.message : String(cause) })
  const request = (sessionID: SessionSchema.ID, route: string, body: unknown) =>
    Effect.gen(function* () {
      const host = (yield* hosts.list().pipe(Effect.mapError(error))).find((host) => host.sessionID === sessionID)
      if (!host) return yield* new CrossSession.Error({ message: "The target local session host is unavailable" })
      return yield* Effect.tryPromise({
        try: async () => {
          const response = await fetch(host.url + route, {
            method: "POST",
            headers: { ...host.headers, "Content-Type": "application/json" },
            body: JSON.stringify(body),
            redirect: "error",
            signal: AbortSignal.timeout(30_000),
          })
          if (!response.ok)
            throw new Error(
              `The target local session rejected the request (${response.status}): ${await response.text()}`,
            )
          return response
        },
        catch: error,
      })
    })
  return {
    list: () =>
      hosts.list().pipe(
        Effect.mapError(error),
        Effect.flatMap((hosts) =>
          Effect.forEach(
            hosts,
            (host) =>
              Effect.tryPromise({
                try: async () => {
                  const response = await fetch(`${host.url}/api/local-message/roots`, {
                    headers: host.headers,
                    redirect: "error",
                    signal: AbortSignal.timeout(1500),
                  })
                  if (!response.ok) return []
                  const body = await response.json()
                  const roots = Schema.decodeUnknownOption(Schema.Struct({ data: Schema.Array(SessionSchema.ID) }))(
                    body,
                  ).valueOrUndefined
                  return roots?.data.filter((id) => id === host.sessionID) ?? []
                },
                catch: error,
              }).pipe(Effect.catch(() => Effect.succeed([]))),
            { concurrency: "unbounded" },
          ),
        ),
        Effect.map((roots) => roots.flat()),
      ),
    send: (input) =>
      request(input.targetSessionID, "/api/local-message/receive", input).pipe(
        Effect.flatMap((response) =>
          Effect.tryPromise({
            try: async () => {
              const body = await response.json()
              return Schema.decodeUnknownSync(
                Schema.Struct({
                  data: Schema.Struct({
                    inputID: Schema.String,
                    target: Schema.String,
                    status: Schema.Literals(["delivered", "held", "refused"]),
                    message: Schema.String,
                  }),
                }),
              )(body).data
            },
            catch: error,
          }),
        ),
      ),
    wake: (input) => request(input.sessionID, "/api/local-message/wake", input).pipe(Effect.asVoid),
    attachment: (sessionID) => Effect.tryPromise({ try: () => attachment(sessionID, options), catch: error }),
  }
}

export const transportNode = makeGlobalNode({
  service: CrossSession.Transport,
  layer: Layer.sync(CrossSession.Transport, () => transport()),
  deps: [],
})

export async function run(input: { sessionID: SessionSchema.ID; directory: string; hostID: string }) {
  const options = { stateDirectory: process.env.STODEX_AGENT_HOST_STATE }
  const target = files(input.sessionID, options)
  const secret = decodeSecret(await Bun.file(target.secret).json()).valueOrUndefined
  if (!secret || secret.hostID !== input.hostID) throw new Error("Session host launch ownership changed")
  process.env.OPENCODE_SERVER_PASSWORD = secret.password
  process.env.OPENCODE_SERVER_USERNAME = "opencode"
  process.env.STODEX_HOST_SESSION_ID = input.sessionID
  process.env.OPENCODE_CLIENT = "tui"
  process.chdir(input.directory)
  const { Server } = await import("../server/server")
  const server = await Server.listen({ hostname: "127.0.0.1", port: 0 })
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
  } satisfies Registration)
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
  if ((await read(input.sessionID, options))?.hostID !== input.hostID) return
  await rm(target.registration, { force: true })
  await rm(target.secret, { force: true })
}

export * as SessionHost from "./session-host"
