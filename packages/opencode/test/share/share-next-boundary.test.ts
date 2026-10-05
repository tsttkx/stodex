import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { beforeEach, expect, spyOn } from "bun:test"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Schema } from "effect"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { createServer } from "node:http"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { KeyedMutex } from "@opencode-ai/core/effect/keyed-mutex"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionShareTable } from "@opencode-ai/core/share/sql"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { eq } from "drizzle-orm"
import { SQLiteEffectPreparedQuery } from "../../../effect-drizzle-sqlite/src/sqlite-core/effect/session"
import { AccountRepo } from "../../src/account/repo"
import { AccessToken, AccountID, OrgID, RefreshToken } from "../../src/account/schema"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { disposeInstance } from "../../src/effect/instance-registry"
import { Session } from "../../src/session/session"
import { MessageID } from "../../src/session/schema"
import { ShareNext } from "../../src/share/share-next"
import { Provider } from "../../src/provider/provider"
import { provideTmpdirInstance } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"
import { pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(Layer.merge(LayerNode.compile(CrossSpawnSpawner.node), NodeServices.layer))
const services = AppNodeBuilder.build(
  LayerNode.group([
    ShareNext.node,
    EventV2Bridge.node,
    Session.node,
    SessionProjector.node,
    AccountRepo.node,
    Database.node,
    Provider.node,
  ]),
)

const Body = Schema.Struct({
  secret: Schema.optional(Schema.String),
  sessionID: Schema.optional(Schema.String),
  data: Schema.optional(Schema.Array(Schema.Struct({ type: Schema.String, data: Schema.Unknown }))),
})

beforeEach(resetDatabase)

for (const liveID of ["first", "second"]) {
  it.live(`a delayed full snapshot preserves historical and live models (${liveID})`, () =>
    Effect.gen(function* () {
      const remote = yield* endpoint()
      const settled = yield* observeLocks()
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* provideTmpdirInstance(
        () =>
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            const shares = yield* ShareNext.Service
            const provider = yield* Provider.Service
            const getModel = provider.getModel
            let first = true
            yield* Effect.acquireRelease(
              Effect.sync(() =>
                spyOn(provider, "getModel").mockImplementation((providerID, modelID) =>
                  getModel(providerID, modelID).pipe(
                    Effect.map((model) => {
                      if (modelID !== liveID || !first) return model
                      first = false
                      return { ...model, name: "Live model" }
                    }),
                  ),
                ),
              ),
              (spy) => Effect.sync(() => spy.mockRestore()),
            )
            const session = yield* sessions.create({ title: "models" })
            yield* sessions.updateMessage({
              id: MessageID.ascending(),
              sessionID: session.id,
              role: "user",
              agent: "build",
              time: { created: Date.now() },
              model: { providerID: ProviderV2.ID.make("fixture"), modelID: ModelV2.ID.make("first") },
            })
            const messages = sessions.messages
            yield* Effect.acquireRelease(
              Effect.sync(() =>
                spyOn(sessions, "messages").mockImplementation((input) =>
                  messages(input).pipe(
                    Effect.tap(() => Deferred.succeed(entered, undefined)),
                    Effect.tap(() => Deferred.await(release)),
                  ),
                ),
              ),
              (spy) => Effect.sync(() => spy.mockRestore()),
            )
            yield* shares.create(session.id)
            yield* pollWithTimeout(
              Deferred.isDone(entered).pipe(Effect.map((done) => (done ? true : undefined))),
              "full messages never read",
            )
            yield* sessions.updateMessage({
              id: MessageID.ascending(),
              sessionID: session.id,
              role: "user",
              agent: "build",
              time: { created: Date.now() },
              model: { providerID: ProviderV2.ID.make("fixture"), modelID: ModelV2.ID.make(liveID) },
            })
            yield* remote.wait(0)
            yield* settled()
            yield* Deferred.succeed(release, undefined)
            const model = (yield* remote.wait(1)).body.data?.find((item) => item.type === "model")
            const models = Schema.decodeUnknownSync(
              Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
            )(model?.data)
            expect(models.map((item) => item.id).sort()).toEqual(liveID === "first" ? ["first"] : ["first", "second"])
            expect(models.find((item) => item.id === liveID)?.name).toBe("Live model")
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)), Effect.provide(services)),
        {
          config: {
            enterprise: { url: remote.url },
            provider: {
              fixture: {
                npm: "@ai-sdk/openai-compatible",
                models: { first: { name: "First" }, second: { name: "Second" } },
              },
            },
          },
        },
      )
    }),
  )
}

