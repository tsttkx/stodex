import { expect } from "bun:test"
import path from "node:path"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { Effect, Result } from "effect"
import { Auth } from "../../src/auth"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Auth.node, FSUtil.node])))

const prepare = Effect.gen(function* () {
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const prior = process.env.OPENCODE_AUTH_CONTENT
      delete process.env.OPENCODE_AUTH_CONTENT
      return prior
    }),
    (prior) =>
      Effect.sync(() => {
        if (prior === undefined) delete process.env.OPENCODE_AUTH_CONTENT
        else process.env.OPENCODE_AUTH_CONTENT = prior
      }),
  )
  const fs = yield* FSUtil.Service
  const file = path.join(Global.Path.data, "auth.json")
  yield* Effect.acquireRelease(fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined)), (prior) =>
    (prior === undefined ? fs.remove(file, { force: true }) : fs.writeFileString(file, prior)).pipe(Effect.orDie),
  )
  yield* fs.writeJson(file, {})
  return yield* Auth.Service
})

it.live("concurrent provider logins retain every credential", () =>
  Effect.gen(function* () {
    const auth = yield* prepare
    const names = Array.from({ length: 16 }, (_, index) => `provider-${index}`)
    yield* Effect.forEach(names, (name) => auth.set(name, { type: "api", key: name }), { concurrency: "unbounded" })
    const saved = yield* auth.all()
    expect(Object.keys(saved).sort()).toEqual(names.sort())
    names.forEach((name) => expect(saved[name]).toMatchObject({ type: "api", key: name }))
  }),
)

it.live("inherited object properties are not provider credentials", () =>
  Effect.gen(function* () {
    const auth = yield* prepare
    for (const name of ["constructor", "toString", "__proto__"]) {
      expect(yield* auth.get(name)).toBeUndefined()
    }
  }),
)

it.live("environment credentials use the same schema validation as disk credentials", () =>
  Effect.gen(function* () {
    const auth = yield* prepare
    process.env.OPENCODE_AUTH_CONTENT = JSON.stringify({
      valid: { type: "api", key: "test-only-key" },
      invalid: { type: "api", key: 42 },
    })
    expect(yield* auth.all()).toEqual({ valid: { type: "api", key: "test-only-key" } })
  }),
)

it.live("concurrent logout and login retain unrelated credentials", () =>
  Effect.gen(function* () {
    const auth = yield* prepare
    yield* auth.set("existing", { type: "api", key: "existing" })
    yield* auth.set("removed", { type: "api", key: "removed" })
    yield* Effect.all([auth.remove("removed"), auth.set("added", { type: "api", key: "added" })], {
      concurrency: "unbounded",
    })
    expect(yield* auth.all()).toEqual({
      existing: { type: "api", key: "existing" },
      added: { type: "api", key: "added" },
    })
  }),
)

it.live("provider names that match prototype properties round-trip independently", () =>
  Effect.gen(function* () {
    const auth = yield* prepare
    for (const name of ["constructor", "toString", "__proto__"]) {
      yield* auth.set(name, { type: "api", key: name })
      expect(yield* auth.get(name)).toMatchObject({ type: "api", key: name })
      yield* auth.remove(name)
      expect(yield* auth.get(name)).toBeUndefined()
    }
  }),
)

it.live("a malformed credential file is preserved when login or logout fails", () =>
  Effect.gen(function* () {
    const auth = yield* prepare
    const fs = yield* FSUtil.Service
    const file = path.join(Global.Path.data, "auth.json")
    const damaged = '{"existing":{"type":"api","key":"test-only-key"}'
    yield* fs.writeFileString(file, damaged)
    for (const operation of [auth.set("new", { type: "api", key: "new" }), auth.remove("existing")]) {
      const result = yield* Effect.result(operation)
      expect(Result.isFailure(result)).toBe(true)
      expect(yield* fs.readFileString(file)).toBe(damaged)
    }
  }),
)
