import { NodeServices } from "@effect/platform-node"
import { expect } from "bun:test"
import { Effect } from "effect"
import path from "node:path"
import { NativeFileActions } from "../../src/server/native-file-actions"
import { tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(NodeServices.layer)

it.live("file actions retain the explicit action and pass literal canonical paths to the launcher", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped({ git: false })
    const file = path.join(directory, "中文 空格 $(literal) 文件.html")
    yield* Effect.promise(() => Bun.write(file, "<h1>Native file</h1>"))
    const opened: { target: string; action: "open" | "reveal" }[] = []
    const actions = NativeFileActions.make(async (target, action) => {
      opened.push({ target, action })
    })
    yield* actions.open({ path: file, action: "open" })
    yield* actions.open({ path: file, action: "reveal" })
    expect(opened).toEqual([
      { target: file, action: "open" },
      { target: directory, action: "reveal" },
    ])
  }),
)

it.live("invalid and missing paths never reach the operating-system launcher", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped({ git: false })
    const opened: string[] = []
    const actions = NativeFileActions.make(async (target) => {
      opened.push(target)
    })
    for (const [file, reason] of [
      ["relative.txt", "invalid"],
      [`${directory}\0`, "invalid"],
      [path.join(directory, "missing.txt"), "missing"],
    ] as const) {
      const error = yield* actions.open({ path: file, action: "reveal" }).pipe(Effect.flip)
      expect(error.reason).toBe(reason)
    }
    expect(opened).toEqual([])
  }),
)

it.live("a failed native launch remains a typed failure", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped({ git: false })
    const actions = NativeFileActions.make(async () => {
      throw new Error("Explorer could not start")
    })
    const error = yield* actions.open({ path: directory, action: "reveal" }).pipe(Effect.flip)
    expect(error.reason).toBe("failed")
    expect(error.message).toBe("Explorer could not start")
  }),
)
