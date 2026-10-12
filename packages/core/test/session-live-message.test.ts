import { expect } from "bun:test"
import { DateTime, Deferred, Effect, Fiber } from "effect"
import { ModelV2 } from "../src/model"
import { ProviderV2 } from "../src/provider"
import { SessionLiveMessage } from "../src/session/live-message"
import { SessionMessage } from "../src/session/message"
import { SessionSchema } from "../src/session/schema"
import { it } from "./lib/effect"

function assistant(text: string) {
  return SessionMessage.Assistant.make({
    type: "assistant",
    id: SessionMessage.ID.create(),
    agent: "general",
    model: { id: ModelV2.ID.make("fixture"), providerID: ProviderV2.ID.make("fixture") },
    content: [{ type: "text", id: "text", text }],
    time: { created: DateTime.makeUnsafe(0) },
  })
}

it.effect("active message reader identity cleanup preserves a replacement and isolates other sessions", () =>
  Effect.gen(function* () {
    const first = SessionSchema.ID.create()
    const second = SessionSchema.ID.create()
    const oldMessage = assistant("old")
    const newMessage = assistant("new")
    const peer = assistant("peer")
    const removeOld = SessionLiveMessage.register(first, () => Effect.succeed(oldMessage))
    const removeNew = SessionLiveMessage.register(first, (id) =>
      Effect.succeed(id === newMessage.id ? newMessage : undefined),
    )
    const removePeer = SessionLiveMessage.register(second, (id) => Effect.succeed(id === peer.id ? peer : undefined))
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        removeOld()
        removeNew()
        removePeer()
      }),
    )
    removeOld()
    expect(yield* SessionLiveMessage.read(first, newMessage.id)).toBe(newMessage)
    expect(yield* SessionLiveMessage.read(first, peer.id)).toBeUndefined()
    expect(yield* SessionLiveMessage.read(second, peer.id)).toBe(peer)
    removeNew()
    expect(yield* SessionLiveMessage.read(first, newMessage.id)).toBeUndefined()
    expect(yield* SessionLiveMessage.read(second, peer.id)).toBe(peer)
  }),
)

it.effect("a captured reader can finish after unregister without dropping its result or resurrecting its owner", () =>
  Effect.gen(function* () {
    const sessionID = SessionSchema.ID.create()
    const message = assistant("durable final")
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const remove = SessionLiveMessage.register(sessionID, () =>
      Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as(message)),
    )
    yield* Effect.addFinalizer(() => Effect.sync(remove))
    const reading = yield* SessionLiveMessage.read(sessionID, message.id).pipe(Effect.forkChild)
    yield* Deferred.await(entered)
    remove()
    expect(yield* SessionLiveMessage.read(sessionID, message.id)).toBeUndefined()
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(reading)).toBe(message)
    expect(yield* SessionLiveMessage.read(sessionID, message.id)).toBeUndefined()
  }),
)
