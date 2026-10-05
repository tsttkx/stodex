import { expect } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Schema } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Permission } from "@/permission"
import { SessionID } from "@/session/schema"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Permission.node, EventV2Bridge.node, CrossSpawnSpawner.node])),
)

const input = {
  id: PermissionV1.ID.make("per_lifecycle"),
  sessionID: SessionID.make("ses_lifecycle"),
  permission: "bash",
  patterns: ["review-command"],
  always: ["review-command"],
  metadata: {},
  ruleset: [],
}

const waitFor = (count: number) =>
  pollWithTimeout(
    Effect.gen(function* () {
      const permission = yield* Permission.Service
      const pending = yield* permission.list()
      return pending.length === count ? pending : undefined
    }),
    `Expected ${count} pending permission requests`,
  )

it.instance("duplicate explicit permission IDs cannot replace the original waiting request", () =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    const first = yield* permission.ask(input).pipe(Effect.forkScoped)
    yield* waitFor(1)
    const duplicate = yield* permission
      .ask({ ...input, patterns: ["another-command"] })
      .pipe(Effect.exit, Effect.forkScoped)
    const exit = yield* awaitWithTimeout(Fiber.join(duplicate), "Duplicate permission did not fail")
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(String(Cause.squash(exit.cause))).toContain("Duplicate pending permission ID")
    expect((yield* permission.list()).map((request) => request.patterns)).toEqual([input.patterns])
    yield* permission.reply({ requestID: input.id, reply: "once" })
    yield* awaitWithTimeout(Fiber.join(first), "Original request did not receive its reply")
    expect(yield* permission.list()).toEqual([])
    expect(yield* permission.check(input)).toBe("ask")
  }),
)

for (const reply of ["once", "always", "reject"] as const) {
  it.instance(`failed ${reply} reply publication leaves the request available for retry`, () =>
    Effect.gen(function* () {
      const permission = yield* Permission.Service
      const events = yield* EventV2Bridge.Service
      const waiting = yield* permission.ask(input).pipe(Effect.exit, Effect.forkScoped)
      yield* waitFor(1)
      const unsubscribe = yield* events.listen((event) =>
        event.type === Permission.Event.Replied.type ? Effect.die("reply listener failed") : Effect.void,
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      const failed = yield* permission.reply({ requestID: input.id, reply }).pipe(Effect.exit)
      expect(Exit.isFailure(failed)).toBe(true)
      expect((yield* permission.list()).map((request) => request.id)).toEqual([input.id])
      expect(yield* permission.check(input)).toBe("ask")
      yield* unsubscribe
      yield* permission.reply({ requestID: input.id, reply })
      const exit = yield* awaitWithTimeout(Fiber.join(waiting), "Retried permission did not settle")
      expect(Exit.isSuccess(exit)).toBe(reply !== "reject")
      expect(yield* permission.list()).toEqual([])
      expect(yield* permission.check(input)).toBe(reply === "always" ? "allow" : "ask")
    }),
  )
}

it.instance("withdrawing an old request does not delete a replacement with the same ID", () =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    const events = yield* EventV2Bridge.Service
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const unsubscribe = yield* events.listen((event) =>
      event.type === Permission.Event.Replied.type
        ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
        : Effect.void,
    )
    yield* Effect.addFinalizer(() => unsubscribe)
    const first = yield* permission.ask(input).pipe(Effect.exit, Effect.forkScoped)
    yield* waitFor(1)
    const interruption = yield* Fiber.interrupt(first).pipe(Effect.forkScoped)
    yield* awaitWithTimeout(Deferred.await(entered), "Withdrawal was not published")
    const replacement = yield* permission.ask({ ...input, patterns: ["replacement"] }).pipe(Effect.forkScoped)
    yield* waitFor(1)
    yield* Deferred.succeed(release, undefined)
    yield* awaitWithTimeout(Fiber.join(interruption), "Withdrawal did not finish")
    expect((yield* permission.list()).map((request) => request.patterns)).toEqual([["replacement"]])
    yield* permission.reply({ requestID: input.id, reply: "once" })
    yield* awaitWithTimeout(Fiber.join(replacement), "Replacement did not receive reply")
    expect(yield* permission.list()).toEqual([])
  }),
)

