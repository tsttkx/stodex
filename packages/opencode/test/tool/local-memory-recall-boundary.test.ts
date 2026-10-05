import { expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Cause, Effect, Exit, Fiber, Ref } from "effect"
import { Agent } from "@/agent/agent"
import { LocalMemory } from "@/memory/local"
import { Permission } from "@/permission"
import { Session } from "@/session/session"
import { MessageID } from "@/session/schema"
import { LocalMemoryRecall } from "@/tool/local-memory-recall"
import { Truncate } from "@/tool/truncate"
import { TestInstance } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Agent.node,
      Session.node,
      SessionProjector.node,
      Permission.node,
      Truncate.node,
      FSUtil.node,
      CrossSpawnSpawner.node,
    ]),
  ),
)

const prepare = Effect.gen(function* () {
  const directory = (yield* TestInstance).directory
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const prior = process.env.STODEX_REMOTE_MEMORY_DIR
      process.env.STODEX_REMOTE_MEMORY_DIR = directory
      return prior
    }),
    (prior) =>
      Effect.sync(() => {
        if (prior === undefined) delete process.env.STODEX_REMOTE_MEMORY_DIR
        else process.env.STODEX_REMOTE_MEMORY_DIR = prior
        LocalMemoryRecall.resetFetchBudgetForTest()
      }),
  )
  LocalMemory.setEntry("a&b", "entry", "stored <content> & data")
  const definition = yield* LocalMemoryRecall.LocalMemoryRecallTool
  return yield* definition.init()
})

for (const preview of [true, false]) {
  for (const pattern of ["fetch:a&b/*", "fetch:other/*"]) {
    it.instance(`fetch preview=${preview} honors deny scope ${pattern}`, () =>
      Effect.gen(function* () {
        const tool = yield* prepare
        const sessions = yield* Session.Service
        const session = yield* sessions.create({
          permission: [
            { permission: LocalMemoryRecall.ID, pattern, action: "deny" },
            { permission: LocalMemoryRecall.ID, pattern: "fetch:a&b/entry", action: "allow" },
          ],
        })
        const result = yield* tool
          .execute(
            { action: "fetch", store: "a&b", key: "entry", preview_only: preview },
            {
              sessionID: session.id,
              messageID: MessageID.ascending(),
              callID: "memory",
              agent: "build",
              abort: new AbortController().signal,
              messages: [],
              metadata: () => Effect.void,
              ask: () => Effect.void,
            },
          )
          .pipe(Effect.exit)
        expect(Exit.isFailure(result)).toBe(pattern === "fetch:a&b/*")
        if (Exit.isFailure(result)) expect(Cause.squash(result.cause)).toBeInstanceOf(PermissionV1.DeniedError)
        if (Exit.isSuccess(result)) expect(result.value.metadata.value).toContain("stored &lt;content&gt; &amp; data")
      }),
    )
  }
}

it.instance("memory wrapper escapes a valid store name without changing its identity", () =>
  Effect.gen(function* () {
    const tool = yield* prepare
    const sessions = yield* Session.Service
    const session = yield* sessions.create()
    const result = yield* tool.execute(
      { action: "fetch", store: "a&b", key: "entry" },
      {
        sessionID: session.id,
        messageID: MessageID.ascending(),
        callID: "memory",
        agent: "build",
        abort: new AbortController().signal,
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      },
    )
    expect(result.metadata.store).toBe("a&b")
    expect(result.metadata.value).toContain('<user_local_memory store="a&amp;b" key="entry" untrusted="true">')
    expect(result.metadata.value).toContain("stored &lt;content&gt; &amp; data")
  }),
)

