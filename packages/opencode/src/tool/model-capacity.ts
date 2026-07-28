import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { Global } from "@opencode-ai/core/global"
import { openCoordinatorDatabase } from "#coordinator-database"
import type { CoordinatorDatabase } from "./coordinator-database"
import { createHash } from "crypto"
import fs from "fs"
import path from "path"
import { ulid } from "ulid"

const LEASE_MS = 30_000
const MODEL_CAPACITY_SCHEMA_VERSION = 1
/** 连续成功多少次爬升一档（原为 10：从 1 爬回 4 要 30 次连续成功，实际永远爬不上来）。 */
const SUCCESS_THRESHOLD = 3
/**
 * 冷却结束后静默这么久没再触发限流，就自动爬升一档。
 * 时间自愈是关键：只靠"连续成功"计数时，限流频繁的模型 streak 永远归零，
 * effective_limit 会被永久钉死在 1，限流早过去了流水线仍全程串行。
 */
const RECOVERY_IDLE_MS = 60_000
const DEFAULT_LIMIT = 4
const processOwner = `capacity-${process.pid}-${ulid().toLowerCase()}`

export interface Request {
  readonly provider_id: string
  readonly model_id: string
  readonly capacity_key?: string
  readonly configured_limit?: number
  readonly project_directory: string
  readonly execution_id: string
  readonly dispatch_key: string
}

export interface Lease {
  readonly id: string
  readonly key: string
  readonly dispatch_key: string
  readonly owner_id: string
}

export type Acquisition =
  | { readonly acquired: true; readonly lease: Lease; readonly effective_limit: number }
  | { readonly acquired: false; readonly effective_limit: number; readonly retry_at: number }

export interface Snapshot {
  readonly key: string
  readonly configured_limit: number
  readonly effective_limit: number
  readonly inflight: number
  readonly cooldown_until: number
  readonly success_streak: number
  readonly failure_streak: number
}

export interface Interface {
  readonly acquire: (request: Request) => Effect.Effect<Acquisition>
  readonly heartbeat: (lease: Lease) => Effect.Effect<boolean>
  readonly pressure: (lease: Lease, retryAt?: number) => Effect.Effect<void>
  readonly release: (lease: Lease, outcome: "success" | "failure") => Effect.Effect<void>
  readonly snapshot: (request: Pick<Request, "provider_id" | "model_id" | "capacity_key">) => Effect.Effect<Snapshot>
}

export interface Reservation {
  readonly lease: Lease
  readonly heartbeat: () => Effect.Effect<boolean>
  readonly pressure: (retryAt?: number) => Effect.Effect<void>
  readonly release: (outcome: "success" | "failure") => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ModelCapacity") {}

export function makeModelCapacity(databasePath: string): Interface {
  const activeLeaseIDs = new Set<string>()
  const acquire = (request: Request) =>
    Effect.sync(() => {
      const database = open(databasePath)
      try {
        const acquired = transaction(database, () => acquireLease(database, request, activeLeaseIDs))
        if (acquired.acquired) activeLeaseIDs.add(acquired.lease.id)
        return acquired
      } finally {
        database.close()
      }
    })

  const heartbeat = (lease: Lease) =>
    Effect.sync(() => {
      const database = open(databasePath)
      try {
        const renewed =
          database
            .statement("UPDATE model_capacity_lease SET heartbeat_at = ?, expires_at = ? WHERE id = ? AND owner_id = ?")
            .run(Date.now(), Date.now() + LEASE_MS, lease.id, lease.owner_id).changes > 0
        if (!renewed) activeLeaseIDs.delete(lease.id)
        return renewed
      } finally {
        database.close()
      }
    })

  const pressure = (lease: Lease, retryAt?: number) =>
    Effect.sync(() => {
      const database = open(databasePath)
      try {
        transaction(database, () => {
          const active = database
            .statement("SELECT capacity_key FROM model_capacity_lease WHERE id = ? AND owner_id = ?")
            .get<{ capacity_key: string }>(lease.id, lease.owner_id)
          if (!active) return
          database
            .statement(
              // 乘性降级（AIMD）：减半而非一步砸到 1。单次限流就完全串行化过于粗暴，
              // 叠加"爬升极慢"会让流水线在限流过去后依然永久串行。
              "UPDATE model_capacity_state SET effective_limit = MAX(1, effective_limit / 2), " +
                "cooldown_until = MAX(cooldown_until, ?), " +
                "success_streak = 0, failure_streak = failure_streak + 1, updated_at = ? WHERE key = ?",
            )
            .run(Math.max(Date.now() + 2_000, retryAt ?? 0), Date.now(), active.capacity_key)
        })
      } finally {
        database.close()
      }
    })

  const release = (lease: Lease, outcome: "success" | "failure") =>
    Effect.sync(() => {
      activeLeaseIDs.delete(lease.id)
      const database = open(databasePath)
      try {
        transaction(database, () => releaseLease(database, lease, outcome))
      } finally {
        database.close()
      }
    })

  const snapshot = (request: Pick<Request, "provider_id" | "model_id" | "capacity_key">) =>
    Effect.sync(() => {
      const database = open(databasePath)
      try {
        const key = capacityKey(request)
        const state = database
          .statement(
            "SELECT configured_limit, effective_limit, cooldown_until, success_streak, failure_streak " +
              "FROM model_capacity_state WHERE key = ?",
          )
          .get<{
            configured_limit: number
            effective_limit: number
            cooldown_until: number
            success_streak: number
            failure_streak: number
          }>(key)
        const inflight =
          database
            .statement(
              "SELECT COUNT(*) AS count FROM model_capacity_lease WHERE capacity_key = ? AND expires_at > ?",
            )
            .get<{ count: number }>(key, Date.now())?.count ?? 0
        return {
          key,
          configured_limit: state?.configured_limit ?? DEFAULT_LIMIT,
          effective_limit: state?.effective_limit ?? DEFAULT_LIMIT,
          inflight,
          cooldown_until: state?.cooldown_until ?? 0,
          success_streak: state?.success_streak ?? 0,
          failure_streak: state?.failure_streak ?? 0,
        }
      } finally {
        database.close()
      }
    })

  return { acquire, heartbeat, pressure, release, snapshot }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const global = yield* Global.Service
    return Service.of(makeModelCapacity(path.join(global.state, "model-capacity.sqlite")))
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Global.node] })

