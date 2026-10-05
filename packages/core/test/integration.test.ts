import { describe, expect } from "bun:test"
import { Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Scope, Stream } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { Credential } from "@opencode-ai/core/credential"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { Integration } from "@opencode-ai/core/integration"
import { Database } from "@opencode-ai/core/database/database"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Integration.node, Credential.node, EventV2.node, Database.node])),
)

describe("Integration", () => {
  for (const operation of ["key", "oauth", "complete"] as const) {
    it.effect(`unknown OAuth or key ${operation} input returns the declared authorization error`, () =>
      Effect.gen(function* () {
        const integrations = yield* Integration.Service
        const integrationID = Integration.ID.make("missing-integration")
        const request =
          operation === "key"
            ? integrations.connection.key({ integrationID, key: "fixture" })
            : operation === "oauth"
              ? integrations.connection.oauth({
                  integrationID,
                  methodID: Integration.MethodID.make("missing-method"),
                  inputs: {},
                })
              : integrations.attempt.complete({ attemptID: Integration.AttemptID.make("con_missing"), code: "fixture" })
        expect(yield* request.pipe(Effect.flip)).toBeInstanceOf(Integration.AuthorizationError)
      }),
    )
  }

  for (const phase of ["code", "auto", "pending-code", "status"] as const) {
    it.effect(`${phase} OAuth rejects completion after expiry between cleanup ticks`, () =>
      Effect.gen(function* () {
        const mode = phase === "auto" ? "auto" : "code"
        const integrations = yield* Integration.Service
        const credentials = yield* Credential.Service
        const integrationID = Integration.ID.make("expiry-between-ticks")
        const methodID = Integration.MethodID.make("fixture")
        const ready = yield* Deferred.make<void>()
        const closed = yield* Deferred.make<void>()
        const called: true[] = []
        const callback = Effect.sync(() => called.push(true)).pipe(
          Effect.andThen(Deferred.await(ready)),
          Effect.as(
            Credential.OAuth.make({
              type: "oauth",
              methodID,
              access: "expired-access",
              refresh: "expired-refresh",
              expires: 3_600_000,
            }),
          ),
        )
        yield* integrations.transform((editor) =>
          editor.method.update({
            integrationID,
            method: { id: methodID, type: "oauth", label: "Fixture" },
            authorize: () =>
              Effect.addFinalizer(() => Deferred.succeed(closed, undefined)).pipe(
                Effect.as({
                  url: "https://fixture.test",
                  instructions: "Fixture",
                  ...(mode === "code" ? { mode, callback: () => callback } : { mode, callback }),
                }),
              ),
          }),
        )
        // Offset the attempt from the service's 30-second cleanup schedule.
        yield* TestClock.adjust("5 seconds")
        const attempt = yield* integrations.connection.oauth({ integrationID, methodID, inputs: {} })
        const completing =
          phase === "pending-code"
            ? yield* integrations.attempt
                .complete({ attemptID: attempt.attemptID, code: "fixture" })
                .pipe(Effect.forkChild({ startImmediately: true }))
            : undefined
        yield* TestClock.adjust("601 seconds")
        if (phase === "status") expect((yield* integrations.attempt.status(attempt.attemptID)).status).toBe("expired")
        yield* Deferred.succeed(ready, undefined)
        if (phase === "code") yield* integrations.attempt.complete({ attemptID: attempt.attemptID, code: "fixture" })
        if (completing) yield* Fiber.join(completing)
        yield* Deferred.await(closed)
        expect(yield* credentials.list(integrationID)).toEqual([])
        expect((yield* integrations.attempt.status(attempt.attemptID)).status).toBe("expired")
        expect(called).toHaveLength(phase === "auto" || phase === "pending-code" ? 1 : 0)
      }),
    )
  }

  for (const outcome of ["failed", "cancelled"] as const) {
    it.live(`OAuth refresh releases the credential lock when ${outcome}`, () =>
      Effect.gen(function* () {
        const integrations = yield* Integration.Service
        const credentials = yield* Credential.Service
        const integrationID = Integration.ID.make("refresh-release")
        const methodID = Integration.MethodID.make("fixture")
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const calls = { count: 0 }
        const refreshed = Credential.OAuth.make({
          type: "oauth",
          methodID,
          access: "new-access",
          refresh: "new-refresh",
          expires: Date.now() + 3_600_000,
        })
        yield* integrations.transform((editor) =>
          editor.method.update({
            integrationID,
            method: { id: methodID, type: "oauth", label: "Fixture" },
            authorize: () => Effect.die("No authorization is needed"),
            refresh: () =>
              Effect.gen(function* () {
                calls.count++
                if (calls.count > 1) return refreshed
                yield* Deferred.succeed(started, undefined)
                yield* Deferred.await(release)
                return yield* Effect.fail(new Error("Fixture refresh failure"))
              }),
          }),
        )
        const saved = yield* credentials.create({
          integrationID,
          value: Credential.OAuth.make({
            type: "oauth",
            methodID,
            access: "old-access",
            refresh: "old-refresh",
            expires: 1,
          }),
        })
        const connection = { type: "credential" as const, id: saved.id, label: saved.label }
        const first = yield* integrations.connection.resolve(connection).pipe(Effect.exit, Effect.forkChild)
        yield* Deferred.await(started)
        const second = yield* integrations.connection.resolve(connection).pipe(Effect.forkChild)
        const other = yield* credentials.create({
          integrationID: Integration.ID.make("independent-key"),
          value: Credential.Key.make({ type: "key", key: "fixture-key" }),
        })
        expect(
          yield* integrations.connection
            .resolve({ type: "credential", id: other.id, label: other.label })
            .pipe(Effect.timeout("1 second")),
        ).toEqual(other.value)
        if (outcome === "cancelled") yield* Fiber.interrupt(first)
        if (outcome === "failed") {
          yield* Deferred.succeed(release, undefined)
          expect(Exit.isFailure(yield* Fiber.join(first))).toBe(true)
        }
        expect(yield* Fiber.join(second).pipe(Effect.timeout("1 second"))).toEqual(refreshed)
        expect(calls.count).toBe(2)
        expect((yield* credentials.get(saved.id))?.value).toEqual(refreshed)
      }),
    )
  }

  it.live("concurrent OAuth resolution consumes a rotating refresh token once", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const events = yield* EventV2.Service
      const services = yield* Layer.build(
        AppNodeBuilder.build(Integration.node, [
          [Credential.node, Layer.succeed(Credential.Service, credentials)],
          [EventV2.node, Layer.succeed(EventV2.Service, events)],
        ]).pipe(Layer.fresh),
      )
      const instances = [integrations, Context.get(services, Integration.Service)]
      expect(instances[0]).not.toBe(instances[1])
      const integrationID = Integration.ID.make("rotating-refresh")
      const methodID = Integration.MethodID.make("fixture")
      const calls: string[] = []
      const refreshed = Credential.OAuth.make({
        type: "oauth",
        methodID,
        access: "new-access",
        refresh: "new-refresh",
        expires: Date.now() + 3_600_000,
      })
      for (const instance of instances)
        yield* instance.transform((editor) =>
          editor.method.update({
            integrationID,
            method: { id: methodID, type: "oauth", label: "Fixture" },
            authorize: () => Effect.die("No authorization is needed"),
            refresh: (value) =>
              Effect.gen(function* () {
                calls.push(value.refresh)
                if (calls.length > 1) return yield* Effect.fail(new Error("Refresh token was already consumed"))
                yield* Effect.sleep("25 millis")
                return refreshed
              }),
          }),
        )
      const saved = yield* credentials.create({
        integrationID,
        value: Credential.OAuth.make({
          type: "oauth",
          methodID,
          access: "old-access",
          refresh: "old-refresh",
          expires: 1,
        }),
      })
      const results = yield* Effect.all(
        Array.from({ length: 8 }, (_, index) =>
          instances[index % instances.length]!.connection.resolve({
            type: "credential",
            id: saved.id,
            label: saved.label,
          }).pipe(Effect.exit),
        ),
        { concurrency: "unbounded" },
      )
      expect(results.every(Exit.isSuccess)).toBe(true)
      expect(calls).toEqual(["old-refresh"])
      expect(results.flatMap((result) => (Exit.isSuccess(result) ? [result.value] : []))).toEqual(
        Array.from({ length: 8 }, () => refreshed),
      )
      expect((yield* credentials.get(saved.id))?.value).toEqual(refreshed)
    }),
  )

  for (const mode of ["code", "auto"] as const) {
    it.effect(`${mode} OAuth fails and releases resources when saving the credential fails`, () =>
      Effect.gen(function* () {
        const integrations = yield* Integration.Service
        const credentials = yield* Credential.Service
        const database = yield* Database.Service
        const integrationID = Integration.ID.make("storage-failure")
        const methodID = Integration.MethodID.make("fixture")
        const closed = yield* Deferred.make<void>()
        const callback = Effect.succeed(
          Credential.OAuth.make({
            type: "oauth",
            methodID,
            access: "fixture",
            refresh: "fixture",
            expires: 1,
          }),
        )
        yield* integrations.transform((editor) =>
          editor.method.update({
            integrationID,
            method: { id: methodID, type: "oauth", label: "Fixture" },
            authorize: () =>
              Effect.addFinalizer(() => Deferred.succeed(closed, undefined)).pipe(
                Effect.as({
                  url: "https://fixture.test",
                  instructions: "Fixture",
                  ...(mode === "code" ? { mode, callback: () => callback } : { mode, callback }),
                }),
              ),
          }),
        )
        const previous = yield* credentials.create({
          integrationID,
          value: Credential.Key.make({ type: "key", key: "previous" }),
        })
        yield* database.db.run(
          "CREATE TEMP TRIGGER fail_credential BEFORE INSERT ON credential BEGIN SELECT RAISE(ABORT, 'fixture storage failure'); END",
        )
        const attempt = yield* integrations.connection.oauth({ integrationID, methodID, inputs: {} })
        if (mode === "code") {
          const result = yield* integrations.attempt
            .complete({ attemptID: attempt.attemptID, code: "fixture" })
            .pipe(Effect.exit)
          expect(Exit.isFailure(result)).toBe(true)
        }
        yield* Deferred.await(closed)
        expect((yield* integrations.attempt.status(attempt.attemptID)).status).toBe("failed")
        yield* Effect.yieldNow
        expect(yield* Deferred.isDone(closed)).toBe(true)
        expect(yield* credentials.list(integrationID)).toEqual([previous])
      }),
    )
  }

  it.effect("cancelling a code OAuth attempt interrupts its pending exchange", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const integrationID = Integration.ID.make("cancel-code")
      const methodID = Integration.MethodID.make("fixture")
      const started = yield* Deferred.make<void>()
      const stopped = yield* Deferred.make<void>()
      yield* integrations.transform((editor) =>
        editor.method.update({
          integrationID,
          method: { id: methodID, type: "oauth", label: "Fixture" },
          authorize: () =>
            Effect.succeed({
              mode: "code" as const,
              url: "https://fixture.test",
              instructions: "Fixture",
              callback: () =>
                Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.ensuring(Deferred.succeed(stopped, undefined)),
                ),
            }),
        }),
      )
      const attempt = yield* integrations.connection.oauth({ integrationID, methodID, inputs: {} })
      const completing = yield* integrations.attempt
        .complete({ attemptID: attempt.attemptID, code: "fixture" })
        .pipe(Effect.forkScoped)
      yield* Deferred.await(started)
      expect(
        yield* integrations.attempt.complete({ attemptID: attempt.attemptID, code: "duplicate" }).pipe(Effect.flip),
      ).toBeInstanceOf(Integration.AuthorizationError)
      yield* integrations.attempt.cancel(attempt.attemptID)
      expect(yield* Deferred.isDone(stopped)).toBe(true)
      yield* Fiber.interrupt(completing)
      expect(yield* credentials.list(integrationID)).toEqual([])
    }),
  )

  it.effect("registers integrations through the editor", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const scope = yield* Scope.fork(yield* Scope.Scope)
      const openai = Integration.ID.make("openai")

      yield* integrations
        .transform((editor) => editor.update(openai, (integration) => (integration.name = "OpenAI")))
        .pipe(Scope.provide(scope))
      expect(yield* integrations.get(openai)).toEqual(
        new Integration.Info({ id: openai, name: "OpenAI", methods: [], connections: [] }),
      )

      yield* Scope.close(scope, Exit.void)
      expect(yield* integrations.get(openai)).toBeUndefined()
    }),
  )

  it.effect("reveals the previous registration when an override closes", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const id = Integration.ID.make("openai")
      const first = yield* Scope.fork(yield* Scope.Scope)
      const second = yield* Scope.fork(yield* Scope.Scope)

      yield* integrations
        .transform((editor) => editor.update(id, (integration) => (integration.name = "OpenAI")))
        .pipe(Scope.provide(first))
      yield* integrations
        .transform((editor) => editor.update(id, (integration) => (integration.name = "OpenAI Override")))
        .pipe(Scope.provide(second))
      expect((yield* integrations.get(id))?.name).toBe("OpenAI Override")

      yield* Scope.close(second, Exit.void)
      expect((yield* integrations.get(id))?.name).toBe("OpenAI")
      expect((yield* integrations.list()).map((integration) => integration.id)).toEqual([id])
    }),
  )

  it.effect("registers and overrides methods independently", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const integrationID = Integration.ID.make("openai")
      const methodID = Integration.MethodID.make("chatgpt")
      const first = yield* Scope.fork(yield* Scope.Scope)
      const second = yield* Scope.fork(yield* Scope.Scope)
      const authorize = () =>
        Effect.succeed({
          mode: "auto" as const,
          url: "https://example.com/authorize",
          instructions: "Sign in",
          callback: Effect.never,
        })

      yield* integrations
        .transform((editor) =>
          editor.method.update({
            integrationID,
            method: { id: methodID, type: "oauth", label: "ChatGPT" },
            authorize,
          }),
        )
        .pipe(Scope.provide(first))
      yield* integrations
        .transform((editor) => {
          expect(editor.get(integrationID)).toEqual({ id: integrationID, name: "openai" })
          expect(editor.list()).toEqual([{ id: integrationID, name: "openai" }])
          expect(editor.method.list(integrationID)).toEqual([
            expect.objectContaining({ id: methodID, label: "ChatGPT" }),
          ])
          editor.method.update({
            integrationID,
            method: { id: methodID, type: "oauth", label: "ChatGPT Override" },
            authorize,
          })
        })
        .pipe(Scope.provide(second))

      expect((yield* integrations.get(integrationID))?.name).toBe("openai")
      expect((yield* integrations.get(integrationID))?.methods[0]).toMatchObject({ label: "ChatGPT Override" })

      yield* Scope.close(second, Exit.void)
      expect((yield* integrations.get(integrationID))?.methods[0]).toMatchObject({ label: "ChatGPT" })
      expect((yield* integrations.get(integrationID))?.methods).toEqual([expect.objectContaining({ id: methodID })])
    }),
  )

  it.effect("connects with a key and stores the credential", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const events = yield* EventV2.Service
      const integrationID = Integration.ID.make("openai")
      yield* integrations.transform((editor) =>
        editor.method.update({
          integrationID,
          method: { type: "key", label: "API key" },
        }),
      )
      const updated = yield* events
        .subscribe(Integration.Event.Updated)
        .pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow

      yield* integrations.connection.key({
        integrationID,
        key: "secret",
        label: "Work",
      })

      expect(yield* credentials.list(integrationID)).toEqual([
        expect.objectContaining({
          integrationID,
          label: "Work",
          value: Credential.Key.make({ type: "key", key: "secret" }),
        }),
      ])
      expect((yield* Fiber.join(updated)).length).toBe(1)
    }),
  )

  it.effect("completes code OAuth once and stores the credential", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const integrationID = Integration.ID.make("openai")
      const methodID = Integration.MethodID.make("chatgpt")
      yield* integrations.transform((editor) =>
        editor.method.update({
          integrationID,
          method: { id: methodID, type: "oauth", label: "ChatGPT" },
          authorize: () =>
            Effect.succeed({
              mode: "code" as const,
              url: "https://example.com/authorize",
              instructions: "Paste the code",
              callback: (code: string) =>
                Effect.succeed(
                  Credential.OAuth.make({
                    type: "oauth",
                    methodID,
                    access: "access",
                    refresh: "refresh",
                    expires: 1,
                    metadata: { code },
                  }),
                ),
            }),
        }),
      )

      const attempt = yield* integrations.connection.oauth({
        integrationID,
        methodID,
        inputs: {},
        label: "Personal",
      })
      expect(attempt.mode).toBe("code")
      yield* integrations.attempt.complete({ attemptID: attempt.attemptID, code: "1234" })

      expect((yield* credentials.list(integrationID))[0]).toEqual(
        expect.objectContaining({
          integrationID,
          label: "Personal",
          value: Credential.OAuth.make({
            type: "oauth",
            methodID,
            access: "access",
            refresh: "refresh",
            expires: 1,
            metadata: { code: "1234" },
          }),
        }),
      )
    }),
  )

  it.effect("keeps code attempts open when the code is missing and closes them on cancel", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const integrationID = Integration.ID.make("openai")
      const methodID = Integration.MethodID.make("chatgpt")
      let closed = false
      yield* integrations.transform((editor) =>
        editor.method.update({
          integrationID,
          method: { id: methodID, type: "oauth", label: "ChatGPT" },
          authorize: () =>
            Effect.addFinalizer(() => Effect.sync(() => (closed = true))).pipe(
              Effect.as({
                mode: "code" as const,
                url: "https://example.com/authorize",
                instructions: "Paste the code",
                callback: () => Effect.die("unexpected callback"),
              }),
            ),
        }),
      )

      const attempt = yield* integrations.connection.oauth({ integrationID, methodID, inputs: {} })
      expect(yield* integrations.attempt.complete({ attemptID: attempt.attemptID }).pipe(Effect.flip)).toBeInstanceOf(
        Integration.CodeRequiredError,
      )
      expect(closed).toBe(false)
      yield* integrations.attempt.cancel(attempt.attemptID)
      expect(closed).toBe(true)
      expect(yield* credentials.list(integrationID)).toEqual([])
    }),
  )

  it.effect("completes auto OAuth in the background", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const integrationID = Integration.ID.make("openai")
      const methodID = Integration.MethodID.make("browser")
      yield* integrations.transform((editor) =>
        editor.method.update({
          integrationID,
          method: { id: methodID, type: "oauth", label: "Browser" },
          authorize: () =>
            Effect.succeed({
              mode: "auto" as const,
              url: "https://example.com/authorize",
              instructions: "Sign in",
              callback: Effect.succeed(
                Credential.OAuth.make({ type: "oauth", methodID, access: "access", refresh: "refresh", expires: 1 }),
              ),
            }),
        }),
      )

      const attempt = yield* integrations.connection.oauth({ integrationID, methodID, inputs: {} })
      yield* Effect.yieldNow
      expect(yield* integrations.attempt.status(attempt.attemptID)).toEqual({
        status: "complete",
        time: attempt.time,
      })
      expect(yield* credentials.list(integrationID)).toHaveLength(1)
    }),
  )

  it.effect("expires abandoned OAuth attempts", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const integrationID = Integration.ID.make("openai")
      const methodID = Integration.MethodID.make("browser")
      let closed = false
      yield* integrations.transform((editor) =>
        editor.method.update({
          integrationID,
          method: { id: methodID, type: "oauth", label: "Browser" },
          authorize: () =>
            Effect.addFinalizer(() => Effect.sync(() => (closed = true))).pipe(
              Effect.as({
                mode: "auto" as const,
                url: "https://example.com/authorize",
                instructions: "Sign in",
                callback: Effect.never,
              }),
            ),
        }),
      )

      const attempt = yield* integrations.connection.oauth({ integrationID, methodID, inputs: {} })
      expect(attempt.time.expires - attempt.time.created).toBe(Duration.toMillis(Duration.minutes(10)))
      yield* TestClock.adjust(Duration.minutes(10))
      yield* Effect.yieldNow
      expect(yield* integrations.attempt.status(attempt.attemptID)).toEqual({
        status: "expired",
        time: attempt.time,
      })
      expect(closed).toBe(true)
      expect(yield* credentials.list(integrationID)).toEqual([])
    }),
  )

  it.effect("projects credential and env connections", () => {
    const integrationID = Integration.ID.make("acme")
    return Effect.acquireUseRelease(
      Effect.sync(() => {
        const previous = process.env.INTEGRATION_TEST_ACME_KEY
        process.env.INTEGRATION_TEST_ACME_KEY = "secret"
        delete process.env.INTEGRATION_TEST_ACME_MISSING
        return previous
      }),
      () =>
        Effect.gen(function* () {
          const integrations = yield* Integration.Service
          const credentials = yield* Credential.Service
          yield* integrations.transform((editor) =>
            editor.method.update({
              integrationID,
              method: {
                type: "env",
                names: ["INTEGRATION_TEST_ACME_KEY", "INTEGRATION_TEST_ACME_MISSING"],
              },
            }),
          )
          const work = yield* credentials.create({
            integrationID,
            label: "Work",
            value: Credential.Key.make({ type: "key", key: "a" }),
          })
          const personal = yield* credentials.create({
            integrationID,
            label: "Personal",
            value: Credential.Key.make({ type: "key", key: "b" }),
          })

          // Stored credentials and detected env vars appear as connections.
          expect((yield* integrations.get(integrationID))?.connections).toEqual([
            {
              type: "credential",
              id: personal.id,
              label: "Personal",
            },
            { type: "env", name: "INTEGRATION_TEST_ACME_KEY" },
          ])
          expect(yield* integrations.connection.active(integrationID)).toEqual({
            type: "credential",
            id: personal.id,
            label: "Personal",
          })
          expect(work.id).not.toBe(personal.id)
        }),
      (previous) =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.INTEGRATION_TEST_ACME_KEY
          else process.env.INTEGRATION_TEST_ACME_KEY = previous
        }),
    )
  })
})