for (const delivered of [false, true]) {
  it.live(`a late full snapshot cannot replace a newer session update (delivered=${delivered})`, () =>
    Effect.gen(function* () {
      const remote = yield* endpoint()
      const settled = yield* observeLocks()
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* provideTmpdirInstance(
        () =>
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            const shares = yield* ShareNext.Service
            const diff = sessions.diff
            yield* Effect.acquireRelease(
              Effect.sync(() =>
                spyOn(sessions, "diff").mockImplementation((id) =>
                  diff(id).pipe(
                    Effect.tap(() => Deferred.succeed(entered, undefined)),
                    Effect.tap(() => Deferred.await(release)),
                  ),
                ),
              ),
              (spy) => Effect.sync(() => spy.mockRestore()),
            )
            const session = yield* sessions.create({ title: "before" })
            yield* shares.create(session.id)
            yield* pollWithTimeout(
              Deferred.isDone(entered).pipe(Effect.map((done) => (done ? true : undefined))),
              "full snapshot never reached diff",
            )
            yield* sessions.setTitle({ sessionID: session.id, title: "latest" })
            if (delivered) {
              expect(title((yield* remote.wait(0)).body)).toBe("latest")
              yield* settled()
            }
            yield* Deferred.succeed(release, undefined)
            const last = yield* remote.wait(delivered ? 1 : 0)
            if (delivered) expect(title(last.body)).toBeUndefined()
            if (!delivered) expect(title(last.body)).toBe("latest")
            expect(last.body.data?.map((item) => item.type)).toContain("model")
            expect(last.body.data?.map((item) => item.type)).toContain("session_diff")
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)), Effect.provide(services)),
        { config: { enterprise: { url: remote.url } } },
      )
    }),
  )
}

it.live("instance invalidation releases share listeners before reinitialization", () =>
  provideTmpdirInstance((directory) =>
    Effect.gen(function* () {
      const shares = yield* ShareNext.Service
      const events = yield* EventV2Bridge.Service
      const listen = events.listen
      let active = 0
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          spyOn(events, "listen").mockImplementation((listener) =>
            listen(listener).pipe(
              Effect.map((off) => {
                active++
                return off.pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      active--
                    }),
                  ),
                )
              }),
            ),
          ),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      )
      yield* shares.init()
      expect(active).toBe(5)
      yield* Effect.promise(() => disposeInstance(directory))
      expect(active).toBe(0)
      yield* shares.init()
      expect(active).toBe(5)
    }).pipe(Effect.provide(services)),
  ),
)

for (const action of ["replace", "remove"] as const) {
  it.live(`a delayed database share lookup cannot undo ${action}`, () =>
    Effect.gen(function* () {
      const remote = yield* endpoint()
      yield* provideTmpdirInstance(
        () =>
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            const shares = yield* ShareNext.Service
            const events = yield* EventV2Bridge.Service
            const database = yield* Database.Service
            const session = yield* sessions.create({ title: "old" })
            yield* database.db
              .insert(SessionShareTable)
              .values({
                session_id: session.id,
                id: "old-share",
                secret: "old-secret",
                url: `${remote.url}/old`,
                destination: { base_url: remote.url, api: "legacy" },
              })
              .run()
            yield* shares.init()
            const gate = yield* gateShareRead()
            const reading = yield* events
              .publish(Session.Event.Diff, { sessionID: session.id, diff: [] })
              .pipe(Effect.forkChild)
            yield* pollWithTimeout(
              Deferred.isDone(gate.entered).pipe(Effect.map((done) => (done ? true : undefined))),
              "share database read never arrived",
            )
            if (action === "replace") {
              const replacement = yield* shares.create(session.id)
              yield* Deferred.succeed(gate.release, undefined)
              yield* Fiber.join(reading)
              expect((yield* remote.wait(0)).body.secret).toBe(replacement.secret)
              return
            }
            yield* shares.remove(session.id)
            yield* Deferred.succeed(gate.release, undefined)
            yield* Fiber.join(reading)
            yield* shares.remove(session.id)
            expect(remote.requests.filter((item) => item.method === "DELETE")).toHaveLength(1)
            expect(
              yield* database.db
                .select()
                .from(SessionShareTable)
                .where(eq(SessionShareTable.session_id, session.id))
                .get(),
            ).toBeUndefined()
          }).pipe(Effect.provide(services)),
        { config: { enterprise: { url: remote.url } } },
      )
    }),
  )
}