function acquireLease(
  database: CoordinatorDatabase,
  request: Request,
  activeLeaseIDs: ReadonlySet<string>,
): Acquisition {
  const now = Date.now()
  const key = capacityKey(request)
  const configured = normalizeLimit(request.configured_limit)
  // A reservation is acquired before TaskTool creates the child session. MCP/provider startup can block the
  // Effect scheduler longer than the durable TTL, so a later dispatch from this manager must not reap a live
  // process-local reservation. A crashed process has no active set and its expired rows remain reclaimable.
  activeLeaseIDs.forEach((id) =>
    database
      .statement("UPDATE model_capacity_lease SET heartbeat_at = ?, expires_at = ? WHERE id = ? AND owner_id = ?")
      .run(now, now + LEASE_MS, id, processOwner),
  )
  database.statement("DELETE FROM model_capacity_lease WHERE expires_at <= ?").run(now)
  database
    .statement(
      "INSERT INTO model_capacity_state " +
        "(key, provider_id, model_id, scope_id, configured_limit, effective_limit, cooldown_until, success_streak, failure_streak, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?) ON CONFLICT(key) DO UPDATE SET " +
        "configured_limit = excluded.configured_limit, " +
        "effective_limit = CASE WHEN model_capacity_state.effective_limit = model_capacity_state.configured_limit " +
        "THEN excluded.configured_limit ELSE MIN(model_capacity_state.effective_limit, excluded.configured_limit) END, " +
        "updated_at = excluded.updated_at",
    )
    .run(key, request.provider_id, request.model_id, request.capacity_key ?? "default", configured, configured, now)
  // 时间自愈：距上次容量调整已静默足够久 → 爬升一档（不依赖连续成功计数）。
  // 锚点用 cooldown_until 而非 updated_at：上面的 upsert 每次 acquire 都会刷新 updated_at，
  // 拿它当"静默多久"会被自己抹掉，繁忙流水线永远等不到自愈。
  // 自愈时把 cooldown_until 推到 now（不是未来，不阻塞获取），下一档还需再静默一个窗口。
  database
    .statement(
      "UPDATE model_capacity_state SET effective_limit = MIN(configured_limit, effective_limit + 1), " +
        "failure_streak = 0, cooldown_until = ?, updated_at = ? " +
        "WHERE key = ? AND effective_limit < configured_limit AND cooldown_until <= ?",
    )
    .run(now, now, key, now - RECOVERY_IDLE_MS)
  const existing = database
    .statement("SELECT id, owner_id FROM model_capacity_lease WHERE dispatch_key = ? AND expires_at > ?")
    .get<{ id: string; owner_id: string }>(request.dispatch_key, now)
  const state = database
    .statement("SELECT effective_limit, cooldown_until FROM model_capacity_state WHERE key = ?")
    .get<{ effective_limit: number; cooldown_until: number }>(key)!
  if (existing) return { acquired: false, effective_limit: state.effective_limit, retry_at: now + 1_000 }
  if (state.cooldown_until > now) {
    return { acquired: false, effective_limit: state.effective_limit, retry_at: state.cooldown_until }
  }
  const inflight =
    database
      .statement("SELECT COUNT(*) AS count FROM model_capacity_lease WHERE capacity_key = ? AND expires_at > ?")
      .get<{ count: number }>(key, now)?.count ?? 0
  if (inflight >= state.effective_limit) {
    return { acquired: false, effective_limit: state.effective_limit, retry_at: now + 1_000 }
  }
  const id = `cap_${ulid().toLowerCase()}`
  database
    .statement(
      "INSERT INTO model_capacity_lease " +
        "(id, capacity_key, dispatch_key, project_directory, execution_id, owner_id, acquired_at, heartbeat_at, expires_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      id,
      key,
      request.dispatch_key,
      path.resolve(request.project_directory),
      request.execution_id,
      processOwner,
      now,
      now,
      now + LEASE_MS,
    )
  return {
    acquired: true,
    effective_limit: state.effective_limit,
    lease: { id, key, dispatch_key: request.dispatch_key, owner_id: processOwner },
  }
}

