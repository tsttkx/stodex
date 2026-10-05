import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { beforeEach, expect, spyOn } from "bun:test"
import { Context, Deferred, Effect, Fiber, Layer, Option, Schema } from "effect"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { createServer } from "node:http"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { SessionShareTable } from "@opencode-ai/core/share/sql"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { AccountRepo } from "../../src/account/repo"
import { AccessToken, AccountID, OrgID, RefreshToken } from "../../src/account/schema"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Session } from "../../src/session/session"
import { MessageID, type SessionID } from "../../src/session/schema"
import { ShareNext } from "../../src/share/share-next"
import { Provider } from "../../src/provider/provider"
import { disposeInstance } from "../../src/effect/instance-registry"
import { SQLiteEffectPreparedQuery } from "../../../effect-drizzle-sqlite/src/sqlite-core/effect/session"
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
  sessionID: Schema.optional(Schema.String),
  secret: Schema.optional(Schema.String),
  data: Schema.optional(Schema.Array(Schema.Struct({ type: Schema.String, data: Schema.Unknown }))),
})

beforeEach(resetDatabase)

for (const reconstruct of [false, true]) {
  it.live(`ordinary live model preserves earlier models (reconstruct=${reconstruct})`, () =>
    Effect.gen(function* () {
      const remote = yield* endpoint()
      yield* provideTmpdirInstance(
        () => {
          const seed = Effect.gen(function* () {
            const sessions = yield* Session.Service
            const shares = yield* ShareNext.Service
            const session = yield* sessions.create({ title: "persistent model history" })
            yield* sessions.updateMessage({
              id: MessageID.ascending(),
              sessionID: session.id,
              role: "user",
              agent: "build",
              time: { created: Date.now() },
              model: { providerID: ProviderV2.ID.make("fixture"), modelID: ModelV2.ID.make("first") },
            })
            yield* shares.create(session.id)
            expect(models(yield* remote.wait(0))).toEqual(["first"])
            return session.id
          })
          const update = (sessionID: SessionID) =>
            Effect.gen(function* () {
              const sessions = yield* Session.Service
              const shares = yield* ShareNext.Service
              yield* shares.init()
              yield* sessions.updateMessage({
                id: MessageID.ascending(),
                sessionID,
                role: "user",
                agent: "build",
                time: { created: Date.now() },
                model: { providerID: ProviderV2.ID.make("fixture"), modelID: ModelV2.ID.make("second") },
              })
              expect(models(yield* remote.wait(1))).toEqual(["first", "second"])
            })
          if (reconstruct)
            return Effect.gen(function* () {
              const sessionID = yield* seed.pipe(Effect.provide(services))
              yield* update(sessionID).pipe(Effect.provide(services))
            })
          return seed.pipe(Effect.flatMap(update), Effect.provide(services))
        },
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

it.live("a cold model catalogue scans references once without reading message parts", () =>
  scenario((remote) =>
    Effect.gen(function* () {
      const sessionID = yield* seed(remote.url)
      const reads = yield* inspectReads()
      yield* user(sessionID, "second")
      expect(models(yield* remote.wait(0))).toEqual(["first", "second"])
      for (const id of ["third", "second", "first"]) yield* user(sessionID, id)
      expect(models(yield* remote.wait(1))).toEqual(["first", "second", "third"])
      expect(reads.count.catalogue).toBe(1)
      expect(reads.count.parts).toBe(0)
    }),
  ),
)

it.live("concurrent cold live events share one initialization while another session progresses", () =>
  scenario((remote) =>
    Effect.gen(function* () {
      const sessionID = yield* seed(remote.url)
      const reads = yield* inspectReads({ holdFirst: true })
      yield* Effect.gen(function* () {
        yield* user(sessionID, "second")
        yield* pollWithTimeout(
          Deferred.isDone(reads.entered).pipe(Effect.map((done) => (done ? true : undefined))),
          "model scan not entered",
        )
        yield* user(sessionID, "third")
        const sessions = yield* Session.Service
        const shares = yield* ShareNext.Service
        const other = yield* sessions.create({ title: "independent" })
        yield* user(other.id, "first")
        yield* shares.create(other.id)
        const independent = yield* remote.wait(0)
        expect(independent.secret).toContain(other.id)
        expect(reads.count.catalogue).toBe(1)
        yield* Deferred.succeed(reads.release, undefined)
        expect(models(yield* remote.wait(1))).toEqual(["first", "second", "third"])
        expect(reads.count.catalogue).toBe(1)
      }).pipe(Effect.ensuring(Deferred.succeed(reads.release, undefined)))
    }),
  ),
)

it.live("failed metadata initialization retains pending data and retries on a later event", () =>
  scenario((remote) =>
    Effect.gen(function* () {
      const sessionID = yield* seed(remote.url)
      const reads = yield* inspectReads({ failFirst: true })
      yield* user(sessionID, "second")
      yield* pollWithTimeout(
        Deferred.isDone(reads.entered).pipe(Effect.map((done) => (done ? true : undefined))),
        "failed scan not entered",
      )
      yield* user(sessionID, "third")
      const sent = yield* remote.wait(0)
      expect(models(sent)).toEqual(["first", "second", "third"])
      expect(sent.data?.filter((item) => item.type === "message")).toHaveLength(2)
      expect(reads.count.catalogue).toBe(2)
    }),
  ),
)

it.live("HTTP failure retries the complete updated catalogue without another history scan", () =>
  scenario(
    (remote) =>
      Effect.gen(function* () {
        const sessionID = yield* seed(remote.url)
        const reads = yield* inspectReads()
        yield* user(sessionID, "second")
        expect(models(yield* remote.wait(0))).toEqual(["first", "second"])
        yield* user(sessionID, "third")
        expect(models(yield* remote.wait(1))).toEqual(["first", "second", "third"])
        expect(reads.count.catalogue).toBe(1)
      }),
    { failFirst: true },
  ),
)

it.live("an unavailable historical model keeps the catalogue pending until resolution succeeds", () =>
  scenario((remote) =>
    Effect.gen(function* () {
      const sessionID = yield* seed(remote.url)
      const provider = yield* Provider.Service
      const reads = yield* inspectReads()
      const attempted = yield* Deferred.make<void>()
      const getModel = provider.getModel
      let fail = true
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          spyOn(provider, "getModel").mockImplementation((providerID, modelID) =>
            getModel(providerID, modelID).pipe(
              Effect.flatMap((model) => {
                if (modelID !== "first" || !fail) return Effect.succeed(model)
                fail = false
                return Deferred.succeed(attempted, undefined).pipe(
                  Effect.andThen(Effect.fail(new Provider.ModelNotFoundError({ providerID, modelID }))),
                )
              }),
            ),
          ),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      )
      yield* user(sessionID, "second")
      yield* pollWithTimeout(
        Deferred.isDone(attempted).pipe(Effect.map((done) => (done ? true : undefined))),
        "historical model did not fail",
      )
      expect(remote.syncs).toHaveLength(0)
      yield* user(sessionID, "third")
      expect(models(yield* remote.wait(0))).toEqual(["first", "second", "third"])
      expect(reads.count.catalogue).toBe(2)
    }),
  ),
)

it.live("a late historical metadata result cannot override a newer live model value", () =>
  scenario((remote) =>
    Effect.gen(function* () {
      const sessionID = yield* seed(remote.url)
      const provider = yield* Provider.Service
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const getModel = provider.getModel
      let first = true
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          spyOn(provider, "getModel").mockImplementation((providerID, modelID) =>
            getModel(providerID, modelID).pipe(
              Effect.flatMap((model) => {
                if (modelID !== "first") return Effect.succeed(model)
                if (!first) return Effect.succeed({ ...model, name: "Live refreshed metadata" })
                first = false
                return Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(model),
                )
              }),
            ),
          ),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      )
      yield* Effect.gen(function* () {
        yield* user(sessionID, "second")
        yield* pollWithTimeout(
          Deferred.isDone(entered).pipe(Effect.map((done) => (done ? true : undefined))),
          "historical model did not pause",
        )
        yield* user(sessionID, "first")
        yield* Deferred.succeed(release, undefined)
        const list = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })))(
          (yield* remote.wait(0)).data?.find((item) => item.type === "model")?.data,
        )
        expect(list.map((model) => model.id).sort()).toEqual(["first", "second"])
        expect(list.find((model) => model.id === "first")?.name).toBe("Live refreshed metadata")
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
    }),
  ),
)