it.live("an in-flight failed batch retains old keys but newer values win", () =>
  Effect.gen(function* () {
    const remote = yield* endpoint({ failFirst: true, holdFirst: true })
    yield* provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const shares = yield* ShareNext.Service
          const session = yield* sessions.create({ title: "before" })
          yield* shares.create(session.id)
          yield* remote.wait(0)
          yield* sessions.setTitle({ sessionID: session.id, title: "during" })
          yield* sessions.setTitle({ sessionID: session.id, title: "latest" })
          yield* Deferred.succeed(remote.release, undefined)
          const retry = yield* remote.wait(1)
          expect(title(retry.body)).toBe("latest")
          expect(retry.body.data?.map((item) => item.type).sort()).toEqual(["model", "session", "session_diff"])
        }).pipe(Effect.ensuring(Deferred.succeed(remote.release, undefined)), Effect.provide(services)),
      { config: { enterprise: { url: remote.url } } },
    )
  }),
)

it.live("a slow shared session does not block another session's delivery", () =>
  Effect.gen(function* () {
    const remote = yield* endpoint({ holdFirst: true })
    yield* provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const shares = yield* ShareNext.Service
          const first = yield* sessions.create({ title: "slow" })
          yield* shares.create(first.id)
          yield* remote.wait(0)
          const second = yield* sessions.create({ title: "independent" })
          yield* shares.create(second.id)
          const delivered = yield* remote.wait(1)
          expect(title(delivered.body)).toBe("independent")
          expect(remote.applied.map((item) => title(item.body))).toEqual(["independent"])
        }).pipe(Effect.ensuring(Deferred.succeed(remote.release, undefined)), Effect.provide(services)),
      { config: { enterprise: { url: remote.url } } },
    )
  }),
)

it.live("recreating a share cannot inherit the former generation's pending batch", () =>
  Effect.gen(function* () {
    const remote = yield* endpoint({ holdFirst: true })
    yield* provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const shares = yield* ShareNext.Service
          const session = yield* sessions.create({ title: "before" })
          const first = yield* shares.create(session.id)
          yield* remote.wait(0)
          const recreate = yield* shares.create(session.id).pipe(Effect.forkChild)
          yield* sessions.setTitle({ sessionID: session.id, title: "after" })
          yield* Deferred.succeed(remote.release, undefined)
          const second = yield* Fiber.join(recreate)
          const latest = yield* remote.wait(1)
          expect(second.secret).not.toBe(first.secret)
          expect(latest.body.secret).toBe(second.secret)
          expect(title(latest.body)).toBe("after")
          yield* Effect.sleep("1300 millis")
          expect(remote.syncs).toHaveLength(2)
        }).pipe(Effect.ensuring(Deferred.succeed(remote.release, undefined)), Effect.provide(services)),
      { config: { enterprise: { url: remote.url } } },
    )
  }),
)

