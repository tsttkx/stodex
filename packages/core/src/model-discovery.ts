export * as ModelDiscovery from "./model-discovery"

import path from "path"
import { Context, Effect, Layer, PubSub, Schema, Scope, Semaphore, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http"
import { makeGlobalNode } from "./effect/app-node"
import { httpClient } from "./effect/app-node-platform"
import { FSUtil } from "./fs-util"
import { Global } from "./global"
import { Hash } from "./util/hash"

const ID = Schema.String.check(Schema.isMinLength(1))
const Limit = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0))
const Strings = Schema.Array(ID)

export const ModelInfo = Schema.Struct({
  id: ID,
  name: Schema.optional(Schema.String),
  canonicalID: Schema.optional(ID),
  context: Schema.optional(Limit),
  output: Schema.optional(Limit),
  inputModalities: Schema.optional(Strings),
  outputModalities: Schema.optional(Strings),
  tools: Schema.optional(Schema.Boolean),
  reasoning: Schema.optional(Schema.Boolean),
  effort: Schema.optional(
    Schema.Struct({
      levels: Strings,
      default: Schema.optional(ID),
      toggle: Schema.optional(Schema.Boolean),
    }),
  ),
})
export type ModelInfo = typeof ModelInfo.Type

export interface Input {
  readonly baseUrl: string
  readonly apiKey: string
  readonly apiFormat: "openai_chat" | "openai_responses" | "anthropic_messages"
  readonly model: string
  readonly headers?: Readonly<Record<string, string>>
}

export interface Interface {
  readonly list: (input: Input) => Effect.Effect<readonly ModelInfo[], Error>
  readonly lookup: (input: Input) => Effect.Effect<ModelInfo | undefined>
  readonly refresh: (input: Input) => Effect.Effect<void>
  readonly changes: Stream.Stream<string>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/ModelDiscovery") {}

const RawModel = Schema.Struct({
  id: ID,
  name: nullableMetadata(Schema.String),
  display_name: nullableMetadata(Schema.String),
  canonical_id: nullableMetadata(ID),
  original_model: nullableMetadata(ID),
  aliases: nullableMetadata(Strings),
  context_length: nullableMetadata(Limit),
  context_window: nullableMetadata(Limit),
  max_input_tokens: nullableMetadata(Limit),
  max_output_tokens: nullableMetadata(Limit),
  input_modalities: nullableMetadata(Strings),
  output_modalities: nullableMetadata(Strings),
  supports_tool_calls: nullableMetadata(Schema.Boolean),
  supports_reasoning: nullableMetadata(Schema.Boolean),
  capabilities: nullableMetadata(
    Schema.Struct({ tools: nullableMetadata(Schema.Boolean), reasoning: nullableMetadata(Schema.Boolean) }),
  ),
  architecture: nullableMetadata(
    Schema.Struct({ input_modalities: nullableMetadata(Strings), output_modalities: nullableMetadata(Strings) }),
  ),
  top_provider: nullableMetadata(Schema.Struct({ max_completion_tokens: nullableMetadata(Limit) })),
  effort: nullableMetadata(
    Schema.Struct({
      supported_levels: nullableMetadata(Strings),
      default_level: nullableMetadata(ID),
      toggle: nullableMetadata(Schema.Boolean),
    }),
  ),
})

const Page = Schema.Struct({
  data: Schema.Array(RawModel),
  next: Schema.optional(Schema.NullOr(Schema.String)),
  next_page: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
  has_more: Schema.optional(Schema.Boolean),
  last_id: Schema.optional(Schema.NullOr(Schema.String)),
})

const Snapshot = Schema.Struct({
  version: Schema.Literal(1),
  updatedAt: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
  models: Schema.Array(ModelInfo),
})

interface Entry {
  models: ReadonlyMap<string, ModelInfo>
  nextRefresh: number
  pending?: Effect.Effect<void>
}

/** Opaque grouping identity: neither credentials nor URLs are persisted in filenames. */
export function key(input: Input) {
  return Hash.sha256(
    JSON.stringify([input.apiFormat, endpoint(input)?.primary.href ?? input.baseUrl.trim(), Hash.sha256(input.apiKey)]),
  )
}

export const layerWith = (options: { ttl?: number; backoff?: number; timeout?: number } = {}) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const global = yield* Global.Service
      const http = yield* HttpClient.HttpClient
      const scope = yield* Scope.Scope
      const changes = yield* PubSub.unbounded<string>()
      yield* Effect.addFinalizer(() => PubSub.shutdown(changes))
      const entries = new Map<string, Effect.Effect<Entry>>()
      const register = Semaphore.makeUnsafe(1)

