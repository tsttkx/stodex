import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { beforeEach, expect, spyOn } from "bun:test"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Option, Schema } from "effect"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { createServer } from "node:http"
import { eq, sql } from "drizzle-orm"
import { KeyedMutex } from "@opencode-ai/core/effect/keyed-mutex"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { SessionShareDeleteTable, SessionShareTable } from "@opencode-ai/core/share/sql"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { Project } from "@opencode-ai/core/project"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { AccountRepo } from "@/account/repo"
import { AccessToken, AccountID, OrgID, RefreshToken } from "@/account/schema"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Session } from "@/session/session"
import type { SessionID } from "@/session/schema"
import { ShareNext } from "@/share/share-next"
import { provideTmpdirInstance, tmpdirScoped } from "../fixture/fixture"
import { GlobalBus, type GlobalEvent } from "@/bus/global"
import { InstanceRef, WorkspaceRef } from "@/effect/instance-ref"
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
  ]),
)
const Body = Schema.Struct({ sessionID: Schema.optional(Schema.String), secret: Schema.optional(Schema.String) })
beforeEach(resetDatabase)

for (const reconstruct of [false, true]) {
  it.live(`Session.remove deletes the owned remote share (reconstruct=${reconstruct})`, () =>
    Effect.gen(function* () {
      const remote = yield* endpoint()
      yield* provideTmpdirInstance(
        () => {
          const seed = Effect.gen(function* () {
            const sessions = yield* Session.Service
            const shares = yield* ShareNext.Service
            const session = yield* sessions.create({ title: "delete owned share" })
            yield* shares.create(session.id)
            yield* remote.synced()
            return session.id
          })
          const remove = (sessionID: SessionID) =>
            Effect.gen(function* () {
              const sessions = yield* Session.Service
              const shares = yield* ShareNext.Service
              const database = yield* Database.Service
              yield* shares.init()
              yield* sessions.remove(sessionID)
              expect(
                yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, sessionID)).get(),
              ).toBeUndefined()
              expect(
                yield* database.db
                  .select()
                  .from(SessionShareTable)
                  .where(eq(SessionShareTable.session_id, sessionID))
                  .get(),
              ).toBeUndefined()
              expect(remote.deletes).toHaveLength(1)
              expect(remote.deletes[0]?.secret).toBe("fixture-delete-secret")
            })
          if (reconstruct)
            return Effect.gen(function* () {
              const sessionID = yield* seed.pipe(Effect.provide(services))
              yield* remove(sessionID).pipe(Effect.provide(services))
            })
          return seed.pipe(Effect.flatMap(remove), Effect.provide(services))
        },
        { config: { enterprise: { url: remote.url } } },
      )
    }),
  )
}

it.live("failed remote deletion keeps ownership available after service reconstruction", () =>
  Effect.gen(function* () {
    const remote = yield* endpoint({ failFirstDelete: true })
    yield* provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const sessionID = yield* Effect.gen(function* () {
            const sessions = yield* Session.Service
            const shares = yield* ShareNext.Service
            const database = yield* Database.Service
            const session = yield* sessions.create({ title: "retry remote cleanup" })
            yield* shares.create(session.id)
            yield* remote.synced()
            yield* sessions.remove(session.id)
            expect(remote.deletes).toHaveLength(1)
            expect(
              yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, session.id)).get(),
            ).toBeUndefined()
            return session.id
          }).pipe(Effect.provide(services))
          yield* Effect.gen(function* () {
            const shares = yield* ShareNext.Service
            yield* shares.init()
            yield* shares.remove(sessionID)
            expect(remote.deletes).toHaveLength(2)
          }).pipe(Effect.provide(services))
        }),
      { config: { enterprise: { url: remote.url } } },
    )
  }),
)