it.live("persisted destination survives service reconstruction without inferring it from the public URL", () =>
  Effect.gen(function* () {
    const remote = yield* endpoint({ publicUrl: "https://viewer.example.invalid/shared" })
    yield* provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const created = yield* Effect.gen(function* () {
            const sessions = yield* Session.Service
            const shares = yield* ShareNext.Service
            const session = yield* sessions.create({ title: "before" })
            const result = yield* shares.create(session.id)
            yield* remote.wait(0)
            return { session, result }
          }).pipe(Effect.provide(services))
          yield* Effect.gen(function* () {
            const sessions = yield* Session.Service
            const shares = yield* ShareNext.Service
            const database = yield* Database.Service
            const row = yield* database.db
              .select()
              .from(SessionShareTable)
              .where(eq(SessionShareTable.session_id, created.session.id))
              .get()
            expect(row?.destination).toEqual({ base_url: remote.url, api: "legacy" })
            expect(row?.url).toBe("https://viewer.example.invalid/shared")
            yield* shares.init()
            yield* sessions.setTitle({ sessionID: created.session.id, title: "restored" })
            expect(title((yield* remote.wait(1)).body)).toBe("restored")
            yield* shares.remove(created.session.id)
            expect(remote.requests.at(-1)?.body.secret).toBe(created.result.secret)
          }).pipe(Effect.provide(services))
        }),
      { config: { enterprise: { url: `${remote.url}/` } } },
    )
  }),
)

it.live("an older row without destination is retained and refuses credential delivery", () =>
  Effect.gen(function* () {
    const remote = yield* endpoint()
    yield* provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const shares = yield* ShareNext.Service
          const database = yield* Database.Service
          const session = yield* sessions.create({ title: "legacy" })
          yield* database.db
            .insert(SessionShareTable)
            .values({
              session_id: session.id,
              id: "legacy-share",
              secret: "legacy-fixture-secret",
              url: "https://viewer.example.invalid/legacy",
            })
            .run()
          yield* shares.init()
          yield* sessions.setTitle({ sessionID: session.id, title: "still local" })
          const result = yield* Effect.exit(shares.remove(session.id))
          expect(Exit.isFailure(result)).toBe(true)
          if (Exit.isFailure(result)) expect(Cause.pretty(result.cause)).toContain("no saved server ownership")
          yield* Effect.sleep("1300 millis")
          expect(remote.requests).toEqual([])
          expect(
            yield* database.db
              .select()
              .from(SessionShareTable)
              .where(eq(SessionShareTable.session_id, session.id))
              .get(),
          ).toMatchObject({
            id: "legacy-share",
            secret: "legacy-fixture-secret",
            url: "https://viewer.example.invalid/legacy",
            destination: null,
          })
        }).pipe(Effect.provide(services)),
      { config: { enterprise: { url: remote.url } } },
    )
  }),
)

it.live("account and organization ownership are retained while access tokens can rotate", () =>
  Effect.gen(function* () {
    const remote = yield* endpoint()
    yield* provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const shares = yield* ShareNext.Service
          const accounts = yield* AccountRepo.Service
          const database = yield* Database.Service
          const original = {
            id: AccountID.make("original"),
            email: "fixture@example.invalid",
            url: remote.url,
            accessToken: AccessToken.make("first-token"),
            refreshToken: RefreshToken.make("fixture-refresh"),
            expiry: Date.now() + 3_600_000,
            orgID: Option.some(OrgID.make("first-org")),
          }
          yield* accounts.persistAccount(original)
          const session = yield* sessions.create({ title: "owned" })
          yield* shares.create(session.id)
          yield* remote.wait(0)
          for (const replacement of [
            { ...original, id: AccountID.make("different") },
            { ...original, orgID: Option.some(OrgID.make("different-org")) },
          ]) {
            yield* accounts.persistAccount(replacement)
            expect(Exit.isFailure(yield* Effect.exit(shares.remove(session.id)))).toBe(true)
          }
          expect(remote.requests.filter((item) => item.method === "DELETE")).toHaveLength(0)
          yield* accounts.persistAccount({ ...original, accessToken: AccessToken.make("rotated-token") })
          yield* sessions.setTitle({ sessionID: session.id, title: "fresh-token" })
          expect((yield* remote.wait(1)).authorization).toBe("Bearer rotated-token")
          const row = yield* database.db
            .select()
            .from(SessionShareTable)
            .where(eq(SessionShareTable.session_id, session.id))
            .get()
          expect(row?.destination).toEqual({
            base_url: remote.url,
            api: "console",
            account_id: "original",
            org_id: "first-org",
          })
          yield* shares.remove(session.id)
          expect(remote.requests.at(-1)?.authorization).toBe("Bearer rotated-token")
        }).pipe(Effect.provide(services)),
      { config: { enterprise: { url: remote.url } } },
    )
  }),
)

