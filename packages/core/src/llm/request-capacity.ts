import { createHash, randomUUID } from "node:crypto"
import { mkdirSync } from "node:fs"
import path from "node:path"
import { Effect, Layer } from "effect"
import { LLMError, UnknownProviderReason } from "@stodex-ai/llm"
import { RequestAdmission } from "@stodex-ai/llm/route"
import { open } from "#capacity-database"
import { Global } from "../global"
import { makeGlobalNode } from "../effect/app-node"

const MAX_AUTO = 256
const CACHE_MS = 24 * 60 * 60 * 1000
const DEAD_GRACE_MS = 15_000
// Static workflow workers also use "background", but unlike housekeeping
// they perform user-requested work and must retain the pool's parallelism.
const MAINTENANCE = 2
const maintenance = new Set([
  "session_memory",
  "extract_memories",
  "auto_dream",
  "generate_session_title",
  "teleport_generate_title",
  "prompt_suggestion",
])

type Input = Parameters<RequestAdmission.Interface["acquire"]>[0]
type Pool = {
  key: string
  effective: number
  verified: number
  successes: number
  epoch: number
  failures: number
  probe_at: number
  cooldown: number
  updated: number
  configured: number | null
}
type Ticket = {
  id: string
  key: string
  pid: number
  owner: string
  status: number
  created: number
  touched: number
  priority: number
  max_limit: number | null
  epoch: number
  overlap: number
}

function capacity(current: Pool, tickets: Ticket[]) {
  const limits = tickets.flatMap((item) => (item.max_limit === null ? [] : [item.max_limit]))
  const total = Math.min(current.effective, limits.length ? Math.min(...limits) : MAX_AUTO)
  // Only user work can probe a newly increased limit. Explicit parallelism
  // is usable immediately until the provider has rejected it.
  const shared = current.configured !== null && !current.failures ? total : Math.min(total, current.verified)
  return { total, shared }
}

/** Cross-model/cross-alias identity from the resolved transport credentials. No secrets are stored. */
export function key(input: RequestAdmission.Target & { readonly policy?: RequestAdmission.Policy }) {
  const url = new URL(input.url)
  const protocol = url.protocol === "wss:" ? "https:" : url.protocol === "ws:" ? "http:" : url.protocol
  const service = `${protocol}//${url.host}${url.pathname.replace(/\/(chat\/completions|responses|messages)\/?$/, "").replace(/\/+$/, "")}`
  const headers = Object.fromEntries(Object.entries(input.headers).map(([name, value]) => [name.toLowerCase(), value]))
  const credentials = [
    headers.authorization?.replace(/^Bearer\s+/i, ""),
    headers["x-api-key"],
    headers["api-key"],
    url.searchParams.get("key"),
    url.searchParams.get("api_key"),
    url.searchParams.get("access_token"),
  ].filter((value): value is string => !!value)
  const identity = input.policy?.group?.trim()
    ? [url.host, "group", input.policy.group.trim()]
    : [service, [...new Set(credentials)].sort()]
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex")
}

/** Exact concurrency signals only. Overload and generic 5xx never change a key's capacity. */
export function pressure(outcome: RequestAdmission.Outcome) {
  if (outcome.type !== "error") return { type: "none" as const, delay: 0 }
  const error = outcome.error
  const metadata =
    error instanceof LLMError
      ? "providerMetadata" in error.reason
        ? error.reason.providerMetadata
        : undefined
      : error.providerMetadata
  const detail = metadata?.streamError
  const message = [
    error.message,
    typeof detail === "object" && detail !== null ? JSON.stringify(detail) : "",
    error instanceof LLMError && "http" in error.reason ? error.reason.http?.body : "",
  ].join(" ")
  const delay =
    error instanceof LLMError
      ? error.retryAfterMs
      : typeof detail === "object" &&
          detail !== null &&
          "retryAfterMs" in detail &&
          typeof detail.retryAfterMs === "number"
        ? detail.retryAfterMs
        : undefined
  const retryAfter = Number.isFinite(delay) ? Math.max(0, delay!) : 0
  if (
    /gateway_concurrency_limit|concurrency[_ ]limit[_ ]exceeded|too many concurrent|max(?:imum)? concurrent requests/i.test(
      message,
    )
  )
    return { type: "concurrency" as const, delay: Math.max(2000, retryAfter) }
  if (
    error instanceof LLMError
      ? error.reason._tag === "RateLimit"
      : error.retryable && /rate_limit|rate limit|"status":429/.test(message)
  )
    return { type: "rate" as const, delay: Math.max(1000, retryAfter) }
  return { type: "none" as const, delay: 0 }
}