for (const scenario of [
  "wildcard-allow",
  "preview-ask",
  "full-ask",
  "rejected",
  "interrupted",
  "remembered",
] as const) {
  it.instance(`memory fetch permission request: ${scenario}`, () =>
    Effect.gen(function* () {
      const tool = yield* prepare
      const sessions = yield* Session.Service
      const permission = yield* Permission.Service
      const session = yield* sessions.create({
        permission:
          scenario === "wildcard-allow"
            ? [{ permission: LocalMemoryRecall.ID, pattern: "fetch:a&b/*", action: "allow" }]
            : [
                { permission: "LocalMemory*", pattern: "fetch:a&b/*", action: "ask" },
                { permission: LocalMemoryRecall.ID, pattern: "fetch:a&b/entry", action: "allow" },
              ],
      })
      if (scenario === "remembered") {
        const first = yield* permission
          .ask({
            sessionID: session.id,
            permission: LocalMemoryRecall.ID,
            patterns: ["fetch:a&b/entry"],
            always: ["fetch:a&b/entry"],
            metadata: {},
            ruleset: [],
          })
          .pipe(Effect.forkScoped)
        const prior = yield* pollWithTimeout(
          permission.list().pipe(Effect.map((requests) => requests[0])),
          "initial approval request was not published",
        )
        yield* permission.reply({ requestID: prior.id, reply: "always" })
        yield* Fiber.join(first)
      }
      const fiber = yield* tool
        .execute(
          { action: "fetch", store: "a&b", key: "entry", preview_only: scenario === "preview-ask" },
          {
            sessionID: session.id,
            messageID: MessageID.ascending(),
            callID: "memory-permission",
            agent: "build",
            abort: new AbortController().signal,
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )
        .pipe(Effect.exit, Effect.forkScoped)
      const request = yield* pollWithTimeout(
        permission.list().pipe(Effect.map((requests) => requests.find((request) => request.sessionID === session.id))),
        "memory fetch never published its required permission request",
      )
      expect(request).toMatchObject({
        permission: LocalMemoryRecall.ID,
        patterns: ["fetch:a&b/entry"],
        always: scenario === "wildcard-allow" ? ["fetch:a&b/entry"] : [],
        metadata: { store: "a&b", key: "entry" },
      })
      if (scenario === "interrupted") {
        yield* Fiber.interrupt(fiber)
        expect(yield* permission.list()).toHaveLength(0)
        return
      }
      yield* permission.reply({ requestID: request.id, reply: scenario === "rejected" ? "reject" : "once" })
      const result = yield* Fiber.join(fiber)
      expect(Exit.isFailure(result)).toBe(scenario === "rejected")
      if (Exit.isFailure(result)) expect(Cause.squash(result.cause)).toBeInstanceOf(PermissionV1.RejectedError)
      if (Exit.isSuccess(result)) expect(result.value.metadata.value).toContain("stored &lt;content&gt; &amp; data")
      expect(yield* permission.list()).toHaveLength(0)
    }),
  )
}

for (const scenario of ["parallel", "explicit-only"] as const) {
  it.instance(`explicit memory asks cannot inherit or create remembered approvals: ${scenario}`, () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const permission = yield* Permission.Service
      const session = yield* sessions.create()
      const input = {
        sessionID: session.id,
        permission: LocalMemoryRecall.ID,
        patterns: ["fetch:a&b/entry"],
        always: ["fetch:a&b/entry"],
        metadata: {},
        ruleset: [],
      }
      const ordinaryID = PermissionV1.ID.ascending()
      const ordinary =
        scenario === "parallel"
          ? yield* permission.ask({ ...input, id: ordinaryID }).pipe(Effect.forkScoped)
          : undefined
      if (ordinary)
        yield* pollWithTimeout(
          permission.list().pipe(Effect.map((requests) => requests.find((request) => request.id === ordinaryID))),
          "ordinary request was not published",
        )
      const explicitID = PermissionV1.ID.ascending()
      const explicit = yield* permission.ask({ ...input, id: explicitID }, { remember: false }).pipe(Effect.forkScoped)
      const request = yield* pollWithTimeout(
        permission.list().pipe(Effect.map((requests) => requests.find((request) => request.id === explicitID))),
        "explicit request was not published",
      )
      expect(request.always).toEqual([])
      if (ordinary) {
        yield* permission.reply({ requestID: ordinaryID, reply: "always" })
        yield* Fiber.join(ordinary)
        expect((yield* permission.list()).map((request) => request.id)).toEqual([explicitID])
      }
      // Even a stale client's "always" reply cannot create a grant for an explicit ask.
      yield* permission.reply({ requestID: explicitID, reply: "always" })
      yield* Fiber.join(explicit)
      const next = yield* permission
        .ask(input, scenario === "parallel" ? { remember: false } : undefined)
        .pipe(Effect.forkScoped)
      const pending = yield* pollWithTimeout(
        permission.list().pipe(Effect.map((requests) => requests[0])),
        "required follow-up request was bypassed by a remembered approval",
      )
      yield* permission.reply({ requestID: pending.id, reply: "once" })
      yield* Fiber.join(next)
      expect(yield* permission.list()).toEqual([])
    }),
  )
}