it.live("identical model IDs under separate providers remain distinct", () =>
  scenario((remote) =>
    Effect.gen(function* () {
      const sessionID = yield* seed(remote.url)
      yield* user(sessionID, "first", "other")
      const items = Schema.decodeUnknownSync(
        Schema.Array(Schema.Struct({ id: Schema.String, providerID: Schema.String })),
      )((yield* remote.wait(0)).data?.find((item) => item.type === "model")?.data)
      expect(
        items
          .toSorted((a, b) => a.providerID.localeCompare(b.providerID) || a.id.localeCompare(b.id))
          .map((item) => [item.providerID, item.id]),
      ).toEqual([
        ["fixture", "first"],
        ["other", "first"],
      ])
    }),
  ),
)

it.live("instance invalidation discards the model cache and the next live event reloads once", () =>
  scenario((remote, directory) =>
    Effect.gen(function* () {
      const sessionID = yield* seed(remote.url)
      const reads = yield* inspectReads()
      yield* user(sessionID, "second")
      yield* remote.wait(0)
      expect(reads.count.catalogue).toBe(1)
      yield* Effect.promise(() => disposeInstance(directory))
      const shares = yield* ShareNext.Service
      yield* shares.init()
      yield* user(sessionID, "third")
      expect(models(yield* remote.wait(1))).toEqual(["first", "second", "third"])
      expect(reads.count.catalogue).toBe(2)
      yield* user(sessionID, "first")
      yield* remote.wait(2)
      expect(reads.count.catalogue).toBe(2)
    }),
  ),
)

