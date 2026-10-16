import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { KeyedMutex } from "@stodex-ai/core/effect/keyed-mutex"
import { httpClient } from "@stodex-ai/core/effect/app-node-platform"
import type * as SDK from "@stodex-ai/sdk/v2"
import { serviceUse } from "@stodex-ai/core/effect/service-use"
import { Cause, Effect, Exit, Layer, Option, Schema, Scope, Context } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { Account } from "@/account/account"
import { normalizeServerUrl } from "@/account/url"
import { EventV2Bridge } from "@/event-v2-bridge"
import { InstanceState } from "@/effect/instance-state"
import { InstanceRef } from "@/effect/instance-ref"
import type { Location } from "@stodex-ai/core/location"
import { Provider } from "@/provider/provider"

import { Session } from "@/session/session"
import { MessageV2 } from "@/session/message-v2"
import type { SessionID } from "@/session/schema"
import { Database } from "@stodex-ai/core/database/database"
import { and, eq, isNull, sql } from "drizzle-orm"
import { Config } from "@/config/config"
import { SessionShareDeleteTable, SessionShareTable } from "@stodex-ai/core/share/sql"
import { MessageTable, SessionTable } from "@stodex-ai/core/session/sql"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { ModelV2 } from "@stodex-ai/core/model"
import { EventV2 } from "@stodex-ai/core/event"
import { EventTable } from "@stodex-ai/core/event/sql"

const disabled = process.env["STODEX_DISABLE_SHARE"] === "true" || process.env["STODEX_DISABLE_SHARE"] === "1"

export type Api = {
  create: string
  sync: (shareID: string) => string
  remove: (shareID: string) => string
  data: (shareID: string) => string
}

export type Req = {
  headers: Record<string, string>
  api: Api
  baseUrl: string
}

const ShareSchema = Schema.Struct({
  id: Schema.String,
  url: Schema.String,
  secret: Schema.String,
})
export type Share = typeof ShareSchema.Type

const Destination = Schema.Struct({
  base_url: Schema.String,
  api: Schema.Literals(["legacy", "console"]),
  account_id: Schema.optional(Schema.String),
  org_id: Schema.optional(Schema.String),
})
type StoredShare = Share & { destination: typeof Destination.Type | null }
type Pending = {
  share: StoredShare
  data: Map<string, Data>
  version: number
  running: boolean
}
type Full = { share: StoredShare; updated: Set<string> }
type Models = { share: StoredShare; initialized: boolean; items: Map<string, SDK.Model> }

type State = {
  queue: Map<SessionID, Pending>
  scope: Scope.Closeable
  shared: Map<SessionID, StoredShare | null>
  full: Map<SessionID, Full>
  models: Map<SessionID, Models>
}

type Data =
  | {
      type: "session"
      data: SDK.Session
    }
  | {
      type: "message"
      data: SDK.Message
    }
  | {
      type: "part"
      data: SDK.Part
    }
  | {
      type: "session_diff"
      data: SDK.SnapshotFileDiff[]
    }
  | {
      type: "model"
      data: SDK.Model[]
    }