for (const action of ["list_stores", "list_entries"] as const) {
  for (const scenario of ["default", "deny", "allow", "unmatched", "ask", "rejected", "remembered"] as const) {
    it.instance(`memory listing permissions: ${action}/${scenario}`, () =>
      Effect.gen(function* () {
        const tool = yield* prepare
        const sessions = yield* Session.Service
        const permission = yield* Permission.Service
        const pattern = action === "list_stores" ? action : `${action}:a&b`
        const rules: PermissionV1.Rule[] =
          scenario === "default"
            ? []
            : [
                {
                  permission: "LocalMemory*",
                  pattern: scenario === "unmatched" ? "fetch:*" : pattern,
                  action:
                    scenario === "deny" || scenario === "unmatched" ? "deny" : scenario === "allow" ? "allow" : "ask",
                },
                { permission: LocalMemoryRecall.ID, pattern, action: "allow" },
              ]
        expect(Permission.disabled([LocalMemoryRecall.ID], rules).size).toBe(0)
        const session = yield* sessions.create({ permission: rules })
        if (scenario === "remembered") {
          const prior = yield* permission
            .ask({
              sessionID: session.id,
              permission: LocalMemoryRecall.ID,
              patterns: [pattern],
              always: [pattern],
              metadata: {},
              ruleset: [],
            })
            .pipe(Effect.forkScoped)
          const request = yield* pollWithTimeout(
            permission.list().pipe(Effect.map((requests) => requests[0])),
            "initial listing approval missing",
          )
          yield* permission.reply({ requestID: request.id, reply: "always" })
          yield* Fiber.join(prior)
        }
        const finished = yield* Ref.make(false)
        const running = yield* tool
          .execute(action === "list_stores" ? { action } : { action, store: "a&b" }, {
            sessionID: session.id,
            messageID: MessageID.ascending(),
            callID: "memory-list",
            agent: "build",
            abort: new AbortController().signal,
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          })
          .pipe(
            Effect.exit,
            Effect.tap(() => Ref.set(finished, true)),
            Effect.forkScoped,
          )
        yield* pollWithTimeout(
          Effect.gen(function* () {
            const requests = yield* permission.list()
            return requests.length || (yield* Ref.get(finished)) ? true : undefined
          }),
          "memory listing neither completed nor requested permission",
        )
        const requests = yield* permission.list()
        const shouldAsk = scenario === "ask" || scenario === "rejected" || scenario === "remembered"
        expect(requests).toHaveLength(shouldAsk ? 1 : 0)
        if (shouldAsk) {
          expect(yield* Ref.get(finished)).toBe(false)
          expect(requests[0]).toMatchObject({ permission: LocalMemoryRecall.ID, patterns: [pattern], always: [] })
          yield* permission.reply({ requestID: requests[0]!.id, reply: scenario === "rejected" ? "reject" : "once" })
        }
        const result = yield* Fiber.join(running)
        expect(Exit.isFailure(result)).toBe(scenario === "deny" || scenario === "rejected")
        if (Exit.isFailure(result))
          expect(Cause.squash(result.cause)).toBeInstanceOf(
            scenario === "deny" ? PermissionV1.DeniedError : PermissionV1.RejectedError,
          )
        if (Exit.isSuccess(result))
          expect(action === "list_stores" ? result.value.metadata.stores : result.value.metadata.entries).toEqual(
            action === "list_stores" ? ["a&b"] : ["entry"],
          )
      }),
    )
  }
}