for (const operation of ["remove", "replace"] as const) {
  for (const slowMetadata of [false, true]) {
    it.live(
      `a ${operation} during cold initialization cannot restore the old catalogue generation (slowMetadata=${slowMetadata})`,
      () =>
        scenario((remote) =>
          Effect.gen(function* () {
            const sessionID = yield* seed(remote.url)
            const shares = yield* ShareNext.Service
            const reads = yield* inspectReads({ holdFirst: true })
            const releaseMetadata = yield* Deferred.make<void>()
            if (slowMetadata) {
              const provider = yield* Provider.Service
              const getModel = provider.getModel
              yield* Effect.acquireRelease(
                Effect.sync(() =>
                  spyOn(provider, "getModel").mockImplementation((providerID, modelID) =>
                    getModel(providerID, modelID).pipe(
                      Effect.flatMap((model) =>
                        modelID === "second"
                          ? Deferred.await(releaseMetadata).pipe(Effect.as(model))
                          : Effect.succeed(model),
                      ),
                    ),
                  ),
                ),
                (spy) => Effect.sync(() => spy.mockRestore()),
              )
            }
            yield* Effect.gen(function* () {
              const updating = yield* user(sessionID, "second").pipe(Effect.forkChild)
              if (slowMetadata) {
                const partial = yield* remote.wait(0)
                expect(partial.secret).toBe("seed-fixture-secret")
                expect(partial.data?.map((item) => item.type)).toEqual(["message"])
              }
              yield* Deferred.succeed(releaseMetadata, undefined)
              yield* Fiber.join(updating)
              yield* pollWithTimeout(
                Deferred.isDone(reads.entered).pipe(Effect.map((done) => (done ? true : undefined))),
                "model scan not entered",
              )
              // Message delivery may finish before metadata resolution starts the catalogue scan.
              const cursor = remote.syncs.length
              for (const partial of remote.syncs) {
                expect(partial.secret).toBe("seed-fixture-secret")
                expect(partial.data?.map((item) => item.type)).toEqual(["message"])
              }
              const operationEffect: Effect.Effect<ShareNext.Share | undefined, unknown> =
                operation === "remove" ? shares.remove(sessionID).pipe(Effect.as(undefined)) : shares.create(sessionID)
              const replacing = yield* operationEffect.pipe(Effect.forkChild)
              yield* user(sessionID, "third")
              yield* Deferred.succeed(reads.release, undefined)
              const replacement = yield* Fiber.join(replacing)
              const previous = yield* remote.wait(cursor)
              expect(previous.secret).toBe("seed-fixture-secret")
              expect(models(previous)).toEqual(["first", "second", "third"])
              if (operation === "remove") {
                yield* user(sessionID, "first")
                yield* Effect.sleep("1200 millis")
                expect(remote.syncs).toHaveLength(cursor + 1)
                return
              }
              const next = yield* remote.wait(cursor + 1)
              if (!replacement) throw new Error("replacement share was not created")
              expect(next.secret).toBe(replacement.secret)
              expect(next.secret).not.toBe("seed-fixture-secret")
              expect(models(next)).toEqual(["first", "second", "third"])
              expect(reads.count.catalogue).toBe(1)
              yield* Effect.sleep("1200 millis")
              expect(remote.syncs).toHaveLength(cursor + 2)
            }).pipe(
              Effect.ensuring(
                Effect.all([Deferred.succeed(reads.release, undefined), Deferred.succeed(releaseMetadata, undefined)]),
              ),
            )
          }),
        ),
    )
  }
}

