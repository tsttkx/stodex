import { expect } from "bun:test"
import type { AgentSideConnection } from "@agentclientprotocol/sdk"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { createOpencodeClient, type Event, type SessionMessageResponse, type ToolPart } from "@opencode-ai/sdk/v2"
import { Effect } from "effect"
import { ACPEvent } from "../../src/acp/event"
import { ACPSession } from "../../src/acp/session"
import { awaitWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(ACPSession.node))

type Update = Parameters<AgentSideConnection["sessionUpdate"]>[0]

function deliveredWithin<T>(promise: Promise<T>) {
  return Effect.runPromise(
    awaitWithTimeout(
      Effect.promise(() => promise),
      "ACP notification did not settle",
      "2 seconds",
    ),
  )
}

async function harness(session: ACPSession.Interface, notify: (update: Update) => Promise<void>) {
  await Effect.runPromise(session.create({ id: "ses_delivery", cwd: process.cwd() }))
  await Effect.runPromise(session.create({ id: "ses_independent", cwd: process.cwd() }))
  const subscription = new ACPEvent.Subscription({
    sdk: createOpencodeClient({ baseUrl: "http://127.0.0.1:1" }),
    connection: { sessionUpdate: notify },
    session,
  })
  return {
    session,
    subscription,
    async [Symbol.asyncDispose]() {
      subscription.stop()
    },
  }
}

function part(
  status: "running" | "completed" | "error",
  output = "snapshot",
  sessionID = "ses_delivery",
  id = "part_delivery",
): ToolPart {
  const common = {
    id,
    sessionID,
    messageID: "msg_delivery",
    type: "tool" as const,
    callID: id,
    tool: "bash",
  }
  const input = { command: "echo snapshot" }
  if (status === "running")
    return { ...common, state: { status, input, title: "shell", metadata: { output }, time: { start: 1 } } }
  if (status === "error") return { ...common, state: { status, input, error: output, time: { start: 1, end: 2 } } }
  return {
    ...common,
    state: { status, input, output, title: "shell", metadata: { exit: 0 }, time: { start: 1, end: 2 } },
  }
}

function event(value: ToolPart): Event {
  return {
    id: "evt_delivery",
    type: "message.part.updated",
    properties: { sessionID: value.sessionID, part: value, time: 1 },
  }
}