it.live("a create response arriving after local Session deletion retains recoverable ownership", () =>
  Effect.gen(function* () {
    const remote = yield* endpoint({ holdCreate: true })
    yield* provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const shares = yield* ShareNext.Service
          const database = yield* Database.Service
          const session = yield* sessions.create({ title: "delete during share creation" })
          yield* shares.init()
          const creating = yield* shares.create(session.id).pipe(Effect.exit, Effect.forkChild)
          yield* Deferred.await(remote.created)
          const removing = yield* sessions.remove(session.id).pipe(Effect.forkChild)
          yield* pollWithTimeout(
            database.db
              .select()
              .from(SessionTable)
              .where(eq(SessionTable.id, session.id))
              .get()
              .pipe(Effect.map((row) => (row ? undefined : true))),
            "local Session did not delete while share POST response was held",
          )
          yield* Deferred.succeed(remote.releaseCreate, undefined)
          const result = yield* Fiber.join(creating)
          yield* Fiber.join(removing)
          expect(Exit.isFailure(result)).toBe(true)
          expect(
            yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, session.id)).get(),
          ).toBeUndefined()
          expect(
            yield* database.db
              .select()
              .from(SessionShareTable)
              .where(eq(SessionShareTable.session_id, session.id))
              .get(),
          ).toBeUndefined()
          yield* shares.remove(session.id)
          expect(remote.deletes).toHaveLength(1)
        }).pipe(Effect.ensuring(Deferred.succeed(remote.releaseCreate, undefined)), Effect.provide(services)),
      { config: { enterprise: { url: remote.url } } },
    )
  }),
)

it.live("late create cannot replace a new Session with the same ID timestamp and slug", () =>
  Effect.gen(function* () {
    const remote = yield* endpoint({ holdCreate: true, uniqueSecrets: true })
    yield* provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const shares = yield* ShareNext.Service
          const database = yield* Database.Service
          const session = yield* sessions.create({ title: "original shared session" })
          const creating = yield* shares.create(session.id).pipe(Effect.exit, Effect.forkChild)
          yield* Deferred.await(remote.created)
          const removing = yield* sessions.remove(session.id).pipe(Effect.forkChild)
          yield* pollWithTimeout(
            database.db
              .select()
              .from(SessionTable)
              .where(eq(SessionTable.id, session.id))
              .get()
              .pipe(Effect.map((row) => (row ? undefined : true))),
            "old Session did not disappear",
          )
          yield* Fiber.join(removing)
          yield* sessions.create({ id: session.id, title: "new same-ID session" })
          yield* database.db
            .update(SessionTable)
            .set({ time_created: session.time.created, slug: session.slug })
            .where(eq(SessionTable.id, session.id))
            .run()
          yield* Deferred.succeed(remote.releaseCreate, undefined)
          const result = yield* Fiber.join(creating)
          yield* Fiber.join(removing)
          expect(Exit.isFailure(result)).toBe(true)
          expect(
            yield* database.db
              .select()
              .from(SessionShareTable)
              .where(eq(SessionShareTable.session_id, session.id))
              .get(),
          ).toBeUndefined()
          expect(remote.deletes[0]?.secret).toBe("fixture-delete-secret-1")
          const replacement = yield* shares.create(session.id)
          expect(
            (yield* database.db
              .select()
              .from(SessionShareTable)
              .where(eq(SessionShareTable.session_id, session.id))
              .get())?.secret,
          ).toBe(replacement.secret)
        }).pipe(Effect.ensuring(Deferred.succeed(remote.releaseCreate, undefined)), Effect.provide(services)),
      { config: { enterprise: { url: remote.url } } },
    )
  }),
)