it.live("pending model data waits for its original account and then uses a rotated token", () =>
  scenario((remote) =>
    Effect.gen(function* () {
      const accounts = yield* AccountRepo.Service
      const sessions = yield* Session.Service
      const shares = yield* ShareNext.Service
      const original = {
        id: AccountID.make("original"),
        email: "fixture@example.invalid",
        url: remote.url,
        accessToken: AccessToken.make("first-token"),
        refreshToken: RefreshToken.make("fixture-refresh"),
        expiry: Date.now() + 3_600_000,
        orgID: Option.some(OrgID.make("original-org")),
      }
      yield* accounts.persistAccount(original)
      const session = yield* sessions.create({ title: "account-owned models" })
      yield* user(session.id, "first")
      yield* shares.create(session.id)
      yield* remote.wait(0)
      yield* accounts.persistAccount({
        ...original,
        id: AccountID.make("other-account"),
        orgID: Option.some(OrgID.make("other-org")),
      })
      yield* user(session.id, "second")
      yield* Effect.sleep("1200 millis")
      expect(remote.syncs).toHaveLength(1)
      yield* accounts.persistAccount({ ...original, accessToken: AccessToken.make("rotated-token") })
      yield* user(session.id, "third")
      expect(models(yield* remote.wait(1))).toEqual(["first", "second", "third"])
      expect(remote.authorizations.at(-1)).toBe("Bearer rotated-token")
    }),
  ),
)