function message(value: ToolPart): SessionMessageResponse {
  return {
    info: {
      id: value.messageID,
      sessionID: value.sessionID,
      role: "assistant",
      time: { created: 1 },
      parentID: "msg_parent",
      modelID: "test",
      providerID: "test",
      mode: "test",
      agent: "test",
      path: { cwd: process.cwd(), root: process.cwd() },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [value],
  }
}

const terminalStates: ("completed" | "error")[] = ["completed", "error"]

for (const status of terminalStates)
  it.live(`repeated ${status} delivery does not create another pending tool`, () =>
    Effect.gen(function* () {
      const session = yield* ACPSession.Service
      yield* Effect.promise(async () => {
        const delivered: Update[] = []
        await using fixture = await harness(session, async (update) => {
          delivered.push(update)
        })
        await fixture.subscription.handle(event(part(status)))
        await fixture.subscription.handle(event(part(status)))
        expect(delivered.map((item) => item.update.sessionUpdate)).toEqual([
          "tool_call",
          "tool_call_update",
          "tool_call_update",
        ])
      })
    }),
  )

it.live("a live terminal event after replay does not create another pending tool", () =>
  Effect.gen(function* () {
    const session = yield* ACPSession.Service
    yield* Effect.promise(async () => {
      const delivered: Update[] = []
      await using fixture = await harness(session, async (update) => {
        delivered.push(update)
      })
      await fixture.subscription.replayMessage(message(part("completed")))
      await fixture.subscription.handle(event(part("completed")))
      expect(delivered.filter((item) => item.update.sessionUpdate === "tool_call")).toHaveLength(1)
    })
  }),
)

it.live("failed initial notification can be delivered before the next tool update", () =>
  Effect.gen(function* () {
    const session = yield* ACPSession.Service
    yield* Effect.promise(async () => {
      const delivered: Update[] = []
      const failure = { remaining: true }
      await using fixture = await harness(session, async (update) => {
        if (update.update.sessionUpdate === "tool_call" && failure.remaining) {
          failure.remaining = false
          throw new Error("controlled start delivery failure")
        }
        delivered.push(update)
      })
      expect(await fixture.subscription.handle(event(part("running"))).catch((error: unknown) => error)).toMatchObject({
        message: "controlled start delivery failure",
      })
      await fixture.subscription.handle(event(part("running")))
      expect(delivered.map((item) => item.update.sessionUpdate)).toEqual(["tool_call", "tool_call_update"])
    })
  }),
)

it.live("an undelivered shell snapshot is retained on the next identical event", () =>
  Effect.gen(function* () {
    const session = yield* ACPSession.Service
    yield* Effect.promise(async () => {
      const delivered: Update[] = []
      const failure = { remaining: true }
      await using fixture = await harness(session, async (update) => {
        if (update.update.sessionUpdate === "tool_call_update" && failure.remaining) {
          failure.remaining = false
          throw new Error("controlled snapshot delivery failure")
        }
        delivered.push(update)
      })
      expect(await fixture.subscription.handle(event(part("running"))).catch((error: unknown) => error)).toMatchObject({
        message: "controlled snapshot delivery failure",
      })
      await fixture.subscription.handle(event(part("running")))
      expect(delivered.at(-1)?.update).toMatchObject({
        content: [{ type: "content", content: { type: "text", text: "snapshot" } }],
      })
      await fixture.subscription.handle(event(part("running")))
      expect(delivered.at(-1)?.update).not.toHaveProperty("content")
    })
  }),
)

for (const status of terminalStates)
  it.live(`failed ${status} notification preserves the delivered start`, () =>
    Effect.gen(function* () {
      const session = yield* ACPSession.Service
      yield* Effect.promise(async () => {
        const delivered: Update[] = []
        const failure = { remaining: true }
        await using fixture = await harness(session, async (update) => {
          if (
            update.update.sessionUpdate === "tool_call_update" &&
            update.update.status !== "in_progress" &&
            failure.remaining
          ) {
            failure.remaining = false
            throw new Error("controlled terminal delivery failure")
          }
          delivered.push(update)
        })
        await fixture.subscription.handle(event(part("running")))
        expect(await fixture.subscription.handle(event(part(status))).catch((error: unknown) => error)).toMatchObject({
          message: "controlled terminal delivery failure",
        })
        await fixture.subscription.handle(event(part("running")))
        expect(delivered.at(-1)?.update).toMatchObject({ status: "in_progress" })
        await fixture.subscription.handle(event(part(status)))
        expect(delivered.filter((item) => item.update.sessionUpdate === "tool_call")).toHaveLength(1)
        expect(delivered.at(-1)?.update).toMatchObject({ status: status === "error" ? "failed" : "completed" })
      })
    }),
  )

it.live("replay and live delivery serialize one tool without blocking another tool or Session", () =>
  Effect.gen(function* () {
    const session = yield* ACPSession.Service
    yield* Effect.promise(async () => {
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const delivered: Update[] = []
      await using fixture = await harness(session, async (update) => {
        if (
          update.sessionId === "ses_delivery" &&
          update.update.sessionUpdate === "tool_call" &&
          update.update.toolCallId === "part_delivery"
        ) {
          entered.resolve()
          await release.promise
        }
        delivered.push(update)
      })
      const replay = fixture.subscription
        .replayMessage(message(part("running", "first")))
        .catch((error: unknown) => error)
      const work = [replay]
      try {
        await deliveredWithin(entered.promise)
        work.push(fixture.subscription.handle(event(part("running", "second"))).catch((error: unknown) => error))
        await deliveredWithin(
          fixture.subscription.handle(event(part("running", "other tool", "ses_delivery", "part_independent"))),
        )
        await deliveredWithin(fixture.subscription.handle(event(part("running", "other Session", "ses_independent"))))
        expect(
          delivered.filter(
            (item) =>
              item.sessionId === "ses_delivery" &&
              "toolCallId" in item.update &&
              item.update.toolCallId === "part_delivery",
          ),
        ).toEqual([])
      } finally {
        release.resolve()
        for (const outcome of await deliveredWithin(Promise.all(work))) expect(outcome).toBeUndefined()
      }
      expect(
        delivered
          .filter(
            (item) =>
              item.sessionId === "ses_delivery" &&
              "toolCallId" in item.update &&
              item.update.toolCallId === "part_delivery",
          )
          .map((item) => item.update.sessionUpdate),
      ).toEqual(["tool_call", "tool_call_update", "tool_call_update"])
      expect(delivered.at(-1)?.update).toMatchObject({
        content: [{ type: "content", content: { type: "text", text: "second" } }],
      })
    })
  }),
)

it.live("a queued live event retries an initial replay notification that failed", () =>
  Effect.gen(function* () {
    const session = yield* ACPSession.Service
    yield* Effect.promise(async () => {
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const failure = { remaining: true }
      const delivered: Update[] = []
      await using fixture = await harness(session, async (update) => {
        if (update.sessionId === "ses_delivery" && update.update.sessionUpdate === "tool_call" && failure.remaining) {
          failure.remaining = false
          entered.resolve()
          await release.promise
          throw new Error("controlled concurrent delivery failure")
        }
        delivered.push(update)
      })
      const replay = fixture.subscription.replayMessage(message(part("running"))).catch((error: unknown) => error)
      const work = [replay]
      try {
        await deliveredWithin(entered.promise)
        work.push(fixture.subscription.handle(event(part("running"))).catch((error: unknown) => error))
        await deliveredWithin(fixture.subscription.handle(event(part("running", "independent", "ses_independent"))))
      } finally {
        release.resolve()
        await deliveredWithin(Promise.all(work))
      }
      expect(await replay).toMatchObject({ message: "controlled concurrent delivery failure" })
      expect(await work[1]).toBeUndefined()
      expect(
        delivered.filter((item) => item.sessionId === "ses_delivery").map((item) => item.update.sessionUpdate),
      ).toEqual(["tool_call", "tool_call_update"])
    })
  }),
)

for (const disposition of ["stop", "close"] as const)
  it.live(`${disposition} drops queued tool notifications without restoring forgotten state`, () =>
    Effect.gen(function* () {
      const session = yield* ACPSession.Service
      yield* Effect.promise(async () => {
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const delivered: Update[] = []
        await using fixture = await harness(session, async (update) => {
          if (update.sessionId === "ses_delivery" && update.update.sessionUpdate === "tool_call") {
            entered.resolve()
            await release.promise
          }
          delivered.push(update)
        })
        const work = [fixture.subscription.handle(event(part("running", "first"))).catch((error: unknown) => error)]
        try {
          await deliveredWithin(entered.promise)
          work.push(fixture.subscription.handle(event(part("running", "second"))).catch((error: unknown) => error))
          await deliveredWithin(fixture.subscription.handle(event(part("running", "independent", "ses_independent"))))
          if (disposition === "stop") fixture.subscription.stop()
          if (disposition === "close") {
            await Effect.runPromise(session.remove("ses_delivery"))
            fixture.subscription.forgetSession("ses_delivery")
          }
        } finally {
          release.resolve()
          for (const outcome of await deliveredWithin(Promise.all(work))) expect(outcome).toBeUndefined()
        }
        await fixture.subscription.handle(event(part("completed")))
        expect(
          delivered.filter((item) => item.sessionId === "ses_delivery").map((item) => item.update.sessionUpdate),
        ).toEqual(["tool_call"])
        if (disposition === "close") {
          await Effect.runPromise(session.create({ id: "ses_delivery", cwd: process.cwd() }))
          await fixture.subscription.handle(event(part("completed")))
          expect(
            delivered.filter((item) => item.sessionId === "ses_delivery" && item.update.sessionUpdate === "tool_call"),
          ).toHaveLength(2)
        }
      })
    }),
  )

it.live("closing an ACP Session clears only its delivery markers and permits fresh replay", () =>
  Effect.gen(function* () {
    const session = yield* ACPSession.Service
    yield* Effect.promise(async () => {
      const { make } = await import("../../src/acp/service")
      const delivered: Update[] = []
      const notify = async (update: Update) => {
        delivered.push(update)
      }
      await using fixture = await harness(session, notify)
      const requests: string[] = []
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          const route = new URL(request.url).pathname
          requests.push(route)
          if (route === "/global/event")
            return new Response("data: {}\n\n", { headers: { "Content-Type": "text/event-stream" } })
          if (route === "/session/ses_delivery/abort") return Response.json(true)
          return new Response("unexpected fixture route", { status: 404 })
        },
      })
      const active: { subscription?: ACPEvent.Subscription } = {}
      try {
        const service = make({
          sdk: createOpencodeClient({ baseUrl: server.url.origin }),
          session: fixture.session,
          connection: { sessionUpdate: notify },
          eventSubscription: (subscription) => {
            active.subscription = subscription
          },
        })
        const subscription = active.subscription
        if (!subscription) throw new Error("ACP service did not create its subscription")
        await subscription.handle(event(part("completed")))
        await subscription.handle(event(part("completed", "independent", "ses_independent")))
        await Effect.runPromise(service.closeSession({ sessionId: "ses_delivery" }))
        expect(requests).toContain("/session/ses_delivery/abort")
        await Effect.runPromise(fixture.session.create({ id: "ses_delivery", cwd: process.cwd() }))
        await subscription.replayMessage(message(part("completed")))
        await subscription.handle(event(part("completed", "independent", "ses_independent")))
        expect(
          delivered.filter((item) => item.sessionId === "ses_delivery" && item.update.sessionUpdate === "tool_call"),
        ).toHaveLength(2)
        expect(
          delivered.filter((item) => item.sessionId === "ses_independent" && item.update.sessionUpdate === "tool_call"),
        ).toHaveLength(1)
      } finally {
        active.subscription?.stop()
        await server.stop(true)
      }
    })
  }),
)