      const load = Effect.fnUntraced(function* (group: string): Effect.fn.Return<Entry> {
        const created = yield* register.withPermit(
          Effect.gen(function* () {
            const cached = entries.get(group)
            if (cached) return cached
            const created = yield* Effect.cached(
              Effect.gen(function* () {
                const saved = yield* fs.readJson(path.join(global.cache, "model-discovery", `${group}.json`)).pipe(
                  Effect.flatMap(Schema.decodeUnknownEffect(Snapshot)),
                  Effect.catch(() => Effect.succeed(undefined)),
                )
                return {
                  models: new Map(saved?.models.map((model) => [model.id, model])),
                  nextRefresh: saved ? Math.min(saved.updatedAt, Date.now()) + (options.ttl ?? 300_000) : 0,
                } satisfies Entry
              }),
            )
            entries.set(group, created)
            return created
          }),
        )
        return yield* created
      })

      const fetchModels = Effect.fnUntraced(function* (input: Input) {
        const target = endpoint(input)
        if (!target) return yield* Effect.fail(new Error("Invalid discovery endpoint"))
        const visited = new Set<string>()
        const rows: (typeof RawModel.Type)[] = []
        const visit = (url: URL, fallback?: URL): Effect.Effect<void, unknown> =>
          Effect.gen(function* () {
            if (url.origin !== target.primary.origin || url.username || url.password)
              return yield* Effect.fail(new Error("Cross-origin discovery pagination is not allowed"))
            if (visited.has(url.href) || visited.size >= 20)
              return yield* Effect.fail(new Error("Incomplete discovery pagination"))
            visited.add(url.href)
            const response = yield* HttpClientRequest.get(url.href).pipe(
              HttpClientRequest.setHeaders(
                { ...(input.apiFormat === "anthropic_messages" ? { "anthropic-version": "2023-06-01" } : {}),
                  ...(input.apiKey ? input.apiFormat === "anthropic_messages" ? { "x-api-key": input.apiKey } : { authorization: `Bearer ${input.apiKey}` } : {}),
                  ...input.headers },
              ),
              http.execute,
            )
            if (response.status === 404 && fallback) return yield* visit(fallback)
            if (response.status < 200 || response.status >= 300)
              return yield* Effect.fail(new Error(`Model discovery returned HTTP ${response.status}`))
            const page = yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Page)))
            rows.push(...page.data)
            if (rows.length > 10_000) return yield* Effect.fail(new Error("Model discovery result is too large"))
            const next = nextPage(page, url, input.apiFormat)
            if (next === false) return yield* Effect.fail(new Error("Incomplete discovery pagination"))
            if (next) yield* visit(next)
          })
        yield* visit(target.primary, target.fallback).pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.timeout(options.timeout ?? 10_000),
        )
        return normalize(rows)
      })

      const refresh = Effect.fnUntraced(function* (input: Input) {
        const group = key(input)
        const entry = yield* load(group)
        const pending = yield* register.withPermit(
          Effect.gen(function* () {
            if (entry.pending) return entry.pending
            const pending = yield* Effect.cached(
              Effect.gen(function* () {
                const models = yield* fetchModels(input)
                const updatedAt = Date.now()
                const changed = JSON.stringify([...entry.models.values()]) !== JSON.stringify(models)
                entry.models = new Map(models.map((model) => [model.id, model]))
                entry.nextRefresh = updatedAt + (options.ttl ?? 300_000)
                const filename = path.join(global.cache, "model-discovery", `${group}.json`)
                const temporary = `${filename}.${process.pid}.${crypto.randomUUID()}.tmp`
                yield* fs.writeWithDirs(temporary, JSON.stringify({ version: 1, updatedAt, models }), 0o600).pipe(
                  Effect.andThen(fs.rename(temporary, filename)),
                  Effect.catch(() => fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
                )
                if (changed) yield* PubSub.publish(changes, group)
              }).pipe(
                Effect.catch(() =>
                  Effect.sync(() => {
                    entry.nextRefresh = Date.now() + (options.backoff ?? 30_000)
                  }),
                ),
                Effect.ensuring(
                  Effect.sync(() => {
                    entry.pending = undefined
                  }),
                ),
                Effect.asVoid,
              ),
            )
            entry.pending = pending
            return pending
          }),
        )
        return yield* pending
      })

      return Service.of({
        list: input => fetchModels(input).pipe(Effect.mapError(error => new Error(
          error instanceof Error && /^Model discovery returned HTTP \d{3}$/.test(error.message)
            ? error.message : "Could not read a complete model list from this endpoint."))),
        lookup: (input) =>
          Effect.gen(function* () {
            const entry = yield* load(key(input))
            // Network discovery is advisory: model selection never waits for it.
            if (!entry.pending && entry.nextRefresh <= Date.now()) yield* refresh(input).pipe(Effect.forkIn(scope))
            return entry.models.get(input.model)
          }),
        refresh,
        changes: Stream.fromPubSub(changes),
      })
    }),
  )