for (const operation of ["replace", "invalidate"] as const) {
  it.live(`a live metadata lookup started before ${operation} cannot update its successor`, () =>
    scenario((remote, directory) =>
      Effect.gen(function* () {
        const sessionID = yield* seed(remote.url)
        const shares = yield* ShareNext.Service
        const provider = yield* Provider.Service
        yield* user(sessionID, "second")
        yield* remote.wait(0)
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const getModel = provider.getModel
        let first = true
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            spyOn(provider, "getModel").mockImplementation((providerID, modelID) =>
              getModel(providerID, modelID).pipe(
                Effect.flatMap((model) => {
                  if (modelID !== "first") return Effect.succeed(model)
                  if (!first) return Effect.succeed({ ...model, name: "Current generation" })
                  first = false
                  return Deferred.succeed(entered, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.as({ ...model, name: "Old generation" }),
                  )
                }),
              ),
            ),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        )
        yield* Effect.gen(function* () {
          const previous = yield* user(sessionID, "first").pipe(Effect.forkChild)
          yield* pollWithTimeout(
            Deferred.isDone(entered).pipe(Effect.map((done) => (done ? true : undefined))),
            "old live lookup did not pause",
          )
          if (operation === "replace") yield* shares.create(sessionID)
          if (operation === "invalidate") {
            yield* Effect.promise(() => disposeInstance(directory))
            yield* shares.init()
            yield* user(sessionID, "first")
          }
          yield* remote.wait(1)
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(previous)
          yield* Effect.sleep("1200 millis")
          const last = remote.syncs.at(-1)
          const models = Schema.decodeUnknownSync(
            Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
          )(last?.data?.find((item) => item.type === "model")?.data)
          expect(models.find((model) => model.id === "first")?.name).toBe("Current generation")
          expect(remote.syncs).toHaveLength(2)
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
      }),
    ),
  )
}

function scenario<A, E, R>(
  run: (remote: Effect.Success<ReturnType<typeof endpoint>>, directory: string) => Effect.Effect<A, E, R>,
  options: { failFirst?: boolean } = {},
) {
  return Effect.gen(function* () {
    const remote = yield* endpoint(options)
    return yield* provideTmpdirInstance((directory) => run(remote, directory).pipe(Effect.provide(services)), {
      config: {
        enterprise: { url: remote.url },
        provider: {
          fixture: {
            npm: "@ai-sdk/openai-compatible",
            models: { first: { name: "First" }, second: { name: "Second" }, third: { name: "Third" } },
          },
          other: { npm: "@ai-sdk/openai-compatible", models: { first: { name: "Other First" } } },
        },
      },
    })
  })
}

function user(sessionID: SessionID, modelID: string, providerID = "fixture") {
  return Session.Service.use((sessions) =>
    sessions.updateMessage({
      id: MessageID.ascending(),
      sessionID,
      role: "user",
      agent: "build",
      time: { created: Date.now() },
      model: { providerID: ProviderV2.ID.make(providerID), modelID: ModelV2.ID.make(modelID) },
    }),
  )
}

function seed(base_url: string) {
  return Effect.gen(function* () {
    const sessions = yield* Session.Service
    const shares = yield* ShareNext.Service
    const database = yield* Database.Service
    const session = yield* sessions.create({ title: "restored models" })
    yield* user(session.id, "first")
    yield* database.db
      .insert(SessionShareTable)
      .values({
        session_id: session.id,
        id: `seed-${session.id}`,
        url: `${base_url}/share/${session.id}`,
        secret: "seed-fixture-secret",
        destination: { base_url, api: "legacy" },
      })
      .run()
    yield* shares.init()
    return session.id
  })
}

function inspectReads(options: { holdFirst?: boolean; failFirst?: boolean } = {}) {
  return Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const count = { catalogue: 0, parts: 0 }
    const all = SQLiteEffectPreparedQuery.prototype.all
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        spyOn(SQLiteEffectPreparedQuery.prototype, "all").mockImplementation(function (
          this: typeof SQLiteEffectPreparedQuery.prototype,
          values,
        ) {
          const result = all.call(this, values)
          const query = this.getQuery().sql
          if (query.includes('from "part"')) count.parts++
          if (!query.includes("select distinct") || !query.includes("$.model.providerID")) return result
          count.catalogue++
          const first = count.catalogue === 1
          return result.pipe(
            Effect.tap(() => Deferred.succeed(entered, undefined)),
            Effect.andThen((rows) => {
              if (first && options.failFirst) return Effect.fail(new Error("fixture model reference read failure"))
              if (first && options.holdFirst) return Deferred.await(release).pipe(Effect.as(rows))
              return Effect.succeed(rows)
            }),
          )
        }),
      ),
      (spy) => Effect.sync(() => spy.mockRestore()),
    )
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    return { entered, release, count }
  })
}

function models(body: typeof Body.Type) {
  return Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String })))(
    body.data?.find((item) => item.type === "model")?.data,
  )
    .map((model) => model.id)
    .sort()
}

function endpoint(options: { failFirst?: boolean } = {}) {
  return Effect.gen(function* () {
    const syncs: (typeof Body.Type)[] = []
    const authorizations: (string | undefined)[] = []
    const context = yield* Layer.build(NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 0 }))
    const server = Context.get(context, HttpServer.HttpServer)
    const url = HttpServer.formatAddress(server.address)
    yield* server.serve(
      HttpServerRequest.HttpServerRequest.use((request) =>
        Effect.gen(function* () {
          if (request.method === "GET") return HttpServerResponse.empty({ status: 404 })
          const body = Schema.decodeUnknownSync(Body)(yield* request.json)
          if (request.url.endsWith("/sync")) {
            syncs.push(body)
            authorizations.push(request.headers.authorization)
            if (options.failFirst && syncs.length === 1) return HttpServerResponse.empty({ status: 500 })
            return yield* HttpServerResponse.json({})
          }
          return yield* HttpServerResponse.json({
            id: `share-${body.sessionID}`,
            url: `${url}/share/${body.sessionID}`,
            secret: `fixture-model-secret-${body.sessionID}`,
          })
        }),
      ),
    )
    return {
      url,
      syncs,
      authorizations,
      wait: (index: number) =>
        pollWithTimeout(
          Effect.sync(() => syncs[index]),
          `missing model sync ${index}`,
        ),
    }
  })
}
