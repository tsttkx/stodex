import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { Deferred, Effect, Fiber, Layer, Stream } from "effect"
import { LLMClient, LLMEvent, LLMResponse, Model } from "@opencode-ai/llm"
import { route } from "@opencode-ai/llm/protocols/openai-chat"
import { AgentV2 } from "../src/agent"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNodePlatform } from "../src/effect/app-node-platform"
import { Global } from "../src/global"
import { AbsolutePath } from "../src/schema"
import { SessionV2 } from "../src/session"
import { SessionExecution } from "../src/session/execution"
import { SessionExecutionLocal } from "../src/session/execution/local"
import { SessionRunnerModel } from "../src/session/runner/model"
import { Snapshot } from "../src/snapshot"
import { SystemContextBuiltIns } from "../src/system-context/builtins"
import { tmpdir } from "./fixture/tmpdir"

test("closing a Session cancels its real memory fork without waiting for another Session in the same Location", async () => {
  await using temp = await tmpdir()
  const config = path.join(temp.path, "config")
  await mkdir(config)
  await Bun.write(
    path.join(config, "stodex.json"),
    JSON.stringify({ autoMemoryEnabled: true, autoDreamEnabled: false }),
  )
  const gates = ["FIRST_PARENT", "SECOND_PARENT"].map((marker) => ({
    marker,
    started: Deferred.makeUnsafe<void>(),
    release: Deferred.makeUnsafe<void>(),
    ended: 0,
    calls: 0,
  }))
  const answer = [
    LLMEvent.stepStart({ index: 0 }),
    LLMEvent.textStart({ id: "answer" }),
    LLMEvent.textDelta({ id: "answer", text: "Completed the requested task." }),
    LLMEvent.textEnd({ id: "answer" }),
    LLMEvent.stepFinish({ index: 0, reason: "stop" }),
    LLMEvent.finish({ reason: "stop" }),
  ]
  const model = Model.make({ id: "maintenance-test", provider: "controlled", route })
  const providerCalls: string[] = []
  await Effect.gen(function* () {
    const sessions = yield* SessionV2.Service
    const parents = yield* Effect.forEach(gates, (gate) =>
      Effect.gen(function* () {
        const session = yield* sessions.create({
          agent: AgentV2.ID.make("build"),
          location: { directory: AbsolutePath.make(temp.path) },
        })
        yield* sessions.prompt({ sessionID: session.id, prompt: { text: gate.marker } })
        yield* Deferred.await(gate.started)
        return session
      }),
    )
    const untouched = yield* sessions.create({
      location: { directory: AbsolutePath.make(path.join(temp.path, "does-not-exist")) },
    })
    yield* sessions.interrupt(untouched.id).pipe(Effect.timeout("5 seconds"))
    yield* sessions.wait(untouched.id).pipe(Effect.timeout("5 seconds"))
    expect(gates.map((gate) => gate.ended)).toEqual([0, 0])
    yield* sessions.closeRuntime(parents[0]!.id, { force: true }).pipe(Effect.timeout("5 seconds"))
    expect(gates.map((gate) => gate.ended)).toEqual([1, 0])
    const waiting = Deferred.makeUnsafe<void>()
    const wait = yield* sessions
      .wait(parents[1]!.id)
      .pipe(Effect.ensuring(Deferred.succeed(waiting, undefined)), Effect.forkScoped)
    yield* Effect.yieldNow
    expect(yield* Deferred.isDone(waiting)).toBe(false)
    yield* Deferred.succeed(gates[1]!.release, undefined)
    yield* Fiber.join(wait)
    expect(gates.map((gate) => gate.ended)).toEqual([1, 1])
    // Cancellation must reset extraction state so explicitly continuing this Session works.
    yield* Deferred.succeed(gates[0]!.release, undefined)
    yield* sessions.openRuntime(parents[0]!.id)
    yield* sessions.prompt({ sessionID: parents[0]!.id, prompt: { text: "FIRST_PARENT explicitly continues" } })
    yield* sessions.resume(parents[0]!.id)
    yield* sessions.wait(parents[0]!.id)
    expect(providerCalls.filter((source) => source === "repl_main_thread")).toHaveLength(3)
    expect(gates.map((gate) => gate.calls)).toEqual([2, 1])
    expect(gates.map((gate) => gate.ended)).toEqual([2, 1])
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(SessionV2.node, [
        [Global.node, Global.layerWith({ config, data: path.join(temp.path, "data") })],
        [
          LayerNodePlatform.llmClient,
          Layer.succeed(
            LLMClient.Service,
            LLMClient.Service.of({
              prepare: () => Effect.die("Controlled provider"),
              generate: () => Effect.succeed(LLMResponse.fromEvents(answer)!),
              stream: (request) =>
                Stream.unwrap(
                  Effect.gen(function* () {
                    providerCalls.push(request.querySource ?? "unknown")
                    if (request.querySource !== "extract_memories") return Stream.fromIterable(answer)
                    const text = JSON.stringify(request.messages)
                    const gate = gates.find((gate) => text.includes(gate.marker))
                    if (!gate) return yield* Effect.die("Memory fork lost parent context")
                    gate.calls++
                    yield* Deferred.succeed(gate.started, undefined)
                    yield* Deferred.await(gate.release).pipe(
                      Effect.ensuring(
                        Effect.sync(() => {
                          gate.ended++
                        }),
                      ),
                    )
                    return Stream.fromIterable(answer)
                  }),
                ),
            }),
          ),
        ],
        [
          SessionRunnerModel.node,
          SessionRunnerModel.layerWith(
            () => Effect.succeed(model),
            undefined,
            () => [],
          ),
        ],
        [SessionExecution.node, SessionExecutionLocal.node],
        [Snapshot.node, Snapshot.noopLayer],
        [SystemContextBuiltIns.node, Layer.empty],
      ]),
    ),
    Effect.scoped,
    Effect.timeout("45 seconds"),
    Effect.runPromise,
  )
}, 60_000)