export const node = makeGlobalNode({
  service: Service,
  layer: layerWith(),
  deps: [FSUtil.node, Global.node, httpClient],
})

function endpoint(input: Input) {
  const url = URL.parse(input.baseUrl.trim())
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return
  url.hash = ""
  const root = url.pathname.replace(/\/+$/, "")
  const fallback = !root ? new URL(url.href) : undefined
  if (fallback) fallback.pathname = "/models"
  url.pathname = !root
    ? "/v1/models"
    : input.apiFormat === "anthropic_messages" && !root.endsWith("/v1")
      ? `${root}/v1/models`
      : `${root}/models`
  return { primary: url, fallback }
}

function nextPage(page: typeof Page.Type, current: URL, format: Input["apiFormat"]): URL | false | undefined {
  if (
    page.has_more === false &&
    (page.next || (page.next_page !== undefined && page.next_page !== null && page.next_page !== ""))
  )
    return false
  if (page.next) return URL.parse(page.next, current.href) ?? false
  if (page.next_page !== undefined && page.next_page !== null && page.next_page !== "") {
    if (typeof page.next_page === "string" && /^(?:[a-z][a-z\d+.-]*:|[/?])/.test(page.next_page))
      return URL.parse(page.next_page, current.href) ?? false
    if (typeof page.next_page === "number" && (!Number.isSafeInteger(page.next_page) || page.next_page < 1))
      return false
    const next = new URL(current.href)
    next.searchParams.set("page", String(page.next_page))
    return next
  }
  if (!page.has_more) return
  // Only Anthropic documents last_id as an after_id cursor. Other APIs must
  // provide an explicit continuation; an incomplete page never replaces cache.
  if (format !== "anthropic_messages" || !page.last_id) return false
  const next = new URL(current.href)
  next.searchParams.set("after_id", page.last_id)
  return next
}

function normalize(rows: readonly (typeof RawModel.Type)[]): ModelInfo[] {
  const models = new Map(
    rows.map((row): [string, ModelInfo] => {
      const effort = row.effort
      return [
        row.id,
        {
          id: row.id,
          name: row.display_name ?? row.name ?? undefined,
          canonicalID: row.canonical_id ?? row.original_model ?? undefined,
          context: row.context_window ?? row.context_length ?? row.max_input_tokens ?? undefined,
          output: row.max_output_tokens ?? row.top_provider?.max_completion_tokens ?? undefined,
          inputModalities: row.input_modalities ?? row.architecture?.input_modalities ?? undefined,
          outputModalities: row.output_modalities ?? row.architecture?.output_modalities ?? undefined,
          tools: row.supports_tool_calls ?? row.capabilities?.tools ?? undefined,
          reasoning: row.supports_reasoning ?? row.capabilities?.reasoning ?? undefined,
          effort: effort?.supported_levels
            ? {
                levels: [...new Set(effort.supported_levels)],
                default:
                  effort.default_level && effort.supported_levels.includes(effort.default_level)
                    ? effort.default_level
                    : undefined,
                toggle: effort.toggle ?? undefined,
              }
            : undefined,
        },
      ]
    }),
  )
  rows.forEach((row) => {
    row.aliases?.forEach((alias) => {
      if (!models.has(alias))
        models.set(alias, {
          ...models.get(row.id)!,
          id: alias,
          canonicalID: row.canonical_id ?? row.original_model ?? row.id,
        })
    })
  })
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id))
}

function nullableMetadata<S extends Schema.Top>(schema: S) {
  return Schema.optional(Schema.NullOr(schema))
}
