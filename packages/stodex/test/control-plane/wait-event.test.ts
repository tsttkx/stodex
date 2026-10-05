import { expect } from "bun:test"
import { Effect, Layer, Result } from "effect"
import { GlobalBus } from "../../src/bus/global"
import { waitEvent } from "../../src/control-plane/util"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)

it.live("an abort before the lazy event wait starts preserves the abort reason", () =>
  Effect.gen(function* () {
    const controller = new AbortController()
    const reason = new Error("test cancellation")
    const listeners = GlobalBus.listenerCount("event")
    const wait = waitEvent({ timeout: 10000, signal: controller.signal, fn: () => false })
    controller.abort(reason)
    const result = yield* Effect.result(wait.pipe(Effect.timeout(500)))
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) expect(result.failure).toBe(reason)
    expect(GlobalBus.listenerCount("event")).toBe(listeners)
  }),
)
