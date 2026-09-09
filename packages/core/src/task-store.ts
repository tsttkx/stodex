export * as TaskStore from "./task-store"

import path from "node:path"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { Global } from "./global"
import { FSUtil } from "./fs-util"
import { makeGlobalNode } from "./effect/app-node"
import { EffectFlock } from "./util/effect-flock"
import { TaskList } from "@opencode-ai/schema/task-list"
import { EventV2 } from "./event"

export const Status = TaskList.Status
export type Status = typeof Status.Type

export const Info = TaskList.Task
export type Info = typeof Info.Type

export function listID(sessionID: string) {
  return process.env.CLAUDE_CODE_TASK_LIST_ID ?? sessionID
}

export interface Interface {
  readonly create: (input: Omit<Info, "id"> & { readonly listID: string }) => Effect.Effect<Info>
  readonly get: (input: { readonly listID: string; readonly taskID: string }) => Effect.Effect<Info | undefined>
  readonly list: (listID: string) => Effect.Effect<ReadonlyArray<Info>>
  readonly update: (input: {
    readonly listID: string
    readonly taskID: string
    readonly updates: Partial<Omit<Info, "id">>
  }) => Effect.Effect<Info | undefined>
  readonly remove: (input: { readonly listID: string; readonly taskID: string }) => Effect.Effect<boolean>
  readonly removeList: (listID: string) => Effect.Effect<boolean>
  readonly clearCompleted: (listID: string) => Effect.Effect<boolean>
  readonly block: (input: { readonly listID: string; readonly from: string; readonly to: string }) => Effect.Effect<boolean>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/TaskStore") {}

const sanitize = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "-")
const taskDirectory = (root: string, listID: string) => path.join(root, "tasks", sanitize(listID))
const taskPath = (root: string, listID: string, taskID: string) => path.join(taskDirectory(root, listID), `${sanitize(taskID)}.json`)
const highWaterPath = (root: string, listID: string) => path.join(taskDirectory(root, listID), ".next-id")

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const flock = yield* EffectFlock.Service
    const events = yield* EventV2.Service
    const withListLock = <A>(listID: string, effect: Effect.Effect<A>) =>
      flock.withLock(effect, `task-list:${sanitize(listID)}`).pipe(Effect.orDie)

    const readRaw = Effect.fn("TaskStore.read")(function* (listID: string, taskID: string) {
      const raw = yield* fs.readJson(taskPath(global.data, listID, taskID)).pipe(Effect.option)
      if (Option.isNone(raw)) return
      const decoded = yield* Schema.decodeUnknownEffect(Info)(raw.value).pipe(Effect.option)
      return Option.isSome(decoded) ? decoded.value : undefined
    })

    const readHighWater = Effect.fn("TaskStore.readHighWater")(function* (listID: string) {
      const raw = yield* fs.readJson(highWaterPath(global.data, listID)).pipe(Effect.option)
      if (Option.isNone(raw) || typeof raw.value !== "number" || !Number.isSafeInteger(raw.value)) return 0
      return raw.value
    })

    const list: Interface["list"] = Effect.fn("TaskStore.list")(function* (listID) {
      const entries = yield* fs.readDirectoryEntries(taskDirectory(global.data, listID)).pipe(Effect.catch(() => Effect.succeed([])))
      const values = yield* Effect.forEach(
        entries.filter((entry) => entry.type === "file" && entry.name.endsWith(".json")),
        (entry) => readRaw(listID, entry.name.slice(0, -5)),
      )
      return values.flatMap((value) => (value ? [value] : [])).toSorted((left, right) => Number(left.id) - Number(right.id))
    })

    const create: Interface["create"] = Effect.fn("TaskStore.create")(function* (input) {
      return yield* withListLock(input.listID,
        Effect.gen(function* () {
          const current = yield* list(input.listID)
          const highest = Math.max(
            yield* readHighWater(input.listID),
            current.reduce((value, task) => Math.max(value, Number(task.id) || 0), 0),
          )
          const task: Info = { ...input, id: String(highest + 1) }
          yield* fs.writeWithDirs(taskPath(global.data, input.listID, task.id), JSON.stringify(task, null, 2)).pipe(Effect.orDie)
          yield* fs.writeWithDirs(highWaterPath(global.data, input.listID), JSON.stringify(highest + 1)).pipe(Effect.orDie)
          yield* events.publish(TaskList.Updated, { listID: input.listID })
          return task
        }),
      )
    })

    const update: Interface["update"] = Effect.fn("TaskStore.update")(function* (input) {
      return yield* withListLock(input.listID,
        Effect.gen(function* () {
          const current = yield* readRaw(input.listID, input.taskID)
          if (!current) return
          const next = { ...current, ...input.updates, id: current.id }
          yield* fs.writeWithDirs(taskPath(global.data, input.listID, input.taskID), JSON.stringify(next, null, 2)).pipe(Effect.orDie)
          yield* events.publish(TaskList.Updated, { listID: input.listID })
          return next
        }),
      )
    })

    const remove: Interface["remove"] = Effect.fn("TaskStore.remove")(function* (input) {
      return yield* withListLock(input.listID,
        Effect.gen(function* () {
          const current = yield* readRaw(input.listID, input.taskID)
          if (!current) return false
          yield* fs.remove(taskPath(global.data, input.listID, input.taskID)).pipe(Effect.orDie)
          const tasks = yield* list(input.listID)
          yield* Effect.forEach(tasks, (task) => {
            const next = {
              ...task,
              blocks: task.blocks.filter((id) => id !== input.taskID),
              blockedBy: task.blockedBy.filter((id) => id !== input.taskID),
            }
            if (next.blocks.length === task.blocks.length && next.blockedBy.length === task.blockedBy.length) return Effect.void
            return fs.writeWithDirs(taskPath(global.data, input.listID, task.id), JSON.stringify(next, null, 2)).pipe(Effect.orDie)
          }, { discard: true })
          yield* events.publish(TaskList.Updated, { listID: input.listID })
          return true
        }),
      )
    })

    const removeList: Interface["removeList"] = Effect.fn("TaskStore.removeList")(function* (listID) {
      return yield* withListLock(
        listID,
        fs.remove(taskDirectory(global.data, listID), { recursive: true }).pipe(
          Effect.as(true),
          Effect.tap(() => events.publish(TaskList.Updated, { listID })),
          Effect.catch(() => Effect.succeed(false)),
        ),
      )
    })

    // Claude's resetTaskList preserves the high-water mark. Recheck completion
    // under the same lock so a task created during the UI's delay is never lost.
    const clearCompleted: Interface["clearCompleted"] = (listID) => withListLock(listID,
      Effect.gen(function* () {
        const current = yield* list(listID)
        if (current.length === 0 || current.some((task) => task.status !== "completed")) return false
        const highest = current.reduce((value, task) => Math.max(value, Number(task.id) || 0), yield* readHighWater(listID))
        yield* fs.writeWithDirs(highWaterPath(global.data, listID), JSON.stringify(highest)).pipe(Effect.orDie)
        yield* Effect.forEach(current, (task) => fs.remove(taskPath(global.data, listID, task.id)).pipe(Effect.orDie), { discard: true })
        yield* events.publish(TaskList.Updated, { listID })
        return true
      }),
    )

    const block: Interface["block"] = Effect.fn("TaskStore.block")(function* (input) {
      const from = yield* readRaw(input.listID, input.from)
      const to = yield* readRaw(input.listID, input.to)
      if (!from || !to) return false
      yield* update({ listID: input.listID, taskID: from.id, updates: { blocks: [...new Set([...from.blocks, to.id])] } })
      yield* update({ listID: input.listID, taskID: to.id, updates: { blockedBy: [...new Set([...to.blockedBy, from.id])] } })
      return true
    })

    const get: Interface["get"] = (input) => readRaw(input.listID, input.taskID)
    return Service.of({ create, get, list, update, remove, removeList, clearCompleted, block })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Global.node, FSUtil.node, EffectFlock.node, EventV2.node] })