function endpoint(
  options: { failFirstDelete?: boolean; holdCreate?: boolean; uniqueSecrets?: boolean; holdDelete?: boolean } = {},
) {
  return Effect.gen(function* () {
    const deletes: (typeof Body.Type)[] = []
    const created = yield* Deferred.make<void>()
    const releaseCreate = yield* Deferred.make<void>()
    const deleteEntered = yield* Deferred.make<void>()
    const releaseDelete = yield* Deferred.make<void>()
    const authorizations: (string | undefined)[] = []
    const organizations: (string | undefined)[] = []
    yield* Effect.addFinalizer(() => Deferred.succeed(releaseCreate, undefined))
    yield* Effect.addFinalizer(() => Deferred.succeed(releaseDelete, undefined))
    let syncs = 0
    let creates = 0
    const context = yield* Layer.build(NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 0 }))
    const server = Context.get(context, HttpServer.HttpServer)
    const url = HttpServer.formatAddress(server.address)
    yield* server.serve(
      HttpServerRequest.HttpServerRequest.use((request) =>
        Effect.gen(function* () {
          if (request.method === "GET") return HttpServerResponse.empty({ status: 404 })
          const body = Schema.decodeUnknownSync(Body)(yield* request.json)
          if (request.method === "DELETE") {
            deletes.push(body)
            authorizations.push(request.headers.authorization)
            organizations.push(request.headers["x-org-id"])
            yield* Deferred.succeed(deleteEntered, undefined)
            if (options.holdDelete && deletes.length === 1) yield* Deferred.await(releaseDelete)
            if (options.failFirstDelete && deletes.length === 1) return HttpServerResponse.empty({ status: 500 })
            if (options.uniqueSecrets && body.secret !== `fixture-delete-secret-${creates}`)
              return HttpServerResponse.empty({ status: 403 })
            return yield* HttpServerResponse.json({})
          }
          if (request.url.endsWith("/sync")) {
            syncs++
            return yield* HttpServerResponse.json({})
          }
          const index = ++creates
          yield* Deferred.succeed(created, undefined)
          if (options.holdCreate && index === 1) yield* Deferred.await(releaseCreate)
          return yield* HttpServerResponse.json({
            id: `share-${body.sessionID}`,
            url: `${url}/share/${body.sessionID}`,
            secret: options.uniqueSecrets ? `fixture-delete-secret-${index}` : "fixture-delete-secret",
          })
        }),
      ),
    )
    return {
      url,
      deletes,
      created,
      releaseCreate,
      deleteEntered,
      releaseDelete,
      authorizations,
      organizations,
      syncCount: () => syncs,
      synced: () =>
        pollWithTimeout(
          Effect.sync(() => (syncs > 0 ? true : undefined)),
          "initial share never synced",
        ),
    }
  })
}

for (const explicit of [false, true]) {
  it.live(`Deleted GlobalBus uses durable placement instead of ambient workspace (explicit=${explicit})`, () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const database = yield* Database.Service
        const session = yield* sessions.create({ title: "delete routed session" })
        const directory = AbsolutePath.make(yield* tmpdirScoped())
        const projectID = Project.ID.make("prj_deleted_target")
        const workspaceID = explicit ? WorkspaceV2.ID.make("wrk_deleted_target") : undefined
        yield* database.db.insert(ProjectTable).values({ id: projectID, worktree: directory, sandboxes: [] }).run()
        yield* database.db
          .update(SessionTable)
          .set({ project_id: projectID, directory, workspace_id: workspaceID ?? null })
          .where(eq(SessionTable.id, session.id))
          .run()
        const received: GlobalEvent[] = []
        const listener = (event: GlobalEvent) => {
          if (event.payload.type === Session.Event.Deleted.type) received.push(event)
        }
        GlobalBus.on("event", listener)
        yield* Effect.addFinalizer(() => Effect.sync(() => GlobalBus.off("event", listener)))
        yield* sessions
          .remove(session.id)
          .pipe(Effect.provideService(WorkspaceRef, WorkspaceV2.ID.make("wrk_ambient_wrong")))
        expect(received).toHaveLength(1)
        expect(received[0]?.directory).toBe(directory)
        expect(received[0]?.workspace).toBe(workspaceID)
        expect(received[0]?.project).toBe(projectID)
      }).pipe(Effect.provide(services)),
    ),
  )
}

