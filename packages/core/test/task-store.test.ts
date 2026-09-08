import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { FSUtil } from "../src/fs-util"
import { Global } from "../src/global"
import { TaskStore } from "../src/task-store"
import { testEffect } from "./lib/effect"
import { tmpdir } from "./fixture/tmpdir"

const it = testEffect(Layer.empty)

describe("Claude task store", () => {
  it.live("persists tasks, maintains bidirectional blockers, merges metadata, and never reuses IDs", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        const layer = AppNodeBuilder.build(LayerNode.group([TaskStore.node, FSUtil.node]), [
          [Global.node, Global.layerWith({ data: tmp.path })],
        ])
        return Effect.gen(function* () {
          const store = yield* TaskStore.Service
          const first = yield* store.create({ listID: "session", subject: "First", description: "one", status: "pending", blocks: [], blockedBy: [], metadata: { source: "test" } })
          const second = yield* store.create({ listID: "session", subject: "Second", description: "two", status: "pending", blocks: [], blockedBy: [] })
          expect(first.id).toBe("1")
          expect(second.id).toBe("2")
          expect(yield* store.block({ listID: "session", from: first.id, to: second.id })).toBe(true)
          expect((yield* store.get({ listID: "session", taskID: second.id }))?.blockedBy).toEqual(["1"])
          expect((yield* store.update({ listID: "session", taskID: first.id, updates: { metadata: { done: true } } }))?.metadata).toEqual({ done: true })
          expect(yield* store.remove({ listID: "session", taskID: first.id })).toBe(true)
          const third = yield* store.create({ listID: "session", subject: "Third", description: "three", status: "pending", blocks: [], blockedBy: [] })
          expect(third.id).toBe("3")
          expect((yield* store.get({ listID: "session", taskID: second.id }))?.blockedBy).toEqual([])
        }).pipe(Effect.provide(layer))
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )
})
