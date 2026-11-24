import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Result } from "effect"
import { NativeDirectoryPicker } from "../../src/server/native-directory-picker"
import { testEffect } from "../lib/effect"

const local = { remoteAddress: "127.0.0.1", host: "127.0.0.1:43566", origin: "http://127.0.0.1:43568" }

test("system picker accepts local preview, same-origin and IPv6 requests", () => {
  expect(NativeDirectoryPicker.localPickerRequest(local)).toBe(true)
  expect(NativeDirectoryPicker.localPickerRequest({ ...local, origin: "http://127.0.0.1:43566" })).toBe(true)
  expect(
    NativeDirectoryPicker.localPickerRequest({ remoteAddress: "::1", host: "[::1]:4096", origin: "http://[::1]:4096" }),
  ).toBe(true)
  expect(NativeDirectoryPicker.localPickerRequest({ ...local, remoteAddress: "::ffff:127.0.0.1" })).toBe(true)
  expect(NativeDirectoryPicker.localPickerRequest({ ...local, origin: "oc://renderer" })).toBe(true)
})

for (const input of [
  { remoteAddress: "192.168.1.20" },
  { host: "localhost.evil.test:4096" },
  { forwardedFor: "203.0.113.4" },
  { origin: "oc://renderer.evil.test" },
  { origin: "oc://renderer/path" },
])
  test(`desktop origin keeps local transport restrictions ${JSON.stringify(input)}`, () => {
    expect(NativeDirectoryPicker.localPickerRequest({ ...local, origin: "oc://renderer", ...input })).toBe(false)
  })

for (const input of [
  { remoteAddress: "192.168.1.20" },
  { remoteAddress: undefined },
  { host: "0.0.0.0:4096" },
  { origin: "http://192.168.1.20:43568" },
  { origin: "https://app.opencode.ai" },
  { origin: "http://localhost.evil.test" },
  { origin: "null" },
  { origin: undefined },
  { origin: "file:///C:/index.html" },
  { origin: "http://localhost/path" },
  { forwardedFor: "203.0.113.4" },
  { forwardedFor: "127.0.0.1, 203.0.113.4" },
])
  test(`system picker denies non-local request ${JSON.stringify(input)}`, () => {
    expect(
      NativeDirectoryPicker.localPickerRequest({ ...local, ...input }, { cors: ["https://app.opencode.ai"] }),
    ).toBe(false)
  })

const it = testEffect(Layer.empty)

it.live("duplicate requests share one dialog and cancellation allows opening again", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const completed = yield* Deferred.make<readonly string[] | null>()
    const opened: NativeDirectoryPicker.Input[] = []
    const picker = NativeDirectoryPicker.make(true, (input) =>
      Effect.gen(function* () {
        opened.push(input)
        yield* Deferred.succeed(started, undefined)
        return yield* Deferred.await(completed)
      }),
    )
    const input = { title: '选择目录 $(not-a-command) "project"', start: "D:\\空目录 Project", multiple: false }
    const first = yield* picker.pick(input).pipe(Effect.forkChild)
    yield* Deferred.await(started)
    const second = yield* picker.pick({ ...input }).pipe(Effect.forkChild)
    // Let the second request enter the shared operation before closing its dialog.
    yield* Effect.yieldNow
    const conflict = yield* picker.pick({ ...input, start: "D:\\different" }).pipe(Effect.result)
    expect(Result.isFailure(conflict) && conflict.failure.reason).toBe("busy")
    yield* Deferred.succeed(completed, null)
    expect(yield* Fiber.join(first)).toBeNull()
    expect(yield* Fiber.join(second)).toBeNull()
    expect(opened).toEqual([input])
    expect(yield* picker.pick(input)).toBeNull()
    expect(opened).toEqual([input, input])
  }),
)

it.live("selected absolute paths and failures are not cached after the dialog closes", () =>
  Effect.gen(function* () {
    const opened: NativeDirectoryPicker.Input[] = []
    const picker = NativeDirectoryPicker.make(true, (input) =>
      Effect.suspend(() => {
        opened.push(input)
        return opened.length === 1
          ? Effect.fail(new NativeDirectoryPicker.PickerError({ reason: "failed", message: "shell unavailable" }))
          : Effect.succeed(["D:\\空目录 Project", "C:\\"])
      }),
    )
    expect(Result.isFailure(yield* picker.pick({}).pipe(Effect.result))).toBe(true)
    expect(yield* picker.pick({ multiple: true })).toEqual(["D:\\空目录 Project", "C:\\"])
    expect(opened).toEqual([{}, { multiple: true }])
  }),
)

it.live("unsupported hosts never launch a native process", () =>
  Effect.gen(function* () {
    const picker = NativeDirectoryPicker.make(false, () => Effect.die("must not launch"))
    const result = yield* picker.pick({}).pipe(Effect.result)
    expect(Result.isFailure(result) && result.failure.reason).toBe("unavailable")
  }),
)

it.live("interrupting the requesting browser releases the pending native picker", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const closed = yield* Deferred.make<void>()
    const opened: number[] = []
    const picker = NativeDirectoryPicker.make(true, () =>
      Effect.gen(function* () {
        opened.push(opened.length)
        if (opened.length > 1) return ["D:\\next"]
        yield* Deferred.succeed(started, undefined)
        return yield* Effect.never
      }).pipe(Effect.ensuring(Deferred.succeed(closed, undefined))),
    )
    const request = yield* picker.pick({}).pipe(Effect.forkChild)
    yield* Deferred.await(started)
    yield* Fiber.interrupt(request)
    yield* Deferred.await(closed)
    expect(yield* picker.pick({})).toEqual(["D:\\next"])
    expect(opened.length).toBe(2)
  }),
)