/** A paused live process retains ownership; only confirmed process death permits reclamation. */
function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !(typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH")
  }
}

export function make(filename: string, options: { readonly now?: () => number } = {}) {
  mkdirSync(path.dirname(filename), { recursive: true })
  const db = open(filename)
  const owner = randomUUID()
  const now = options.now ?? Date.now
  db.exec(`PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS pool (
      key TEXT PRIMARY KEY, effective INTEGER NOT NULL, verified INTEGER NOT NULL,
      successes INTEGER NOT NULL, epoch INTEGER NOT NULL, failures INTEGER NOT NULL,
      probe_at INTEGER NOT NULL, cooldown INTEGER NOT NULL, updated INTEGER NOT NULL, configured INTEGER
    );
    CREATE TABLE IF NOT EXISTS ticket (
      id TEXT PRIMARY KEY, key TEXT NOT NULL, pid INTEGER NOT NULL, owner TEXT NOT NULL,
      status INTEGER NOT NULL, created INTEGER NOT NULL, touched INTEGER NOT NULL,
      priority INTEGER NOT NULL, max_limit INTEGER, epoch INTEGER NOT NULL, overlap INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ticket_pool ON ticket(key, status);`)

  const transaction = <T>(fn: () => T): T => {
    db.exec("BEGIN IMMEDIATE")
    try {
      const value = fn()
      db.exec("COMMIT")
      return value
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  }
  const pool = (key: string) => db.get<Pool>("SELECT * FROM pool WHERE key = ?", key)!
  const save = (value: Pool) =>
    db.run(
      "UPDATE pool SET effective=?, verified=?, successes=?, epoch=?, failures=?, probe_at=?, cooldown=?, updated=?, configured=? WHERE key=?",
      value.effective,
      value.verified,
      value.successes,
      value.epoch,
      value.failures,
      value.probe_at,
      value.cooldown,
      value.updated,
      value.configured,
      value.key,
    )
  const remove = (id: string) => db.run("DELETE FROM ticket WHERE id=? AND owner=?", id, owner)
  const sweepAt = new Map<string, number>()
  const cleanup = (key: string, time: number) => {
    const owners = db.all<{ pid: number }>("SELECT DISTINCT pid FROM ticket WHERE key=? AND status<>2", key)
    for (const entry of owners) {
      if (alive(entry.pid)) continue
      db.run("DELETE FROM ticket WHERE key=? AND pid=? AND status=0", key, entry.pid)
      // Remote cancellation is not instantaneous. Reserve a short drain interval after a crash.
      db.run("UPDATE ticket SET status=2, touched=? WHERE key=? AND pid=? AND status=1", time, key, entry.pid)
    }
    db.run("DELETE FROM ticket WHERE key=? AND status=2 AND touched<=?", key, time - DEAD_GRACE_MS)
  }
  const enqueue = (input: Input) =>
    transaction(() => {
      const time = now()
      const identity = key(input)
      const max = input.policy?.max ?? null
      if (max !== null && (!Number.isSafeInteger(max) || max < 1)) throw new Error("Invalid concurrency maximum")
      cleanup(identity, time)
      db.run("INSERT OR IGNORE INTO pool VALUES (?, ?, 1, 0, 0, 0, 0, 0, ?, ?)", identity, max ?? 1, time, max)
      const current = pool(identity)
      const count = db.get<{ n: number }>("SELECT COUNT(*) n FROM ticket WHERE key=?", identity)!.n
      if (count === 0 && current.updated < time - CACHE_MS) {
        Object.assign(current, {
          effective: max ?? 1,
          verified: 1,
          successes: 0,
          epoch: current.epoch + 1,
          failures: 0,
          probe_at: 0,
          cooldown: 0,
          configured: max,
        })
      }
      if (max !== null && current.configured !== max && count === 0) {
        // Automatic and explicitly capped callers share the same credential pool.
        // Switching caller policy cannot erase an observed upstream rejection.
        Object.assign(
          current,
          current.failures > 0
            ? {
                effective: Math.min(current.effective, max),
                verified: Math.min(current.verified, max),
                configured: max,
              }
            : { effective: max, verified: 1, successes: 0, epoch: current.epoch + 1, configured: max },
        )
      }
      if (max === null && count === 0) current.configured = null
      current.updated = time
      save(current)
      const id = randomUUID()
      const priority =
        input.priority === "foreground"
          ? 0
          : maintenance.has(input.querySource ?? "")
            ? MAINTENANCE
            : input.priority === "background"
              ? 1
              : 0
      db.run(
        "INSERT INTO ticket VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, 0, 0)",
        id,
        identity,
        process.pid,
        owner,
        time,
        time,
        priority,
        max,
      )
      return { id, key: identity }
    })
  const poll = (ticket: { id: string; key: string }) => {
    const time = now()
    if ((sweepAt.get(ticket.key) ?? 0) <= time) {
      transaction(() => cleanup(ticket.key, time))
      sweepAt.set(ticket.key, time + 250)
    }
    // Waiting readers do not take SQLite's write lock; only the queue head can admit.
    const head = db.get<{ id: string }>(
      "SELECT id FROM ticket WHERE key=? AND status=0 ORDER BY priority, created, rowid LIMIT 1",
      ticket.key,
    )
    if (head?.id !== ticket.id) return false
    return transaction(() => {
      const time = now()
      cleanup(ticket.key, time)
      const current = pool(ticket.key)
      const waiting = db.all<Ticket>(
        "SELECT * FROM ticket WHERE key=? AND status=0 ORDER BY priority, created, rowid",
        ticket.key,
      )
      if (waiting[0]?.id !== ticket.id || current.cooldown > time) return false
      const running = db.all<Ticket>("SELECT * FROM ticket WHERE key=? AND status<>0", ticket.key)
      const pending = waiting[0].priority === MAINTENANCE
      const active = running.some((item) => item.priority === MAINTENANCE)
      if (pending && active) return false
      const slots = capacity(current, [...waiting, ...running])
      if (running.length >= (pending || active ? slots.shared : slots.total)) return false
      db.run(
        "UPDATE ticket SET status=1, epoch=?, overlap=? WHERE id=? AND owner=?",
        current.epoch,
        running.length + 1,
        ticket.id,
        owner,
      )
      // Every overlapping member sees the observed level, including the first admitted request.
      db.run(
        "UPDATE ticket SET overlap=MAX(overlap, ?) WHERE key=? AND status=1 AND epoch=?",
        running.length + 1,
        ticket.key,
        current.epoch,
      )
      return true
    })
  }
  const shouldPreempt = (ticket: { id: string; key: string }) => {
    const tickets = db.all<Ticket>("SELECT * FROM ticket WHERE key=? ORDER BY created, rowid", ticket.key)
    const held = tickets.find((item) => item.id === ticket.id)
    if (!held || held.status !== 1 || held.priority === 0) return false
    const waiting = tickets.filter((item) => item.status === 0 && item.priority < held.priority)
    if (!waiting.length) return false
    const running = tickets.filter((item) => item.status !== 0)
    const slots = capacity(pool(ticket.key), tickets)
    if (held.priority === MAINTENANCE) return running.length + waiting.length > slots.shared
    // Yield maintenance first, then only as many background workers as needed.
    return running
      .filter((item) => item.status === 1 && item.priority > 0)
      .sort((a, b) => a.priority - b.priority)
      .reverse()
      .slice(0, Math.max(0, waiting.length - Math.max(0, slots.total - running.length)))
      .some((item) => item.id === ticket.id)
  }
  const finish = (ticket: { id: string; key: string }, outcome: RequestAdmission.Outcome) =>
    transaction(() => {
      const held = db.get<Ticket>("SELECT * FROM ticket WHERE id=? AND owner=?", ticket.id, owner)
      if (!held || held.status !== 1) return
      const time = now()
      const current = pool(ticket.key)
      const signal = pressure(outcome)
      if (outcome.type === "error") current.successes = 0
      if (outcome.type === "cancelled") current.cooldown = Math.max(current.cooldown, time + 1000)
      if (signal.type !== "none") current.cooldown = Math.max(current.cooldown, time + signal.delay)
      if (signal.type === "concurrency" && held.epoch === current.epoch) {
        current.effective = Math.max(1, Math.min(current.effective - 1, held.overlap - 1))
        current.verified = Math.min(current.verified, current.effective)
        current.epoch++
        current.successes = 0
        current.failures++
        current.probe_at = time + Math.min(30 * 60_000, 60_000 * 2 ** Math.min(5, current.failures - 1))
      }
      const queued = db.get<{ n: number }>(
        "SELECT COUNT(*) n FROM ticket WHERE key=? AND status=0 AND priority<>?",
        ticket.key,
        MAINTENANCE,
      )!.n
      if (
        outcome.type === "success" &&
        held.priority !== MAINTENANCE &&
        held.epoch === current.epoch &&
        queued > 0 &&
        held.overlap >= current.effective
      ) {
        current.successes++
        if (current.successes >= Math.max(3, current.effective) && time >= current.probe_at) {
          current.verified = Math.max(current.verified, current.effective)
          const configured = db.get<{ cap: number | null }>(
            "SELECT MIN(max_limit) cap FROM ticket WHERE key=?",
            ticket.key,
          )!.cap
          const next = Math.min(
            configured ?? MAX_AUTO,
            current.effective + Math.max(1, Math.ceil(current.effective / 4)),
          )
          current.successes = 0
          // Keep the loss epoch across successful probes. A late error from an
          // overlapping older attempt must still be able to reject the new level.
          current.effective = next
        }
      }
      current.updated = time
      save(current)
      remove(ticket.id)
    })
  const operation = <T>(fn: () => T) =>
    Effect.try({
      try: fn,
      catch: () =>
        new LLMError({
          module: "RequestAdmission",
          method: "acquire",
          reason: new UnknownProviderReason({ message: "Local request admission store is unavailable" }),
        }),
    })
  const service: RequestAdmission.Interface = {
    acquire: (input) =>
      Effect.gen(function* () {
        const ticket = yield* Effect.acquireRelease(
          operation(() => enqueue(input)),
          (ticket) => Effect.sync(() => remove(ticket.id)),
        )
        while (!(yield* operation(() => poll(ticket)))) yield* Effect.sleep(50)
        const held = yield* operation(() => db.get<Ticket>("SELECT * FROM ticket WHERE id=?", ticket.id)!)
        return {
          finish: (outcome) => Effect.sync(() => finish(ticket, outcome)),
          ...(held.priority !== 0
            ? {
                preempt: Effect.gen(function* () {
                  while (!(yield* operation(() => shouldPreempt(ticket)))) yield* Effect.sleep(50)
                }),
              }
            : {}),
        }
      }),
  }
  return {
    service,
    close: () => db.close(),
    // Diagnostic snapshots contain only one-way identities and counters.
    snapshot: (input: Input) => ({
      ...pool(key(input)),
      tickets: db.all<Ticket>("SELECT * FROM ticket WHERE key=?", key(input)),
    }),
  }
}

export const layer = Layer.effect(
  RequestAdmission.Service,
  Effect.gen(function* () {
    const global = yield* Global.Service
    const manager = yield* Effect.acquireRelease(
      Effect.sync(() => make(path.join(global.state, "request-capacity-v1.sqlite"))),
      (manager) => Effect.sync(() => manager.close()),
    )
    return manager.service
  }),
)

export const node = makeGlobalNode({ service: RequestAdmission.Service, layer, deps: [Global.node] })
export * as RequestCapacity from "./request-capacity"