it.live("a warm Deleted subscriber clears its queue when the publisher has no InstanceRef", () =>
  Effect.gen(function* () {
    const remote = yield* endpoint()
    yield* provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const shares = yield* ShareNext.Service
          const database = yield* Database.Service
          const session = yield* sessions.create({ title: "delete from global maintenance" })
          yield* shares.create(session.id)
          yield* sessions.setTitle({ sessionID: session.id, title: "queued before deletion" })
          yield* sessions.remove(session.id).pipe(Effect.provideService(InstanceRef, undefined))
          expect(remote.deletes).toHaveLength(1)
          expect(yield* database.db.select().from(SessionShareDeleteTable).all()).toEqual([])
          yield* Effect.sleep("1200 millis")
          expect(remote.syncCount()).toBe(0)
        }).pipe(Effect.provide(services)),
      { config: { enterprise: { url: remote.url } } },
    )
  }),
)

it.live("a failed Deleted transaction rolls back its private ownership snapshot and cascade", () =>
  scenario((remote) =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const shares = yield* ShareNext.Service
      const events = yield* EventV2Bridge.Service
      const database = yield* Database.Service
      const session = yield* sessions.create({ title: "rollback private share deletion" })
      const share = yield* shares.create(session.id)
      yield* events.project(Session.Event.Deleted, () => Effect.die(new Error("fixture rollback after cascade")))
      yield* sessions.remove(session.id).pipe(Effect.exit)
      expect((yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, session.id)).get())?.id).toBe(
        session.id,
      )
      expect(
        (yield* database.db.select().from(SessionShareTable).where(eq(SessionShareTable.session_id, session.id)).get())
          ?.secret,
      ).toBe(share.secret)
      expect(yield* database.db.select().from(SessionShareDeleteTable).all()).toEqual([])
      expect(remote.deletes).toHaveLength(0)
    }),
  ),
)

it.live("a lost local ACK cannot let old cleanup remove a recreated active share", () =>
  scenario(
    (remote, settled) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const shares = yield* ShareNext.Service
        const database = yield* Database.Service
        const session = yield* sessions.create({ title: "lost local ACK" })
        const original = yield* shares.create(session.id)
        yield* database.db.run(
          sql`CREATE TRIGGER fixture_lost_delete_ack BEFORE DELETE ON session_share_delete BEGIN SELECT RAISE(FAIL, 'fixture local ACK unavailable'); END`,
        )
        yield* sessions.remove(session.id)
        expect(remote.deletes).toHaveLength(1)
        expect(yield* database.db.select().from(SessionShareDeleteTable).all()).toHaveLength(1)
        yield* database.db.run(sql`DROP TRIGGER fixture_lost_delete_ack`)
        yield* sessions.create({ id: session.id, title: "recreated active session" })
        const fresh = yield* shares.create(session.id)
        expect(fresh.secret).not.toBe(original.secret)
        yield* shares.init()
        yield* pollWithTimeout(
          Effect.sync(() => (remote.deletes.length === 2 ? true : undefined)),
          "old cleanup was not retried",
        )
        yield* settled()
        expect(remote.deletes[1]?.secret).toBe(original.secret)
        expect(
          (yield* database.db
            .select()
            .from(SessionShareTable)
            .where(eq(SessionShareTable.session_id, session.id))
            .get())?.secret,
        ).toBe(fresh.secret)
        expect(yield* database.db.select().from(SessionShareDeleteTable).all()).toHaveLength(1)
        yield* sessions.setTitle({ sessionID: session.id, title: "new generation remains live" })
        yield* remote.synced()
        yield* shares.remove(session.id).pipe(Effect.exit)
        expect(remote.deletes[2]?.secret).toBe(fresh.secret)
      }),
    { uniqueSecrets: true },
  ),
)

