import path from "path"
import { fileURLToPath } from "url"
import { Context, Duration, Effect, Layer, Option, Ref, Result, Schedule, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http"
import { ModelsDev } from "@opencode-ai/schema/models-dev"
import { Global } from "./global"
import { Flag } from "./flag/flag"
import { Flock } from "./util/flock"
import { Hash } from "./util/hash"
import { FSUtil } from "./fs-util"
import { InstallationChannel, InstallationVersion } from "./installation/version"
import { EventV2 } from "./event"
import { makeGlobalNode } from "./effect/app-node"
import { httpClient } from "./effect/app-node-platform"

export const CatalogModelStatus = Schema.Literals(["alpha", "beta", "deprecated"])
export type CatalogModelStatus = typeof CatalogModelStatus.Type

const USER_AGENT = `opencode/${InstallationChannel}/${InstallationVersion}/${Flag.OPENCODE_CLIENT}`

const CostTier = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cache_read: Schema.optional(Schema.Finite),
  cache_write: Schema.optional(Schema.Finite),
  tier: Schema.Struct({
    type: Schema.Literal("context"),
    size: Schema.Finite,
  }),
})

const Cost = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cache_read: Schema.optional(Schema.Finite),
  cache_write: Schema.optional(Schema.Finite),
  tiers: Schema.optional(Schema.Array(CostTier)),
  context_over_200k: Schema.optional(
    Schema.Struct({
      input: Schema.Finite,
      output: Schema.Finite,
      cache_read: Schema.optional(Schema.Finite),
      cache_write: Schema.optional(Schema.Finite),
    }),
  ),
})

export const Model = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  family: Schema.optional(Schema.String),
  release_date: Schema.String,
  attachment: Schema.Boolean,
  reasoning: Schema.Boolean,
  reasoning_options: Schema.optional(
    Schema.Array(
      Schema.Union([
        Schema.Struct({ type: Schema.Literal("toggle") }),
        Schema.Struct({ type: Schema.Literal("effort"), values: Schema.Array(Schema.NullOr(Schema.String)) }),
        Schema.Struct({
          type: Schema.Literal("budget_tokens"),
          min: Schema.optional(Schema.Finite),
          max: Schema.optional(Schema.Finite),
        }),
      ]),
    ),
  ),
  temperature: Schema.optional(Schema.Boolean),
  tool_call: Schema.Boolean,
  interleaved: Schema.optional(
    Schema.Union([
      Schema.Literal(true),
      Schema.Struct({
        field: Schema.Literals(["reasoning", "reasoning_content", "reasoning_details"]),
      }),
    ]),
  ),
  cost: Schema.optional(Cost),
  limit: Schema.Struct({
    context: Schema.Finite,
    input: Schema.optional(Schema.Finite),
    output: Schema.Finite,
  }),
  modalities: Schema.optional(
    Schema.Struct({
      input: Schema.Array(Schema.Literals(["text", "audio", "image", "video", "pdf"])),
      output: Schema.Array(Schema.Literals(["text", "audio", "image", "video", "pdf"])),
    }),
  ),
  experimental: Schema.optional(
    Schema.Struct({
      modes: Schema.optional(
        Schema.Record(
          Schema.String,
          Schema.Struct({
            cost: Schema.optional(Cost),
            provider: Schema.optional(
              Schema.Struct({
                body: Schema.optional(Schema.Record(Schema.String, Schema.MutableJson)),
                headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
              }),
            ),
          }),
        ),
      ),
    }),
  ),
  status: Schema.optional(CatalogModelStatus),
  provider: Schema.optional(
    Schema.Struct({ npm: Schema.optional(Schema.String), api: Schema.optional(Schema.String) }),
  ),
})
export type Model = Schema.Schema.Type<typeof Model>

export const Provider = Schema.Struct({
  api: Schema.optional(Schema.String),
  name: Schema.String,
  env: Schema.Array(Schema.String),
  id: Schema.String,
  npm: Schema.optional(Schema.String),
  models: Schema.Record(Schema.String, Model),
})

export type Provider = Schema.Schema.Type<typeof Provider>

const Catalog = Schema.Record(Schema.String, Provider)
const isCatalog = Schema.is(Catalog)

export type Catalog = Record<string, Provider>

export type CatalogSource = "path" | "cache" | "snapshot" | "empty"

export interface CatalogStatus {
  readonly source: CatalogSource
  readonly path?: string
  readonly loadedAt: number
  readonly hash: string
  readonly refreshedAt?: number
  readonly error?: string
}

export type RefreshResult =
  | { readonly status: "updated"; readonly source: "network" | "cache"; readonly hash: string }
  | { readonly status: "not_modified"; readonly source: CatalogSource; readonly hash: string }
  | { readonly status: "fetch_disabled"; readonly source: CatalogSource; readonly message: string }
  | { readonly status: "fetch_failed"; readonly source: CatalogSource; readonly message: string }
  | { readonly status: "validation_failed"; readonly source: CatalogSource; readonly message: string }
  | { readonly status: "write_failed"; readonly source: CatalogSource; readonly message: string }