export interface Interface {
  readonly init: () => Effect.Effect<void, unknown>
  readonly url: () => Effect.Effect<string, unknown>
  readonly request: () => Effect.Effect<Req, unknown>
  readonly create: (sessionID: SessionID) => Effect.Effect<Share, unknown>
  readonly remove: (sessionID: SessionID) => Effect.Effect<void, unknown>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/ShareNext") {}

export const use = serviceUse(Service)

function api(resource: string): Api {
  return {
    create: `/api/${resource}`,
    sync: (shareID) => `/api/${resource}/${shareID}/sync`,
    remove: (shareID) => `/api/${resource}/${shareID}`,
    data: (shareID) => `/api/${resource}/${shareID}/data`,
  }
}

const legacyApi = api("share")
const consoleApi = api("shares")

function key(item: Data) {
  switch (item.type) {
    case "session":
      return "session"
    case "message":
      return `message/${item.data.id}`
    case "part":
      return `part/${item.data.messageID}/${item.data.id}`
    case "session_diff":
      return "session_diff"
    case "model":
      return "model"
  }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const account = yield* Account.Service
    const events = yield* EventV2Bridge.Service
    const cfg = yield* Config.Service
    const { db } = yield* Database.Service
    const http = yield* HttpClient.HttpClient
    const httpOk = HttpClient.filterStatusOk(http)
    const provider = yield* Provider.Service
    const session = yield* Session.Service
    const locks = yield* KeyedMutex.make<SessionID>()

    function sync(sessionID: SessionID, data: Data[], expected?: Full, owner = expected?.share) {
      return Effect.gen(function* () {
        if (disabled) return
        const share = yield* getCached(sessionID)
        if (!share) return
        if (owner && share !== owner) return

        const s = yield* InstanceState.get(state)
        if (s.shared.get(sessionID) !== share) return
        if (expected && s.full.get(sessionID) !== expected) return
        const collecting = s.full.get(sessionID)
        const existing = s.queue.get(sessionID)
        const next =
          existing?.share === share ? existing : { share, data: new Map<string, Data>(), version: 0, running: false }
        for (const item of data) {
          const id = key(item)
          if (item.type === "model") {
            const models: Models = s.models.get(sessionID) ?? {
              share,
              initialized: false,
              items: new Map<string, SDK.Model>(),
            }
            if (models.share !== share) return
            s.models.set(sessionID, models)
            for (const model of item.data) {
              const key = JSON.stringify([model.providerID, model.id])
              if (!expected || !models.items.has(key)) models.items.set(key, model)
            }
            if (expected) models.initialized = true
            next.data.set(id, { type: "model", data: Array.from(models.items.values()) })
            continue
          }
          // A live update remains newer even after its batch has already been acknowledged.
          if (expected?.updated.has(id)) continue
          if (!expected && collecting?.share === share) collecting.updated.add(id)
          next.data.set(id, item)
        }
        next.version++
        s.queue.set(sessionID, next)
        yield* schedule(s, sessionID, next)
      })
    }

    function schedule(s: State, sessionID: SessionID, pending: Pending): Effect.Effect<void> {
      return Effect.gen(function* () {
        if (pending.running || !pending.data.size || s.queue.get(sessionID) !== pending) return
        pending.running = true
        let version = pending.version
        yield* Effect.gen(function* () {
          yield* Effect.sleep(1000)
          version = pending.version
          yield* flush(sessionID, pending).pipe(locks.withLock(sessionID))
        }).pipe(
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              pending.running = false
              if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)) return
              if (Exit.isFailure(exit))
                yield* Effect.logWarning("share flush failed; pending data retained", { sessionID })
              if (Exit.isSuccess(exit) || pending.version !== version) yield* schedule(s, sessionID, pending)
            }),
          ),
          Effect.ignoreCause,
          Effect.forkIn(s.scope),
        )
      })
    }

    const state: InstanceState.InstanceState<State> = yield* InstanceState.make<State>(
      Effect.fn("ShareNext.state")(function* (_ctx) {
        const cache: State = {
          queue: new Map(),
          scope: yield* Scope.make(),
          shared: new Map(),
          full: new Map(),
          models: new Map(),
        }

        yield* Effect.addFinalizer(() =>
          Scope.close(cache.scope, Exit.void).pipe(
            Effect.andThen(
              Effect.sync(() => {
                cache.queue.clear()
                cache.shared.clear()
                cache.full.clear()
                cache.models.clear()
              }),
            ),
          ),
        )

        if (disabled) return cache

        const watch = <D extends EventV2.Definition>(
          def: D,
          fn: (data: EventV2.Data<D>, eventID: EventV2.ID, location: Location.Ref) => Effect.Effect<void, unknown>,
        ) =>
          Effect.acquireRelease(
            events.listen((event) => {
              if (event.type !== def.type || event.location?.directory !== _ctx.directory) return Effect.void
              return fn(event.data as EventV2.Data<D>, event.id, event.location).pipe(
                // Core and replay publishers need not carry this legacy instance.
                Effect.provideService(InstanceRef, _ctx),
                Effect.catchCause((cause) =>
                  Effect.logError("share subscriber failed", { type: def.type, cause: cause }),
                ),
              )
            }),
            (off) => off,
          )

        yield* watch(Session.Event.Updated, (data) =>
          Effect.gen(function* () {
            const info = data.info
            yield* sync(info.id, [{ type: "session", data: structuredClone(info) as SDK.Session }])
          }),
        )
        yield* watch(MessageV2.Event.Updated, (data) =>
          Effect.gen(function* () {
            const info = data.info
            yield* sync(info.sessionID, [{ type: "message", data: structuredClone(info) as SDK.Message }])
            if (info.role !== "user") return
            const share = yield* getCached(info.sessionID)
            if (!share) return
            const model = yield* provider.getModel(info.model.providerID, info.model.modelID)
            yield* sync(info.sessionID, [{ type: "model", data: [model] }], undefined, share)
          }),
        )
        yield* watch(MessageV2.Event.PartUpdated, (data) =>
          sync(data.part.sessionID, [{ type: "part", data: structuredClone(data.part) as SDK.Part }]),
        )
        yield* watch(Session.Event.Diff, (data) =>
          sync(data.sessionID, [{ type: "session_diff", data: structuredClone(data.diff) as SDK.SnapshotFileDiff[] }]),
        )
        yield* watch(Session.Event.Deleted, (data, eventID, location) =>
          cleanup(eventID, location).pipe(
            locks.withLock(data.sessionID),
            Effect.catchCause(() => Effect.logWarning("share deletion pending", { sessionID: data.sessionID })),
          ),
        )

        return cache
      }),
    )

    const resolve = Effect.fn("ShareNext.resolveRequest")(function* () {
      const headers: Record<string, string> = {}
      const active = yield* account.active()
      if (Option.isNone(active) || !active.value.active_org_id) {
        const baseUrl = normalizeServerUrl((yield* cfg.get()).enterprise?.url ?? "https://opncd.ai")
        return { headers, api: legacyApi, baseUrl, destination: { base_url: baseUrl, api: "legacy" as const } }
      }

      const token = yield* account.token(active.value.id)
      if (Option.isNone(token)) {
        throw new Error("No active account token available for sharing")
      }
      const current = yield* account.active()
      if (
        Option.isNone(current) ||
        current.value.id !== active.value.id ||
        current.value.url !== active.value.url ||
        current.value.active_org_id !== active.value.active_org_id
      )
        throw new Error("Sharing account changed while preparing the request")

      headers.authorization = `Bearer ${token.value}`
      headers["x-org-id"] = active.value.active_org_id
      const baseUrl = normalizeServerUrl(active.value.url)
      return {
        headers,
        api: consoleApi,
        baseUrl,
        destination: {
          base_url: baseUrl,
          api: "console" as const,
          account_id: active.value.id,
          org_id: active.value.active_org_id,
        },
      }
    })

    const request = Effect.fn("ShareNext.request")(function* () {
      const resolved = yield* resolve()
      return { headers: resolved.headers, api: resolved.api, baseUrl: resolved.baseUrl } satisfies Req
    })

    const requestFor = Effect.fn("ShareNext.requestFor")(function* (share: StoredShare) {
      const saved = Schema.decodeUnknownOption(Destination)(share.destination)
      if (Option.isNone(saved))
        throw new Error(
          "This share has no saved server ownership. Its URL is preserved, but syncing or removing it requires verified migration.",
        )
      const resolved = yield* resolve()
      if (
        saved.value.base_url !== resolved.destination.base_url ||
        saved.value.api !== resolved.destination.api ||
        saved.value.account_id !== resolved.destination.account_id ||
        saved.value.org_id !== resolved.destination.org_id
      )
        throw new Error(
          "This share belongs to a different server or account. Switch back to its original sharing account to update or remove it.",
        )
      return resolved
    })

    const get = Effect.fnUntraced(function* (sessionID: SessionID) {
      const row = yield* db
        .select()
        .from(SessionShareTable)
        .where(eq(SessionShareTable.session_id, sessionID))
        .get()
        .pipe(Effect.orDie)
      if (!row) return
      return { id: row.id, secret: row.secret, url: row.url, destination: row.destination } satisfies StoredShare
    })

    const getCached = Effect.fnUntraced(function* (sessionID: SessionID) {
      const s = yield* InstanceState.get(state)
      if (s.shared.has(sessionID)) {
        const cached = s.shared.get(sessionID)
        return cached === null ? undefined : cached
      }

      const share = yield* get(sessionID)
      if (s.shared.has(sessionID)) return s.shared.get(sessionID) ?? undefined
      s.shared.set(sessionID, share ?? null)
      return share
    })

    const flush = Effect.fn("ShareNext.flush")(function* (sessionID: SessionID, pending: Pending) {
      if (disabled) return
      const s = yield* InstanceState.get(state)
      if (s.queue.get(sessionID) !== pending) return
      const share = pending.share
      if (s.shared.get(sessionID) !== share) {
        s.queue.delete(sessionID)
        return
      }
      const queued = new Map(pending.data)

      const models = s.models.get(sessionID)
      if (queued.has("model") && models && !models.initialized) {
        // A restored share has no full snapshot. Read only its distinct legacy model references once.
        const rows = yield* db
          .selectDistinct({
            providerID: sql<unknown>`json_extract(${MessageTable.data}, '$.model.providerID')`,
            modelID: sql<unknown>`json_extract(${MessageTable.data}, '$.model.modelID')`,
          })
          .from(MessageTable)
          .where(
            and(eq(MessageTable.session_id, sessionID), sql`json_extract(${MessageTable.data}, '$.role') = 'user'`),
          )
          .all()
          .pipe(Effect.orDie)
        const refs = Schema.decodeUnknownSync(
          Schema.Array(Schema.Struct({ providerID: ProviderV2.ID, modelID: ModelV2.ID })),
        )(rows)
        const restored = yield* Effect.forEach(
          refs.filter((ref) => !models.items.has(JSON.stringify([ref.providerID, ref.modelID]))),
          (ref) => provider.getModel(ref.providerID, ref.modelID),
          { concurrency: 8 },
        )
        if (s.shared.get(sessionID) !== share || s.models.get(sessionID) !== models) return
        for (const model of restored) {
          const key = JSON.stringify([model.providerID, model.id])
          if (!models.items.has(key)) models.items.set(key, model)
        }
        models.initialized = true
      }

      const req = yield* requestFor(share)
      yield* HttpClientRequest.post(`${req.baseUrl}${req.api.sync(share.id)}`).pipe(
        HttpClientRequest.setHeaders(req.headers),
        HttpClientRequest.bodyJson({
          secret: share.secret,
          data: Array.from(queued.values(), (item) =>
            item.type === "model" && models ? { type: "model", data: Array.from(models.items.values()) } : item,
          ),
        }),
        Effect.flatMap((r) => httpOk.execute(r)),
      )
      for (const [key, item] of queued) {
        if (pending.data.get(key) === item) pending.data.delete(key)
      }
      if (!pending.data.size && s.queue.get(sessionID) === pending) s.queue.delete(sessionID)
    })

    const full = Effect.fn("ShareNext.full")(function* (sessionID: SessionID, expected: Full) {
      yield* Effect.logInfo("full sync", { sessionID: sessionID })
      const info = yield* session.get(sessionID)
      const diffs = yield* session.diff(sessionID)
      const messages = yield* session.messages({ sessionID })
      const models = yield* Effect.forEach(
        Array.from(
          new Map(
            messages
              .filter((msg) => msg.info.role === "user")
              .map((msg) => (msg.info as SDK.UserMessage).model)
              .map((item) => [JSON.stringify([item.providerID, item.modelID]), item] as const),
          ).values(),
        ),
        (item) => provider.getModel(ProviderV2.ID.make(item.providerID), ModelV2.ID.make(item.modelID)),
        { concurrency: 8 },
      )

      yield* sync(
        sessionID,
        [
          { type: "session", data: info },
          ...messages.map((item) => ({ type: "message" as const, data: item.info })),
          ...messages.flatMap((item) => item.parts.map((part) => ({ type: "part" as const, data: part }))),
          { type: "session_diff", data: diffs },
          { type: "model", data: models },
        ],
        expected,
      )
    })

    const init = Effect.fn("ShareNext.init")(function* () {
      if (disabled) return
      const s = yield* InstanceState.get(state)
      yield* deletions().pipe(
        Effect.flatMap((rows) =>
          Effect.forEach(
            rows,
            (row) =>
              cleanup(row.id).pipe(
                locks.withLock(row.session_id),
                Effect.catchCause(() => Effect.logWarning("share deletion pending", { sessionID: row.session_id })),
              ),
            { concurrency: 8, discard: true },
          ),
        ),
        Effect.ignoreCause,
        Effect.forkIn(s.scope),
      )
    })

    function deletions(sessionID?: SessionID, id?: string, location?: Location.Ref) {
      return Effect.gen(function* () {
        const ctx = yield* InstanceState.context
        const workspaceID = location ? location.workspaceID : yield* InstanceState.workspaceID
        if (location && location.directory !== ctx.directory) return []
        return yield* db
          .select()
          .from(SessionShareDeleteTable)
          .where(
            and(
              eq(SessionShareDeleteTable.project_id, ctx.project.id),
              eq(SessionShareDeleteTable.directory, ctx.directory),
              workspaceID
                ? eq(SessionShareDeleteTable.workspace_id, workspaceID)
                : isNull(SessionShareDeleteTable.workspace_id),
              sessionID ? eq(SessionShareDeleteTable.session_id, sessionID) : undefined,
              id ? eq(SessionShareDeleteTable.id, id) : undefined,
            ),
          )
          .all()
          .pipe(Effect.orDie)
      })
    }

    // Callers own the Session lock. Retried old generations never remove the active row.
    const cleanup = Effect.fn("ShareNext.cleanup")(function* (id: string, location?: Location.Ref) {
      const row = (yield* deletions(undefined, id, location))[0]
      if (!row) return
      const s = yield* InstanceState.get(state)
      const cached = yield* getCached(row.session_id)
      if (
        cached?.id === row.share_id &&
        cached.secret === row.secret &&
        cached.destination?.base_url === row.destination?.base_url &&
        cached.destination?.api === row.destination?.api &&
        cached.destination?.account_id === row.destination?.account_id &&
        cached.destination?.org_id === row.destination?.org_id
      ) {
        s.shared.set(row.session_id, null)
        s.queue.delete(row.session_id)
        s.full.delete(row.session_id)
        s.models.delete(row.session_id)
      }
      const req = yield* requestFor({
        id: row.share_id,
        secret: row.secret,
        url: row.url,
        destination: row.destination,
      })
      yield* HttpClientRequest.delete(`${req.baseUrl}${req.api.remove(row.share_id)}`).pipe(
        HttpClientRequest.setHeaders(req.headers),
        HttpClientRequest.bodyJson({ secret: row.secret }),
        Effect.flatMap((r) => httpOk.execute(r)),
      )
      yield* db.delete(SessionShareDeleteTable).where(eq(SessionShareDeleteTable.id, row.id)).run().pipe(Effect.orDie)
    })

    const url = Effect.fn("ShareNext.url")(function* () {
      return (yield* request()).baseUrl
    })

    function shareSession(sessionID: SessionID) {
      return db
        .select({
          project_id: SessionTable.project_id,
          directory: SessionTable.directory,
          workspace_id: SessionTable.workspace_id,
          time_created: SessionTable.time_created,
          slug: SessionTable.slug,
          // Timestamps and the human-readable slug can collide on same-ID recreation.
          created_event: sql<string | null>`(select ${EventTable}."id" from ${EventTable}
          where ${EventTable}."aggregate_id" = ${SessionTable}."id"
            and ${EventTable}."type" = ${EventV2.versionedType(Session.Event.Created.type, Session.Event.Created.durable!.version)}
          order by ${EventTable}."seq" desc limit 1)`,
        })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
    }

    const create = Effect.fn("ShareNext.create")(
      function* (sessionID: SessionID) {
        if (disabled) return { id: "", url: "", secret: "" }
        yield* Effect.logInfo("creating share", { sessionID: sessionID })
        const original = yield* db.transaction(() => shareSession(sessionID)).pipe(Effect.orDie)
        if (!original) throw new Error("Cannot share a session that no longer exists")
        const req = yield* resolve()
        const result = yield* HttpClientRequest.post(`${req.baseUrl}${req.api.create}`).pipe(
          HttpClientRequest.setHeaders(req.headers),
          HttpClientRequest.bodyJson({ sessionID }),
          Effect.flatMap((r) => httpOk.execute(r)),
          Effect.flatMap(HttpClientResponse.schemaBodyJson(ShareSchema)),
        )
        const abandoned = yield* db
          .transaction(
            () =>
              Effect.gen(function* () {
                const current = yield* shareSession(sessionID)
                if (
                  !current ||
                  current.time_created !== original.time_created ||
                  current.slug !== original.slug ||
                  current.created_event !== original.created_event ||
                  current.project_id !== original.project_id ||
                  current.directory !== original.directory ||
                  current.workspace_id !== original.workspace_id
                ) {
                  const id = EventV2.ID.create()
                  yield* db
                    .insert(SessionShareDeleteTable)
                    .values({
                      id,
                      session_id: sessionID,
                      share_id: result.id,
                      secret: result.secret,
                      url: result.url,
                      destination: req.destination,
                      project_id: original.project_id,
                      directory: original.directory,
                      workspace_id: original.workspace_id,
                    })
                    .run()
                  return id
                }
                yield* db
                  .insert(SessionShareTable)
                  .values({
                    session_id: sessionID,
                    ...result,
                    destination: req.destination,
                  })
                  .onConflictDoUpdate({
                    target: SessionShareTable.session_id,
                    set: { ...result, destination: req.destination },
                  })
                  .run()
              }),
            { behavior: "immediate" },
          )
          .pipe(Effect.orDie, Effect.uninterruptible)
        if (abandoned) {
          yield* cleanup(abandoned).pipe(
            Effect.catchCause(() => Effect.logWarning("share deletion pending", { sessionID })),
          )
          throw new Error("Session was removed while creating its share")
        }
        const s = yield* InstanceState.get(state)
        s.queue.delete(sessionID)
        const share = { ...result, destination: req.destination }
        s.shared.set(sessionID, share)
        s.models.set(sessionID, { share, initialized: false, items: new Map() })
        const collecting: Full = { share, updated: new Set() }
        s.full.set(sessionID, collecting)
        yield* full(sessionID, collecting).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (s.full.get(sessionID) === collecting) s.full.delete(sessionID)
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.logError("share full sync failed", { sessionID: sessionID, cause: cause }),
          ),
          Effect.forkIn(s.scope),
        )
        return result
      },
      (effect, sessionID) => locks.withLock(sessionID)(effect),
    )

    const remove = Effect.fn("ShareNext.remove")(
      function* (sessionID: SessionID) {
        if (disabled) return
        yield* Effect.logInfo("removing share", { sessionID: sessionID })
        const s = yield* InstanceState.get(state)
        const share = yield* getCached(sessionID)
        if (!share) {
          s.shared.set(sessionID, null)
          s.queue.delete(sessionID)
          s.full.delete(sessionID)
          s.models.delete(sessionID)
          for (const row of yield* deletions(sessionID)) yield* cleanup(row.id)
          return
        }

        const req = yield* requestFor(share)
        yield* HttpClientRequest.delete(`${req.baseUrl}${req.api.remove(share.id)}`).pipe(
          HttpClientRequest.setHeaders(req.headers),
          HttpClientRequest.bodyJson({ secret: share.secret }),
          Effect.flatMap((r) => httpOk.execute(r)),
        )

        yield* db
          .delete(SessionShareTable)
          .where(
            and(
              eq(SessionShareTable.session_id, sessionID),
              eq(SessionShareTable.id, share.id),
              eq(SessionShareTable.secret, share.secret),
              eq(SessionShareTable.url, share.url),
              share.destination
                ? eq(SessionShareTable.destination, share.destination)
                : isNull(SessionShareTable.destination),
            ),
          )
          .run()
          .pipe(Effect.orDie)
        // Another service may have created a successor while this DELETE response was in flight.
        s.shared.set(sessionID, (yield* get(sessionID)) ?? null)
        s.queue.delete(sessionID)
        s.full.delete(sessionID)
        s.models.delete(sessionID)
        for (const row of yield* deletions(sessionID)) yield* cleanup(row.id)
      },
      (effect, sessionID) => locks.withLock(sessionID)(effect),
    )

    return Service.of({ init, url, request, create, remove })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [Account.node, EventV2Bridge.node, Config.node, Database.node, httpClient, Provider.node, Session.node],
})

export * as ShareNext from "./share-next"