for (const reply of ["always", "reject"] as const) {
  it.instance(`failed sibling ${reply} notification leaves that sibling retryable`, () =>
    Effect.gen(function* () {
      const permission = yield* Permission.Service
      const events = yield* EventV2Bridge.Service
      const siblingID = PermissionV1.ID.make("per_lifecycle_sibling")
      const first = yield* permission.ask(input).pipe(Effect.exit, Effect.forkScoped)
      const sibling = yield* permission.ask({ ...input, id: siblingID }).pipe(Effect.exit, Effect.forkScoped)
      yield* waitFor(2)
      const unsubscribe = yield* events.listen((event) => {
        if (event.type !== Permission.Event.Replied.type) return Effect.void
        const data = Schema.decodeUnknownSync(Permission.Event.Replied.data)(event.data)
        return data.requestID === siblingID ? Effect.die("sibling listener failed") : Effect.void
      })
      yield* Effect.addFinalizer(() => unsubscribe)
      const failed = yield* permission.reply({ requestID: input.id, reply }).pipe(Effect.exit)
      expect(Exit.isFailure(failed)).toBe(true)
      expect(Exit.isSuccess(yield* awaitWithTimeout(Fiber.join(first), "First reply did not settle"))).toBe(
        reply === "always",
      )
      expect((yield* permission.list()).map((request) => request.id)).toEqual([siblingID])
      yield* unsubscribe
      yield* permission.reply({ requestID: siblingID, reply: reply === "always" ? "once" : "reject" })
      expect(Exit.isSuccess(yield* awaitWithTimeout(Fiber.join(sibling), "Sibling reply did not settle"))).toBe(
        reply === "always",
      )
      expect(yield* permission.list()).toEqual([])
    }),
  )
}

it.instance("interrupting a reply notification leaves the waiting request retryable without saving approval", () =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    const events = yield* EventV2Bridge.Service
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const waiting = yield* permission.ask(input).pipe(Effect.forkScoped)
    yield* waitFor(1)
    const unsubscribe = yield* events.listen((event) =>
      event.type === Permission.Event.Replied.type
        ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
        : Effect.void,
    )
    yield* Effect.addFinalizer(() => unsubscribe)
    yield* Effect.gen(function* () {
      const replying = yield* permission.reply({ requestID: input.id, reply: "always" }).pipe(Effect.forkScoped)
      yield* awaitWithTimeout(Deferred.await(entered), "Reply notification was not entered")
      yield* awaitWithTimeout(Fiber.interrupt(replying), "Reply notification could not be interrupted")
      const exit = yield* Fiber.await(replying)
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      expect((yield* permission.list()).map((request) => request.id)).toEqual([input.id])
      expect(yield* permission.check(input)).toBe("ask")
      yield* unsubscribe
      yield* permission.reply({ requestID: input.id, reply: "once" })
      yield* awaitWithTimeout(Fiber.join(waiting), "Retried request did not finish")
      expect(yield* permission.list()).toEqual([])
      expect(yield* permission.check(input)).toBe("ask")
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
  }),
)

it.instance("a stale reply cannot grant or remove a replacement request with the same ID", () =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    const events = yield* EventV2Bridge.Service
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const held = { first: true }
    const unsubscribe = yield* events.listen((event) => {
      if (event.type !== Permission.Event.Replied.type || !held.first) return Effect.void
      held.first = false
      return Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
    })
    yield* Effect.addFinalizer(() => unsubscribe)
    yield* Effect.gen(function* () {
      const original = yield* permission.ask(input).pipe(Effect.forkScoped)
      yield* waitFor(1)
      const replying = yield* permission
        .reply({ requestID: input.id, reply: "always" })
        .pipe(Effect.exit, Effect.forkScoped)
      yield* awaitWithTimeout(Deferred.await(entered), "Reply notification was not entered")
      yield* Fiber.interrupt(original)
      const replacement = yield* permission.ask({ ...input, patterns: ["replacement"] }).pipe(Effect.forkScoped)
      yield* waitFor(1)
      yield* Deferred.succeed(release, undefined)
      const exit = yield* awaitWithTimeout(Fiber.join(replying), "Stale reply did not finish")
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(PermissionV1.NotFoundError)
      expect((yield* permission.list()).map((request) => request.patterns)).toEqual([["replacement"]])
      expect(yield* permission.check(input)).toBe("ask")
      yield* permission.reply({ requestID: input.id, reply: "once" })
      yield* awaitWithTimeout(Fiber.join(replacement), "Replacement did not finish")
      expect(yield* permission.list()).toEqual([])
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
  }),
)
