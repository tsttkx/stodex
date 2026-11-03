import path from "path"
import { fileURLToPath } from "url"
import { Context, Duration, Effect, Layer, Option, Ref, Result, Schedule, Schema } from "effect"
import { badArgument } from "effect/PlatformError"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http"
import { ModelsDev } from "@stodex-ai/schema/models-dev"
import { Global } from "./global"
import { Flag } from "./flag/flag"
import { Flock } from "./util/flock"
import { Hash } from "./util/hash"
import { FSUtil } from "./fs-util"
import { InstallationChannel, InstallationVersion } from "./installation/version"
import { EventV2 } from "./event"
import { makeGlobalNode } from "./effect/app-node"
import { httpClient } from "./effect/app-node-platform"

import { Catalog, Provider } from "./models-dev/schema"
import { isCatalog } from "./models-dev/validator.js"

export { CatalogModelStatus, Model, Provider } from "./models-dev/schema"
export type { Catalog } from "./models-dev/schema"

const USER_AGENT = `stodex/${InstallationChannel}/${InstallationVersion}/${Flag.STODEX_CLIENT}`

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

declare const STODEX_MODELS_DEV: Record<string, Provider> | undefined

export interface Interface {
  readonly get: () => Effect.Effect<Catalog>
  readonly refresh: (force?: boolean) => Effect.Effect<RefreshResult>
  readonly status: () => Effect.Effect<CatalogStatus>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/ModelsDev") {}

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