it.live("a rejected share batch survives until a later event succeeds", () =>
  Effect.gen(function* () {
    const remote = yield* endpoint({ failFirst: true })
    yield* provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const shares = yield* ShareNext.Service
          const session = yield* sessions.create({ title: "before" })
          yield* shares.create(session.id)
          yield* remote.wait(0)
          yield* sessions.setTitle({ sessionID: session.id, title: "after" })
          const retry = yield* remote.wait(1)
          expect(retry.body.data?.map((item) => item.type).sort()).toEqual(["model", "session", "session_diff"])
          expect(title(retry.body)).toBe("after")
        }).pipe(Effect.ensuring(Deferred.succeed(remote.release, undefined)), Effect.provide(services)),
      { config: { enterprise: { url: remote.url } } },
    )
  }),
)

it.live("one session does not send a newer batch while its previous sync is in flight", () =>
  Effect.gen(function* () {
    const remote = yield* endpoint({ holdFirst: true })
    yield* provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const shares = yield* ShareNext.Service
          const session = yield* sessions.create({ title: "before" })
          yield* shares.create(session.id)
          yield* remote.wait(0)
          yield* sessions.setTitle({ sessionID: session.id, title: "after" })
          // Cover the existing one-second batching interval while the first HTTP response is gated.
          yield* Effect.sleep("1300 millis")
          expect(remote.syncs).toHaveLength(1)
          yield* Deferred.succeed(remote.release, undefined)
          yield* remote.wait(1)
          yield* pollWithTimeout(
            Effect.sync(() => (remote.applied.length === 2 ? true : undefined)),
            "sync did not finish",
          )
          expect(remote.applied.map((item) => title(item.body))).toEqual(["before", "after"])
        }).pipe(Effect.ensuring(Deferred.succeed(remote.release, undefined)), Effect.provide(services)),
      { config: { enterprise: { url: remote.url } } },
    )
  }),
)

it.live("removing a share waits for its in-flight sync before deleting remotely", () =>
  Effect.gen(function* () {
    const remote = yield* endpoint({ holdFirst: true })
    yield* provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const shares = yield* ShareNext.Service
          const session = yield* sessions.create({ title: "before" })
          yield* shares.create(session.id)
          yield* remote.wait(0)
          yield* shares.remove(session.id).pipe(Effect.forkChild)
          // The held sync must finish before DELETE can overtake it.
          yield* Effect.sleep("100 millis")
          expect(remote.requests.filter((item) => item.method === "DELETE")).toHaveLength(0)
          yield* Deferred.succeed(remote.release, undefined)
          yield* pollWithTimeout(
            Effect.sync(() => (remote.requests.some((item) => item.method === "DELETE") ? true : undefined)),
            "share deletion never reached its endpoint",
          )
          expect(remote.operations).toEqual(["sync", "remove"])
        }).pipe(Effect.ensuring(Deferred.succeed(remote.release, undefined)), Effect.provide(services)),
      { config: { enterprise: { url: remote.url } } },
    )
  }),
)

it.live("switching account servers does not send an existing share secret to the new endpoint", () =>
  Effect.gen(function* () {
    const original = yield* endpoint()
    const replacement = yield* endpoint()
    yield* provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const shares = yield* ShareNext.Service
          const accounts = yield* AccountRepo.Service
          const session = yield* sessions.create({ title: "before" })
          yield* shares.create(session.id)
          yield* original.wait(0)
          yield* accounts.persistAccount({
            id: AccountID.make("share-test-account"),
            email: "share-test@example.invalid",
            url: replacement.url,
            accessToken: AccessToken.make("fixture-access-token"),
            refreshToken: RefreshToken.make("fixture-refresh-token"),
            expiry: Date.now() + 3_600_000,
            orgID: Option.some(OrgID.make("share-test-org")),
          })
          yield* Effect.exit(shares.remove(session.id))
          expect(replacement.requests.filter((item) => item.body.secret !== undefined)).toEqual([])
        }).pipe(Effect.provide(services)),
      { config: { enterprise: { url: original.url } } },
    )
  }),
)