function releaseLease(database: CoordinatorDatabase, lease: Lease, outcome: "success" | "failure") {
  const active = database
    .statement("SELECT capacity_key FROM model_capacity_lease WHERE id = ? AND owner_id = ?")
    .get<{ capacity_key: string }>(lease.id, lease.owner_id)
  if (!active) return
  database.statement("DELETE FROM model_capacity_lease WHERE id = ? AND owner_id = ?").run(lease.id, lease.owner_id)
  if (outcome === "failure") {
    database
      .statement("UPDATE model_capacity_state SET success_streak = 0, updated_at = ? WHERE key = ?")
      .run(Date.now(), active.capacity_key)
  } else {
    const state = database
      .statement("SELECT configured_limit, effective_limit, success_streak FROM model_capacity_state WHERE key = ?")
      .get<{ configured_limit: number; effective_limit: number; success_streak: number }>(active.capacity_key)!
    const successes = state.success_streak + 1
    const increase = successes >= SUCCESS_THRESHOLD && state.effective_limit < state.configured_limit
    database
      .statement(
        "UPDATE model_capacity_state SET effective_limit = ?, success_streak = ?, failure_streak = 0, updated_at = ? WHERE key = ?",
      )
      .run(
        increase ? state.effective_limit + 1 : state.effective_limit,
        increase ? 0 : successes,
        Date.now(),
        active.capacity_key,
      )
  }
}

function capacityKey(request: Pick<Request, "provider_id" | "model_id" | "capacity_key">) {
  return createHash("sha256")
    .update(`${request.provider_id}\0${request.model_id}\0${request.capacity_key ?? "default"}`)
    .digest("hex")
}

function normalizeLimit(value?: number) {
  if (!Number.isFinite(value)) return DEFAULT_LIMIT
  return Math.max(1, Math.min(64, Math.floor(value!)))
}

function open(databasePath: string) {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true })
  const database = openCoordinatorDatabase(databasePath)
  database.exec(
    "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;",
  )
  database.exec(`
    CREATE TABLE IF NOT EXISTS model_capacity_state (
      key TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      configured_limit INTEGER NOT NULL,
      effective_limit INTEGER NOT NULL,
      cooldown_until INTEGER NOT NULL,
      success_streak INTEGER NOT NULL,
      failure_streak INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS model_capacity_lease (
      id TEXT PRIMARY KEY,
      capacity_key TEXT NOT NULL,
      dispatch_key TEXT NOT NULL UNIQUE,
      project_directory TEXT NOT NULL,
      execution_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      acquired_at INTEGER NOT NULL,
      heartbeat_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      FOREIGN KEY(capacity_key) REFERENCES model_capacity_state(key) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS model_capacity_lease_active
      ON model_capacity_lease(capacity_key, expires_at);
  `)
  const version =
    database.statement("PRAGMA user_version").get<{ user_version: number }>()?.user_version ?? 0
  if (version < MODEL_CAPACITY_SCHEMA_VERSION) {
    transaction(database, () => {
      database.statement("DROP TABLE IF EXISTS model_capacity_waiter").run()
      database.exec(`PRAGMA user_version = ${MODEL_CAPACITY_SCHEMA_VERSION}`)
    })
  }
  return database
}

function transaction<T>(database: CoordinatorDatabase, fn: () => T) {
  database.exec("BEGIN IMMEDIATE")
  try {
    const result = fn()
    database.exec("COMMIT")
    return result
  } catch (error) {
    database.exec("ROLLBACK")
    throw error
  }
}

export * as ModelCapacity from "./model-capacity"