    const source = Flag.STODEX_MODELS_URL || "https://models.dev"
    const filepath = path.join(
      Global.Path.cache,
      source === "https://models.dev" ? "models.json" : `models-${Hash.fast(source)}.json`,
    )
    const snapshotPath = fileURLToPath(new URL("../data/models-dev.json", import.meta.url))
    const ttl = Duration.minutes(5)
    const lockKey = `models-dev:${filepath}`
    const state = yield* Ref.make<CatalogStatus | undefined>(undefined)
    let verifiedCache: { path: string; rawHash: string; hash: string } | undefined
    type Validated = { catalog: Catalog; rawHash: string; hash: string }
    let refreshing: Validated | undefined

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
      // The guard is generated from the same schema at build time. Validate
      // all rows and retain the decoder's detailed issue on malformed data.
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
      const decoded = yield* Schema.decodeUnknownEffect(Schema.UnknownFromJsonString)(text)
      return yield* validate(decoded)
    })

    const readCache = Effect.fnUntraced(function* () {
      const bytes = yield* fs.readFile(filepath)
      return {
        rawHash: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
        text: Effect.try({
          try: () => new TextDecoder().decode(bytes),
          catch: (cause) => badArgument({ module: "FileSystem", method: "readFileString", description: "invalid encoding", cause }),
        }),
      }
    })

    const load = Effect.fn("ModelsDev.load")(function* (filename: string, catalogSource: CatalogSource) {
      if (filename !== filepath) return { catalog: yield* parse(yield* fs.readFileString(filename)) }
      const file = yield* readCache().pipe(Effect.catch((error) => Effect.gen(function* () {
        // A present but unreadable cache emits the same warning as malformed input.
        if (catalogSource === "cache" && !(yield* fs.existsSafe(filename))) return undefined
        return yield* Effect.fail(error)
      })))
      if (!file) return undefined
      // Another writer may replace the file between validation and adoption.
      // Reuse the decoded catalog only after rereading and matching its exact bytes.
      if (refreshing?.rawHash === file.rawHash) return refreshing
      return { catalog: yield* parse(yield* file.text), rawHash: file.rawHash }
    })

    const activate = Effect.fnUntraced(function* (catalog: Catalog, catalogSource: CatalogSource, filename?: string, rawHash?: string, normalizedHash?: string) {
      const current = yield* Ref.get(state)
      const hash = normalizedHash ?? Hash.sha256(JSON.stringify(catalog))
      yield* Ref.set(state, {
        source: catalogSource,
        ...(filename ? { path: filename } : {}),
        loadedAt: Date.now(),
        hash,
        ...(current?.refreshedAt ? { refreshedAt: current.refreshedAt } : {}),
      })
      verifiedCache = catalogSource === "cache" && filename && rawHash ? { path: filename, rawHash, hash } : undefined
      return catalog
    })

    const attemptLoad = Effect.fnUntraced(function* (filename: string, catalogSource: CatalogSource) {
      if (catalogSource !== "cache" && !(yield* fs.existsSafe(filename))) return undefined
      const result = yield* load(filename, catalogSource).pipe(Effect.result)
      if (Result.isFailure(result)) {
        yield* Effect.logWarning("Failed to load models.dev catalog", { filename, cause: result.failure })
        return undefined
      }
      if (result.success) return yield* activate(result.success.catalog, catalogSource, filename,
        result.success.rawHash, "hash" in result.success ? result.success.hash : undefined)
      return undefined
    })

    const loadSnapshot = Effect.fnUntraced(function* () {
      if (typeof STODEX_MODELS_DEV !== "undefined") {
        return yield* activate(STODEX_MODELS_DEV, "snapshot")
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
      if (Flag.STODEX_MODELS_PATH) {
        const configured = yield* attemptLoad(Flag.STODEX_MODELS_PATH, "path")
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

    // refresh holds the cache-file lock. Keep the validated object only for this
    // reload; later reads still observe the configured path and normal fallbacks.
    const adopt = (value: Validated) => Effect.acquireUseRelease(
      Effect.sync(() => { refreshing = value }),
      () => Effect.gen(function* () {
        yield* invalidate
        yield* get()
        const active = yield* Ref.updateAndGet(state, (status) => ({ ...(status as CatalogStatus), refreshedAt: Date.now() }))
        yield* events.publish(Event.Refreshed, {})
        return active!.hash
      }),
      () => Effect.sync(() => { refreshing = undefined }),
    )

    const adoptFreshCache = Effect.fnUntraced(function* (current: CatalogStatus) {
      if (!(yield* fresh())) return undefined
      const disk = yield* Effect.gen(function* () {
        const file = yield* readCache()
        // The public hash normalizes JSON (e.g. overflowing numbers become null).
        // Only identical bytes from the active, validated cache can skip decoding.
        if (
          current.source === "cache" && current.path === filepath && verifiedCache?.path === filepath &&
          verifiedCache.hash === current.hash && file.rawHash === verifiedCache.rawHash
        ) return undefined
        const catalog = yield* parse(yield* file.text)
        return { catalog, rawHash: file.rawHash, hash: Hash.sha256(JSON.stringify(catalog)) }
      }).pipe(Effect.withSpan("ModelsDev.load"), Effect.result)
      if (Result.isFailure(disk)) return undefined
      if (!disk.success || disk.success.hash === current.hash) {
        return { status: "not_modified" as const, source: current.source, hash: current.hash }
      }
      return { status: "updated" as const, source: "cache" as const, hash: yield* adopt(disk.success) }
    })

    const refresh = Effect.fn("ModelsDev.refresh")(function* (force = false) {
      const current = yield* getStatus()
      if (Flag.STODEX_MODELS_PATH) {
        return {
          status: "fetch_disabled" as const,
          source: current.source,
          message: "STODEX_MODELS_PATH is set; the configured catalog is read-only",
        }
      }
      if (Flag.STODEX_DISABLE_MODELS_FETCH) {
        return {
          status: "fetch_disabled" as const,
          source: current.source,
          message: "models.dev fetching is disabled",
        }
      }
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Flock.effect(lockKey)
          const active = yield* getStatus()
          if (!force) {
            const adopted = yield* adoptFreshCache(active)
            if (adopted) return adopted
          }
          const response = yield* fetchApi().pipe(Effect.result)
          if (Result.isFailure(response)) {
            return {
              status: "fetch_failed" as const,
              source: active.source,
              message: errorMessage(response.failure),
            }
          }
          const parsed = yield* parse(response.success).pipe(Effect.result)
          if (Result.isFailure(parsed)) {
            return {
              status: "validation_failed" as const,
              source: active.source,
              message: errorMessage(parsed.failure),
            }
          }
          const hash = Hash.sha256(JSON.stringify(parsed.success))
          const written = yield* write(response.success).pipe(Effect.result)
          if (Result.isFailure(written)) {
            return {
              status: "write_failed" as const,
              source: active.source,
              message: errorMessage(written.failure),
            }
          }
          if (hash === active.hash) {
            // Renew the on-disk TTL and clear refresh errors without reading
            // and validating the identical catalog a second time.
            const now = Date.now()
            yield* Ref.set(state, { source: "cache", path: filepath, loadedAt: now, hash, refreshedAt: now })
            verifiedCache = { path: filepath, rawHash: Hash.sha256(response.success), hash }
            return { status: "not_modified" as const, source: "cache" as const, hash }
          }
          const adopted = yield* adopt({ catalog: parsed.success, rawHash: Hash.sha256(response.success), hash })
          return { status: "updated" as const, source: "network" as const, hash: adopted }
        }),
      )
      if (result.status === "updated" || result.status === "not_modified") return result
      yield* Ref.update(state, (status) => ({ ...(status as CatalogStatus), error: result.message }))
      return result
    })

    if (
      !Flag.STODEX_MODELS_PATH &&
      !Flag.STODEX_DISABLE_MODELS_FETCH &&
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