for (const explicit of [false, true]) {
  it.live(`a warm subscriber uses the deleted Session placement with a foreign publisher (explicit=${explicit})`, () =>
    scenario((remote) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const shares = yield* ShareNext.Service
        const database = yield* Database.Service
        yield* shares.init().pipe(Effect.provideService(WorkspaceRef, WorkspaceV2.ID.make("wrk_factory_different")))
        const workspaceID = explicit ? WorkspaceV2.ID.make("wrk_session_actual") : undefined
        const session = yield* sessions.create({ title: "delete across ambient contexts", workspaceID })
        const share = yield* shares.create(session.id)
        yield* sessions.setTitle({ sessionID: session.id, title: "pending live update" })
        const received: GlobalEvent[] = []
        const listener = (event: GlobalEvent) => {
          received.push(event)
        }
        GlobalBus.on("event", listener)
        yield* Effect.addFinalizer(() => Effect.sync(() => GlobalBus.off("event", listener)))
        yield* provideTmpdirInstance(() =>
          sessions
            .remove(session.id)
            .pipe(Effect.provideService(WorkspaceRef, WorkspaceV2.ID.make("wrk_publisher_different"))),
        )
        expect(remote.deletes).toHaveLength(1)
        expect(yield* database.db.select().from(SessionShareDeleteTable).all()).toEqual([])
        expect(JSON.stringify(received)).not.toContain(share.secret)
        expect(received.find((event) => event.payload.type === Session.Event.Deleted.type)?.workspace).toBe(workspaceID)
        yield* Effect.sleep("1200 millis")
        expect(remote.syncCount()).toBe(0)
      }),
    ),
  )
}

for (const mismatch of ["account", "org", "server", "api"] as const) {
  it.live(`private cleanup waits on ${mismatch} mismatch and uses the original account's rotated token`, () =>
    scenario((remote, settled) =>
      Effect.gen(function* () {
        const accounts = yield* AccountRepo.Service
        const sessions = yield* Session.Service
        const shares = yield* ShareNext.Service
        const database = yield* Database.Service
        const original = {
          id: AccountID.make("delete-original"),
          email: "fixture@example.invalid",
          url: remote.url,
          accessToken: AccessToken.make("fixture-first-token"),
          refreshToken: RefreshToken.make("fixture-refresh"),
          expiry: Date.now() + 3_600_000,
          orgID: Option.some(OrgID.make("delete-original-org")),
        }
        yield* accounts.persistAccount(original)
        const session = yield* sessions.create({ title: "account-owned cleanup" })
        yield* shares.create(session.id)
        yield* accounts.persistAccount({
          ...original,
          id: mismatch === "account" ? AccountID.make("delete-other") : original.id,
          url: mismatch === "server" ? `${remote.url}/other-origin` : original.url,
          orgID:
            mismatch === "org"
              ? Option.some(OrgID.make("delete-other-org"))
              : mismatch === "api"
                ? Option.none()
                : original.orgID,
        })
        yield* sessions.remove(session.id)
        expect(remote.deletes).toHaveLength(0)
        expect(yield* database.db.select().from(SessionShareDeleteTable).all()).toHaveLength(1)
        yield* accounts.persistAccount({ ...original, accessToken: AccessToken.make("fixture-rotated-token") })
        yield* shares.init()
        yield* pollWithTimeout(
          Effect.sync(() => (remote.deletes.length === 1 ? true : undefined)),
          "owned cleanup did not retry",
        )
        yield* settled()
        expect(remote.authorizations).toEqual(["Bearer fixture-rotated-token"])
        expect(remote.organizations).toEqual(["delete-original-org"])
        expect(yield* database.db.select().from(SessionShareDeleteTable).all()).toEqual([])
      }),
    ),
  )
}