function title(body: typeof Body.Type) {
  const session = body.data?.find((item) => item.type === "session")
  return session ? Schema.decodeUnknownSync(Schema.Struct({ title: Schema.String }))(session.data).title : undefined
}

// Observe completion of the actual delivery lock, including its successful queue cleanup.
function observeLocks() {
  return Effect.gen(function* () {
    const sizes: Effect.Effect<number>[] = []
    const make = KeyedMutex.make
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        spyOn(KeyedMutex, "make").mockImplementation(() =>
          make().pipe(
            Effect.tap((mutex) =>
              Effect.sync(() => {
                sizes.push(mutex.size)
              }),
            ),
          ),
        ),
      ),
      (spy) => Effect.sync(() => spy.mockRestore()),
    )
    return () =>
      pollWithTimeout(
        Effect.forEach(sizes, (size) => size).pipe(
          Effect.map((values) => (values.length > 0 && values.every((size) => size === 0) ? true : undefined)),
        ),
        "share delivery did not finish its lock",
      )
  })
}

function gateShareRead() {
  return Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const get = SQLiteEffectPreparedQuery.prototype.get
    let waiting = true
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        spyOn(SQLiteEffectPreparedQuery.prototype, "get").mockImplementation(function (
          this: typeof SQLiteEffectPreparedQuery.prototype,
          values,
        ) {
          const result = get.call(this, values)
          if (!waiting || !this.getQuery().sql.includes('from "session_share"')) return result
          waiting = false
          return result.pipe(
            Effect.tap(() => Deferred.succeed(entered, undefined)),
            Effect.tap(() => Deferred.await(release)),
          )
        }),
      ),
      (spy) => Effect.sync(() => spy.mockRestore()),
    )
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    return { entered, release }
  })
}

function endpoint(options: { failFirst?: boolean; holdFirst?: boolean; publicUrl?: string } = {}) {
  return Effect.gen(function* () {
    const release = yield* Deferred.make<void>()
    const requests: { method: string; url: string; body: typeof Body.Type; authorization: string | undefined }[] = []
    const syncs: (typeof requests)[number][] = []
    const applied: (typeof requests)[number][] = []
    const operations: string[] = []
    let generation = 0
    const context = yield* Layer.build(NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 0 }))
    const server = Context.get(context, HttpServer.HttpServer)
    const url = HttpServer.formatAddress(server.address)
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    yield* server.serve(
      HttpServerRequest.HttpServerRequest.use((request) =>
        Effect.gen(function* () {
          if (request.method === "GET") return HttpServerResponse.empty({ status: 404 })
          const body = Schema.decodeUnknownSync(Body)(yield* request.json)
          const item = { method: request.method, url: request.url, body, authorization: request.headers.authorization }
          requests.push(item)
          if (request.url.endsWith("/sync")) {
            const index = syncs.length
            syncs.push(item)
            if (options.holdFirst && index === 0) yield* Deferred.await(release)
            if (options.failFirst && index === 0) return HttpServerResponse.empty({ status: 500 })
            applied.push(item)
            operations.push("sync")
            return yield* HttpServerResponse.json({})
          }
          if (request.method === "DELETE") {
            operations.push("remove")
            return yield* HttpServerResponse.json({})
          }
          generation++
          return yield* HttpServerResponse.json({
            id: `share-${body.sessionID}`,
            url: options.publicUrl ?? `${url}/share/${body.sessionID}`,
            secret: `fixture-secret-${body.sessionID}-${generation}`,
          })
        }),
      ),
    )
    return {
      url,
      requests,
      syncs,
      applied,
      operations,
      release,
      wait: (index: number) =>
        pollWithTimeout(
          Effect.sync(() => syncs[index]),
          `share sync ${index} never arrived`,
        ),
    }
  })
}
