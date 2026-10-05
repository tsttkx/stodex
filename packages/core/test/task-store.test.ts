import { describe, expect } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { FSUtil } from "../src/fs-util"
import { Global } from "../src/global"
import { TaskStore } from "../src/task-store"
import { EventV2 } from "../src/event"
import { TaskList } from "@opencode-ai/schema/task-list"
import { testEffect } from "./lib/effect"
import { tmpdir } from "./fixture/tmpdir"

const it = testEffect(Layer.empty)

describe("Claude task store", () => {
  it.live("keeps concurrent dependency links symmetric and publishes only complete pairs", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.gen(function* () {
        const store = yield* TaskStore.Service
        const events = yield* EventV2.Service
        const tasks = yield* Effect.forEach(Array.from({ length: 9 }, (_, index) => index), (index) =>
          store.create({ listID: "links", subject: String(index), description: "dependency", status: "pending", blocks: [], blockedBy: [] }),
        )
        const snapshots: ReadonlyArray<TaskStore.Info>[] = []
        const unsubscribe = yield* events.listen((event) => event.type === TaskList.Updated.type
          ? store.list("links").pipe(Effect.map((current) => { snapshots.push(current) }))
          : Effect.void)
        yield* Effect.addFinalizer(() => unsubscribe)
        expect(yield* Effect.forEach(tasks.slice(1), (task) =>
          store.block({ listID: "links", from: tasks[0]!.id, to: task.id }),
        { concurrency: "unbounded" })).toEqual(Array(8).fill(true))
        expect((yield* store.get({ listID: "links", taskID: tasks[0]!.id }))?.blocks.toSorted()).toEqual(tasks.slice(1).map((task) => task.id).toSorted())
        expect(snapshots.length).toBe(8)
        for (const snapshot of snapshots) {
          for (const task of snapshot) {
            for (const blocked of task.blocks)
              expect(snapshot.find((item) => item.id === blocked)?.blockedBy).toContain(task.id)
            for (const blocker of task.blockedBy)
              expect(snapshot.find((item) => item.id === blocker)?.blocks).toContain(task.id)
          }
        }
        expect(yield* store.block({ listID: "links", from: tasks[0]!.id, to: "missing" })).toBe(false)
        expect(yield* store.block({ listID: "links", from: tasks[0]!.id, to: tasks[0]!.id })).toBe(false)
        expect(snapshots.length).toBe(8)
      }).pipe(Effect.provide(AppNodeBuilder.build(LayerNode.group([TaskStore.node, EventV2.node]), [
        [Global.node, Global.layerWith({ data: tmp.path, state: tmp.path })],
      ]))),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
    30_000,
  )

  it.live("clears only fully completed lists, publishes the reset, and preserves IDs under concurrent creation", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.gen(function* () {
        const store = yield* TaskStore.Service
        const events = yield* EventV2.Service
        const snapshots: ReadonlyArray<TaskStore.Info>[] = []
        const unsubscribe = yield* events.listen((event) => event.type === TaskList.Updated.type
          ? store.list((event.data as typeof TaskList.Updated.data.Type).listID).pipe(Effect.map((tasks) => { snapshots.push(tasks) }))
          : Effect.void)
        yield* Effect.addFinalizer(() => unsubscribe)
        expect(yield* store.clearCompleted("missing")).toBe(false)
        const first = yield* store.create({ listID: "session", subject: "Done", description: "Done", status: "completed", blocks: [], blockedBy: [] })
        const internal = yield* store.create({ listID: "session", subject: "Internal", description: "Internal", status: "pending", blocks: [], blockedBy: [], metadata: { _internal: true } })
        expect(yield* store.clearCompleted("session")).toBe(false)
        expect((yield* store.list("session")).map((task) => task.id)).toEqual([first.id, internal.id])
        yield* store.update({ listID: "session", taskID: internal.id, updates: { status: "completed" } })
        expect(yield* store.clearCompleted("session")).toBe(true)
        expect(yield* store.list("session")).toEqual([])
        expect(snapshots.at(-1)).toEqual([])
        expect(yield* store.clearCompleted("session")).toBe(false)
        const next = yield* store.create({ listID: "session", subject: "Next", description: "Next", status: "completed", blocks: [], blockedBy: [] })
        expect(next.id).toBe("3")
        const [, concurrent] = yield* Effect.all([
          store.clearCompleted("session"),
          store.create({ listID: "session", subject: "Do not lose", description: "New work", status: "pending", blocks: [], blockedBy: [] }),
        ], { concurrency: "unbounded" })
        expect(concurrent.id).toBe("4")
        expect(yield* store.get({ listID: "session", taskID: concurrent.id })).toMatchObject({ id: "4", subject: "Do not lose", status: "pending" })
        expect(yield* store.clearCompleted("session")).toBe(false)
      }).pipe(Effect.provide(AppNodeBuilder.build(LayerNode.group([TaskStore.node, FSUtil.node, EventV2.node]), [
        [Global.node, Global.layerWith({ data: tmp.path })],
      ]))),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  it.live("persists tasks, maintains bidirectional blockers, merges metadata, and never reuses IDs", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        const layer = AppNodeBuilder.build(LayerNode.group([TaskStore.node, FSUtil.node, EventV2.node]), [
          [Global.node, Global.layerWith({ data: tmp.path })],
        ])
        return Effect.gen(function* () {
          const store = yield* TaskStore.Service
          expect(TaskStore.Info).toBe(TaskList.Task)
          expect(Schema.encodeSync(TaskList.Task)({ id: "1", subject: "one", description: "one", status: "pending", blocks: [], blockedBy: [], owner: undefined })).not.toHaveProperty("owner")
          const events = yield* EventV2.Service
          const snapshots: ReadonlyArray<TaskStore.Info>[] = []
          const unsubscribe = yield* events.listen((event) => event.type === TaskList.Updated.type
            ? store.list((event.data as typeof TaskList.Updated.data.Type).listID).pipe(Effect.map((tasks) => { snapshots.push(tasks) }))
            : Effect.void)
          yield* Effect.addFinalizer(() => unsubscribe)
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
          expect(snapshots.map((tasks) => tasks.length)).toEqual([1, 2, 2, 2, 1, 2])
          expect(snapshots.at(-1)?.map((task) => task.id)).toEqual(["2", "3"])
          yield* store.removeList("session")
          expect(snapshots.at(-1)).toEqual([])
        }).pipe(Effect.provide(layer))
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )
})