it.live("unverifiable legacy ownership survives local deletion without sending its secret", () =>
  scenario((remote) =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const shares = yield* ShareNext.Service
      const database = yield* Database.Service
      const session = yield* sessions.create({ title: "old ownership" })
      yield* database.db
        .insert(SessionShareTable)
        .values({
          session_id: session.id,
          id: "legacy-share",
          secret: "fixture-legacy-secret",
          url: `${remote.url}/viewer/legacy`,
        })
        .run()
      yield* sessions.remove(session.id)
      expect(Exit.isFailure(yield* shares.remove(session.id).pipe(Effect.exit))).toBe(true)
      expect(remote.deletes).toHaveLength(0)
      expect((yield* database.db.select().from(SessionShareDeleteTable).get())?.secret).toBe("fixture-legacy-secret")
    }),
  ),
)

function scenario<A, E, R>(
  run: (
    remote: Effect.Success<ReturnType<typeof endpoint>>,
    settled: Effect.Success<ReturnType<typeof observeLocks>>,
  ) => Effect.Effect<A, E, R>,
  options?: Parameters<typeof endpoint>[0],
) {
  return Effect.gen(function* () {
    const remote = yield* endpoint(options)
    const settled = yield* observeLocks()
    return yield* provideTmpdirInstance(
      () =>
        run(remote, settled).pipe(
          Effect.ensuring(Deferred.succeed(remote.releaseCreate, undefined)),
          Effect.ensuring(Deferred.succeed(remote.releaseDelete, undefined)),
          Effect.provide(services),
        ),
      { config: { enterprise: { url: remote.url } } },
    )
  })
}

it.live("cold parent deletion survives restart and init serializes each Session while other Sessions progress", () =>
  Effect.gen(function* () {
    const remote = yield* endpoint({ holdDelete: true })
    const settled = yield* observeLocks()
    yield* provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const ids = yield* Effect.gen(function* () {
            const sessions = yield* Session.Service
            const shares = yield* ShareNext.Service
            const parent = yield* sessions.create({ title: "parent" })
            const child = yield* sessions.create({ title: "child", parentID: parent.id })
            yield* shares.create(parent.id)
            yield* shares.create(child.id)
            return [parent.id, child.id] as const
          }).pipe(Effect.provide(services))
          yield* Effect.gen(function* () {
            const sessions = yield* Session.Service
            const database = yield* Database.Service
            yield* sessions.remove(ids[0])
            expect(yield* database.db.select().from(SessionTable).all()).toEqual([])
            expect(yield* database.db.select().from(SessionShareTable).all()).toEqual([])
            expect(yield* database.db.select().from(SessionShareDeleteTable).all()).toHaveLength(2)
            expect(remote.deletes).toHaveLength(0)
          }).pipe(Effect.provide(services))
          yield* Effect.gen(function* () {
            const shares = yield* ShareNext.Service
            const database = yield* Database.Service
            yield* shares.init()
            yield* Deferred.await(remote.deleteEntered)
            yield* pollWithTimeout(
              Effect.sync(() => (remote.deletes.length === 2 ? true : undefined)),
              "unrelated Session cleanup was blocked",
            )
            yield* pollWithTimeout(
              database.db
                .select()
                .from(SessionShareDeleteTable)
                .all()
                .pipe(Effect.map((rows) => (rows.length === 1 ? true : undefined))),
              "unrelated Session cleanup did not acknowledge",
            )
            yield* shares.init()
            yield* Deferred.succeed(remote.releaseDelete, undefined)
            yield* settled()
            expect(remote.deletes).toHaveLength(2)
            expect(yield* database.db.select().from(SessionShareDeleteTable).all()).toEqual([])
            yield* shares.remove(ids[0])
            expect(remote.deletes).toHaveLength(2)
          }).pipe(Effect.ensuring(Deferred.succeed(remote.releaseDelete, undefined)), Effect.provide(services))
        }).pipe(Effect.ensuring(Deferred.succeed(remote.releaseDelete, undefined))),
      { config: { enterprise: { url: remote.url } } },
    )
  }),
)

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
        "private cleanup did not release its Session lock",
      )
  })
}