it.live("Session and part IDs containing separators keep independent delivery markers", () =>
  Effect.gen(function* () {
    const session = yield* ACPSession.Service
    yield* Effect.promise(async () => {
      const delivered: Update[] = []
      await using fixture = await harness(session, async (update) => {
        delivered.push(update)
      })
      await Effect.runPromise(session.create({ id: "ses_a", cwd: process.cwd() }))
      await Effect.runPromise(session.create({ id: "ses_a:b", cwd: process.cwd() }))
      const first = part("running", "first", "ses_a", "b:part_c")
      const second = part("running", "second", "ses_a:b", "part_c")
      await fixture.subscription.handle(event(first))
      await fixture.subscription.handle(event(second))
      fixture.subscription.forgetSession("ses_a")
      await fixture.subscription.handle(event(second))
      expect(delivered.at(-1)?.update).not.toHaveProperty("content")
      await fixture.subscription.handle(event(first))
      expect(
        delivered.filter((item) => item.sessionId === "ses_a" && item.update.sessionUpdate === "tool_call"),
      ).toHaveLength(2)
      expect(
        delivered.filter((item) => item.sessionId === "ses_a:b" && item.update.sessionUpdate === "tool_call"),
      ).toHaveLength(1)
    })
  }),
)

for (const status of terminalStates)
  it.live(`a live ${status} update cannot regress when an older running snapshot is replayed`, () =>
    Effect.gen(function* () {
      const session = yield* ACPSession.Service
      yield* Effect.promise(async () => {
        const delivered: Update[] = []
        await using fixture = await harness(session, async (update) => {
          delivered.push(update)
        })
        const historical = message(part("running", "old snapshot"))
        await fixture.subscription.handle(event(part(status, "terminal")))
        await fixture.subscription.replayMessage(historical)
        expect(delivered.map((item) => item.update.sessionUpdate)).toEqual(["tool_call", "tool_call_update"])
        expect(delivered.at(-1)?.update).toMatchObject({ status: status === "error" ? "failed" : "completed" })
        await fixture.subscription.handle(event(part(status, "terminal metadata refreshed")))
        expect(delivered.at(-1)?.update).toMatchObject({
          content: [{ type: "content", content: { type: "text", text: "terminal metadata refreshed" } }],
        })
        await fixture.subscription.handle(event(part("running", "new attempt", "ses_delivery", "part_retry")))
        expect(delivered.at(-1)?.update).toMatchObject({ toolCallId: "part_retry", status: "in_progress" })
      })
    }),
  )