export class CatalogValidationError extends Schema.TaggedErrorClass<CatalogValidationError>()(
  "ModelsDev.CatalogValidationError",
  { message: Schema.String },
) {}

export const Event = ModelsDev.Event

declare const OPENCODE_MODELS_DEV: Record<string, Provider> | undefined

export interface Interface {
  readonly get: () => Effect.Effect<Catalog>
  readonly refresh: (force?: boolean) => Effect.Effect<RefreshResult>
  readonly status: () => Effect.Effect<CatalogStatus>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ModelsDev") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const events = yield* EventV2.Service
    const http = HttpClient.filterStatusOk(
      (yield* HttpClient.HttpClient).pipe(
        HttpClient.retryTransient({
          retryOn: "errors-and-responses",
          times: 2,
          schedule: Schedule.exponential(200).pipe(Schedule.jittered),
        }),
      ),
    )

    const source = Flag.OPENCODE_MODELS_URL || "https://models.dev"
    const filepath = path.join(
      Global.Path.cache,
      source === "https://models.dev" ? "models.json" : `models-${Hash.fast(source)}.json`,
    )
    const snapshotPath = fileURLToPath(new URL("../data/models-dev.json", import.meta.url))
    const ttl = Duration.minutes(5)
    const lockKey = `models-dev:${filepath}`
    const state = yield* Ref.make<CatalogStatus | undefined>(undefined)

    const fresh = Effect.fnUntraced(function* () {
      const stat = yield* fs.stat(filepath).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (!stat) return false
      const mtime = Option.getOrElse(stat.mtime, () => new Date(0)).getTime()
      return Date.now() - mtime < Duration.toMillis(ttl)
    })

    const fetchApi = Effect.fn("ModelsDev.fetchApi")(function* () {
      return yield* HttpClientRequest.get(`${source}/api.json`).pipe(
        HttpClientRequest.setHeader("User-Agent", USER_AGENT),
        http.execute,
        Effect.flatMap((res) => res.text),
        Effect.timeout("10 seconds"),
      )
    })

    const validate = Effect.fn("ModelsDev.validate")(function* (input: unknown) {
      // This catalog contains no decoding transforms. Validate the original
      // rows directly; retain the decoder's detailed issue on malformed data.
      const decoded = isCatalog(input) ? input : yield* Schema.decodeUnknownEffect(Catalog)(input)
      const providers = Object.entries(decoded)
      if (providers.length === 0) {
        return yield* new CatalogValidationError({ message: "Model catalog is empty" })
      }
      const provider = providers.find(([id, item]) => id !== item.id)
      if (provider) {
        return yield* new CatalogValidationError({
          message: `Provider key '${provider[0]}' does not match id '${provider[1].id}'`,
        })
      }
      const model = providers.flatMap(([providerID, item]) =>
        Object.entries(item.models).flatMap(([id, value]) =>
          id === value.id ? [] : [{ providerID, key: id, id: value.id }],
        ),
      )[0]
      if (model) {
        return yield* new CatalogValidationError({
          message: `Model key '${model.providerID}/${model.key}' does not match id '${model.id}'`,
        })
      }
      return input as Catalog
    })

    const parse = Effect.fn("ModelsDev.parse")(function* (text: string) {
      return yield* validate(yield* Schema.decodeUnknownEffect(Schema.UnknownFromJsonString)(text))
    })

    const load = Effect.fn("ModelsDev.load")(function* (filename: string) {
      return yield* validate(yield* fs.readJson(filename))
    })

    const activate = Effect.fnUntraced(function* (catalog: Catalog, catalogSource: CatalogSource, filename?: string) {
      const current = yield* Ref.get(state)
      yield* Ref.set(state, {
        source: catalogSource,
        ...(filename ? { path: filename } : {}),
        loadedAt: Date.now(),
        hash: Hash.sha256(JSON.stringify(catalog)),
        ...(current?.refreshedAt ? { refreshedAt: current.refreshedAt } : {}),
      })
      return catalog
    })

    const attemptLoad = Effect.fnUntraced(function* (filename: string, catalogSource: CatalogSource) {
      if (!(yield* fs.existsSafe(filename))) return undefined
      const result = yield* load(filename).pipe(Effect.result)
      if (Result.isSuccess(result)) return yield* activate(result.success, catalogSource, filename)
      yield* Effect.logWarning("Failed to load models.dev catalog", { filename, cause: result.failure })
      return undefined
    })

    const loadSnapshot = Effect.fnUntraced(function* () {
      if (typeof OPENCODE_MODELS_DEV !== "undefined") {
        return yield* activate(OPENCODE_MODELS_DEV, "snapshot")
      }
      return yield* attemptLoad(snapshotPath, "snapshot")
    })

