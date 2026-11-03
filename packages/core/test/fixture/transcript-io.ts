import path from "node:path"
import { counts, injection, release, started } from "./transcript-observed-fs"

const root = process.argv[2]!
// A fresh Bun process for each invocation. Observe only the transcript service's handles.
Bun.plugin({ name: "transcript-file-operations", setup(build) {
  build.onLoad({ filter: /[\\/]src[\\/]session[\\/]transcript\.ts$/ }, async (args) => {
    const source = await Bun.file(process.argv[4] ?? args.path).text()
    if (source.split('"node:fs/promises"').length !== 2) throw new Error("Transcript filesystem import changed")
    return { loader: "ts", contents: source.replace('"node:fs/promises"', '"../../test/fixture/transcript-observed-fs"') }
  })
} })

const { Database } = await import("../../src/database/database")
const { AppNodeBuilder } = await import("../../src/effect/app-node-builder")
const { LayerNode } = await import("../../src/effect/layer-node")
const { EventV2 } = await import("../../src/event")
const { Global } = await import("../../src/global")
const { SessionEvent } = await import("../../src/session/event")
const { SessionMessage } = await import("../../src/session/message")
const { SessionSchema } = await import("../../src/session/schema")
const { SessionTranscript } = await import("../../src/session/transcript")
const { Cause, DateTime, Effect, Exit, Fiber, Option, Tracer } = await import("effect")
const id = SessionSchema.ID.make("ses_transcript_io")
const layer = AppNodeBuilder.build(LayerNode.group([EventV2.node, SessionTranscript.node]), [
  [Database.node, Database.layerFromPath(path.join(root, "events.sqlite"))],
  [Global.node, Global.layerWith({ data: root })],
])

const output = await Effect.runPromise(Effect.gen(function* () {
  const tracer = yield* Effect.tracer
  const events = yield* EventV2.Service
  const transcripts = yield* SessionTranscript.Service
  const phases: Record<string, typeof counts> = {}
  const mark = (name: string) => {
    phases[name] = { ...counts }
    for (const key of Object.keys(counts) as (keyof typeof counts)[]) counts[key] = 0
  }
  const sync = () => transcripts.path(id)
  const durable = SessionEvent.Synthetic.durable
  if (!durable) throw new Error("Transcript fixture requires durable synthetic events")
  const replay = (seq: number, text: string) => events.replay({
    id: EventV2.ID.create(), type: EventV2.versionedType(SessionEvent.Synthetic.type, durable.version),
    seq, aggregateID: id, data: { sessionID: id, messageID: SessionMessage.ID.create(), timestamp: 0, text },
  })
  return yield* Effect.gen(function* () {
    if (process.argv[3] === "restart") {
      const target = yield* sync()
      mark("restart")
      return { phases, target }
    }
    yield* replay(0, "seed")
    const target = yield* sync()
    mark("first")
    yield* sync()
    mark("caughtUp")
    yield* events.publish(SessionEvent.Synthetic, {
      sessionID: id, messageID: SessionMessage.ID.create(), timestamp: yield* DateTime.now, text: "live",
    })
    mark("listener")
    const prefix = yield* Effect.promise(() => Bun.file(target).text())
    yield* replay(2, "partial")
    injection.next = "partial"
    const partial = yield* Effect.exit(sync())
    mark("partial")
    const partialBytes = (yield* Effect.promise(() => Bun.file(target).text())).slice(prefix.length)
    yield* sync()
    mark("partialRecovery")
    const recovered = yield* Effect.promise(() => Bun.file(target).text())
    yield* replay(3, "interrupted")
    injection.next = "interrupt"
    const pending = yield* sync().pipe(Effect.forkScoped)
    yield* Effect.promise(() => started.promise)
    yield* Fiber.interrupt(pending)
    const cancelled = yield* Fiber.await(pending)
    release.resolve()
    mark("cancelled")
    const interruptedBytes = (yield* Effect.promise(() => Bun.file(target).text())).slice(recovered.length)
    yield* sync()
    mark("cancelRecovery")
    const result = yield* Effect.promise(() => Bun.file(target).text())
    return {
      phases, target, prefix, recovered, result, partialBytes, interruptedBytes,
      partialFailed: Exit.isFailure(partial),
      interrupted: Exit.isFailure(cancelled) && Cause.hasInterruptsOnly(cancelled.cause),
    }
  }).pipe(Effect.withTracer(Tracer.make({ span(options) {
    const parent = Option.getOrUndefined(options.parent)
    if (options.name === "sql.execute" && parent?._tag === "Span" && parent.name === "SessionTranscript.sync") counts.queries++
    return tracer.span(options)
  } })), Effect.withTracerEnabled(true))
}).pipe(Effect.scoped, Effect.provide(layer)))
console.log(JSON.stringify(output))
