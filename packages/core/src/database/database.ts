export * as Database from "./database"

import { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { layer as sqliteLayer } from "#sqlite"
import { Context, Effect, Layer } from "effect"
import { Global } from "../global"
import { Flag } from "../flag/flag"
import { existsSync } from "fs"
import { isAbsolute, join } from "path"
import { DatabaseMigration } from "./migration"
import { InstallationChannel } from "../installation/version"
import { makeGlobalNode } from "../effect/app-node"

const makeDatabase = EffectDrizzleSqlite.makeWithDefaults()
type DatabaseShape = Effect.Success<typeof makeDatabase>

export interface Interface {
  db: DatabaseShape
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/storage/Database") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = yield* makeDatabase

    yield* db.run("PRAGMA journal_mode = WAL")
    yield* db.run("PRAGMA synchronous = NORMAL")
    yield* db.run("PRAGMA busy_timeout = 5000")
    yield* db.run("PRAGMA cache_size = -64000")
    yield* db.run("PRAGMA foreign_keys = ON")
    yield* db.run("PRAGMA wal_checkpoint(PASSIVE)")
    yield* DatabaseMigration.apply(db)

    return { db }
  }).pipe(Effect.orDie),
)

export function layerFromPath(filename: string) {
  return layer.pipe(Layer.provide(sqliteLayer({ filename })))
}

export function path(input: {
  data?: string
  channel?: string
  configured?: string
  disableChannel?: boolean
} = {}) {
  const data = input.data ?? Global.Path.data
  const configured = input.configured ?? process.env.STODEX_DB ?? Flag.OPENCODE_DB
  if (configured) {
    if (configured === ":memory:" || isAbsolute(configured)) return configured
    return join(data, configured)
  }
  const channel = input.channel ?? InstallationChannel
  const disableChannel = input.disableChannel ?? ["1", "true"].includes(
    process.env.STODEX_DISABLE_CHANNEL_DB ?? process.env.OPENCODE_DISABLE_CHANNEL_DB ?? "",
  )
  const suffix = ["latest", "beta", "prod"].includes(channel) || disableChannel
    ? ""
    : `-${channel.replace(/[^a-zA-Z0-9._-]/g, "-")}`
  const current = join(data, `stodex${suffix}.db`)
  const legacy = join(data, `opencode${suffix}.db`)
  return existsSync(current) || !existsSync(legacy) ? current : legacy
}

export const node = makeGlobalNode({
  service: Service,
  layer: Layer.unwrap(Effect.sync(() => layerFromPath(path()))),
  deps: [],
})