    const write = Effect.fn("ModelsDev.write")(function* (text: string) {
      const tempfile = `${filepath}.${process.pid}.${Date.now()}.tmp`
      yield* fs.writeWithDirs(tempfile, text).pipe(
        Effect.andThen(fs.rename(tempfile, filepath)),
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* fs.remove(tempfile, { force: true }).pipe(Effect.ignore)
            return yield* Effect.fail(error)
          }),
        ),
      )
    })

    const populate = Effect.gen(function* () {
      if (Flag.OPENCODE_MODELS_PATH) {
        const configured = yield* attemptLoad(Flag.OPENCODE_MODELS_PATH, "path")
        if (configured) return configured
      }
      const fromDisk = yield* attemptLoad(filepath, "cache")
      if (fromDisk) return fromDisk
      yield* fs.remove(filepath, { force: true }).pipe(Effect.ignore)
      const snapshot = yield* loadSnapshot()
      if (snapshot) return snapshot
      yield* Ref.set(state, { source: "empty", loadedAt: Date.now(), hash: Hash.sha256("{}") })
      return {}
    }).pipe(Effect.withSpan("ModelsDev.populate"), Effect.orDie)

    const [cachedGet, invalidate] = yield* Effect.cachedInvalidateWithTTL(populate, Duration.infinity)

    const get = (): Effect.Effect<Catalog> => cachedGet

    const getStatus = Effect.fn("ModelsDev.status")(function* () {
      yield* get()
      return (yield* Ref.get(state)) as CatalogStatus
    })

    const adoptFreshCache = Effect.fnUntraced(function* (current: CatalogStatus) {
      if (!(yield* fresh())) return undefined
      const disk = yield* load(filepath).pipe(Effect.result)
      if (Result.isFailure(disk)) return undefined
      const hash = Hash.sha256(JSON.stringify(disk.success))
      if (hash === current.hash) {
        return { status: "not_modified" as const, source: current.source, hash }
      }
      yield* invalidate
      yield* get()
      yield* Ref.update(state, (status) => ({ ...(status as CatalogStatus), refreshedAt: Date.now() }))
      yield* events.publish(Event.Refreshed, {})
      return { status: "updated" as const, source: "cache" as const, hash }
    })

    const refresh = Effect.fn("ModelsDev.refresh")(function* (force = false) {
      const current = yield* getStatus()
      if (Flag.OPENCODE_MODELS_PATH) {
        return {
          status: "fetch_disabled" as const,
          source: current.source,
          message: "OPENCODE_MODELS_PATH is set; the configured catalog is read-only",
        }
      }
      if (Flag.OPENCODE_DISABLE_MODELS_FETCH) {
        return {
          status: "fetch_disabled" as const,
          source: current.source,
          message: "models.dev fetching is disabled",
        }
      }
      if (!force) {
        const adopted = yield* adoptFreshCache(current)
        if (adopted) return adopted
      }
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Flock.effect(lockKey)
          if (!force) {
            const adopted = yield* adoptFreshCache(current)
            if (adopted) return adopted
          }
          const response = yield* fetchApi().pipe(Effect.result)
          if (Result.isFailure(response)) {
            return {
              status: "fetch_failed" as const,
              source: current.source,
              message: errorMessage(response.failure),
            }
          }
          const parsed = yield* parse(response.success).pipe(Effect.result)
          if (Result.isFailure(parsed)) {
            return {
              status: "validation_failed" as const,
              source: current.source,
              message: errorMessage(parsed.failure),
            }
          }
          const hash = Hash.sha256(JSON.stringify(parsed.success))
          if (hash === current.hash) {
            yield* Ref.set(state, { ...current, refreshedAt: Date.now() })
            return { status: "not_modified" as const, source: current.source, hash }
          }
          const written = yield* write(response.success).pipe(Effect.result)
          if (Result.isFailure(written)) {
            return {
              status: "write_failed" as const,
              source: current.source,
              message: errorMessage(written.failure),
            }
          }
          yield* invalidate
          yield* get()
          yield* Ref.update(state, (status) => ({
            ...(status as CatalogStatus),
            refreshedAt: Date.now(),
          }))
          yield* events.publish(Event.Refreshed, {})
          return { status: "updated" as const, source: "network" as const, hash }
        }),
      )
      if (result.status === "updated" || result.status === "not_modified") return result
      yield* Ref.update(state, (status) => ({ ...(status as CatalogStatus), error: result.message }))
      return result
    })

    if (
      !Flag.OPENCODE_MODELS_PATH &&
      !Flag.OPENCODE_DISABLE_MODELS_FETCH &&
      !process.argv.includes("--get-yargs-completions")
    ) {
      const refreshAndLog = refresh().pipe(
        Effect.tap((result) =>
          result.status === "updated" || result.status === "not_modified" || result.status === "fetch_disabled"
            ? Effect.void
            : Effect.logWarning("Failed to refresh models.dev", { status: result.status, message: result.message }),
        ),
      )
      yield* Effect.forkScoped(refreshAndLog.pipe(Effect.repeat(Schedule.spaced("60 minutes")), Effect.ignore))
    }

    return Service.of({ get, refresh, status: getStatus })
  }),
)

function errorMessage(error: unknown) {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message
  }
  return String(error)
}

export const node = makeGlobalNode({ service: Service, layer: layer, deps: [FSUtil.node, EventV2.node, httpClient] })

export * as ModelsDev from "./models-dev"
