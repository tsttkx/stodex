export * as TaskStore from "./task-store"

import path from "node:path"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { eq } from "drizzle-orm"
import { Database } from "./database/database"
import { Global } from "./global"
import { FSUtil } from "./fs-util"
import { makeGlobalNode } from "./effect/app-node"
import { EffectFlock } from "./util/effect-flock"
import { TaskList } from "@stodex-ai/schema/task-list"
import { EventV2 } from "./event"
import { TeamStore } from "./team-store"
import { SessionSchema } from "./session/schema"
import { SessionTable } from "./session/sql"

export const Status = TaskList.Status
export type Status = typeof Status.Type

export const Info = TaskList.Task
export type Info = typeof Info.Type

export function listID(sessionID: string, teamName?: string) {
  return process.env.CLAUDE_CODE_TASK_LIST_ID ?? teamName ?? sessionID
}

export function sessionListID(sessionID: string, metadata: Readonly<Record<string, unknown>> | null | undefined, team?: TeamStore.Info) {
  if (metadata?.staticWorkflow !== undefined || metadata?.dynamicWorkflow !== undefined) return listID(sessionID)
  const binding = TeamStore.taskBinding(metadata)
  return listID(sessionID, binding && (!team || binding.teamName === team.name) ? binding.listID : team?.name)
}

export interface Interface {
  readonly forSession: (sessionID: string) => Effect.Effect<{ readonly listID: string; readonly team?: TeamStore.Info }>
  readonly create: (input: Omit<Info, "id"> & { readonly listID: string }) => Effect.Effect<Info>
  readonly createTeam: (
    input: Omit<Info, "id"> & { readonly listID: string },
    check: (task: Info) => Effect.Effect<string | undefined>,
  ) => Effect.Effect<{ readonly task?: Info; readonly error?: string }>
  readonly get: (input: { readonly listID: string; readonly taskID: string }) => Effect.Effect<Info | undefined>
  readonly list: (listID: string) => Effect.Effect<ReadonlyArray<Info>>
  readonly update: (input: {
    readonly listID: string
    readonly taskID: string
    readonly updates: Partial<Omit<Info, "id">>
    readonly metadata?: Record<string, unknown>
    readonly expected?: Info
    readonly addBlocks?: readonly string[]
    readonly addBlockedBy?: readonly string[]
  }) => Effect.Effect<Info | undefined>
  readonly updateTeam: (input: {
    readonly listID: string
    readonly taskID: string
    readonly actor: string
    readonly lead: boolean
    readonly updates: Partial<Omit<Info, "id">>
    readonly metadata?: Record<string, unknown>
    readonly addBlocks?: readonly string[]
    readonly addBlockedBy?: readonly string[]
    readonly remove?: boolean
    readonly expected?: Info
  }) => Effect.Effect<{ readonly task?: Info; readonly previous?: Info; readonly error?: string; readonly deleted?: boolean }>
  readonly remove: (input: { readonly listID: string; readonly taskID: string }) => Effect.Effect<boolean>
  readonly removeList: (listID: string) => Effect.Effect<boolean>
  readonly clearCompleted: (listID: string) => Effect.Effect<boolean>
  readonly block: (input: { readonly listID: string; readonly from: string; readonly to: string }) => Effect.Effect<boolean>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/TaskStore") {}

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
    const teams = yield* TeamStore.Service
    const database = yield* Database.Service
    const forSession: Interface["forSession"] = Effect.fn("TaskStore.forSession")(function* (sessionID) {
      const session = yield* database.db.select({ metadata: SessionTable.metadata }).from(SessionTable)
        .where(eq(SessionTable.id, SessionSchema.ID.make(sessionID))).get().pipe(Effect.orDie)
      // Legacy workflow children can be registered in a Team. Their task list
      // and coordinator ownership rules must retain the existing session scope.
      if (session?.metadata?.staticWorkflow !== undefined || session?.metadata?.dynamicWorkflow !== undefined)
        return { listID: listID(sessionID) }
      const team = yield* teams.findBySession(sessionID)
      return { listID: sessionListID(sessionID, session?.metadata, team), ...(team ? { team } : {}) }
    })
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

    const createTeam: Interface["createTeam"] = Effect.fn("TaskStore.createTeam")(function* (input, check) {
      const task = yield* withListLock(input.listID, Effect.gen(function* () {
        const current = yield* list(input.listID)
        const highest = Math.max(yield* readHighWater(input.listID), current.reduce((value, task) => Math.max(value, Number(task.id) || 0), 0))
        yield* fs.writeWithDirs(highWaterPath(global.data, input.listID), JSON.stringify(highest + 1)).pipe(Effect.orDie)
        return { ...input, id: String(highest + 1) }
      }))
      // Reserve the ID, then run external hooks without holding the shared list
      // lock. Other members must not claim work whose creation is still gated.
      const error = yield* check(task)
      if (error) return { error }
      return yield* withListLock(input.listID, Effect.gen(function* () {
        yield* fs.writeWithDirs(taskPath(global.data, input.listID, task.id), JSON.stringify(task, null, 2)).pipe(Effect.orDie)
        yield* events.publish(TaskList.Updated, { listID: input.listID })
        return { task }
      }))
    })

    const update: Interface["update"] = Effect.fn("TaskStore.update")(function* (input) {
      return yield* withListLock(input.listID,
        Effect.gen(function* () {
          const current = yield* readRaw(input.listID, input.taskID)
          if (!current) return
          if (input.expected && JSON.stringify(current) !== JSON.stringify(input.expected)) return
          const dependencies = [...(input.addBlocks ?? []), ...(input.addBlockedBy ?? [])]
          const all = dependencies.length ? yield* list(input.listID) : []
          if (dependencies.some((id) => id === current.id || !all.some((task) => task.id === id))) return
          const metadata = input.metadata ? { ...(current.metadata ?? {}), ...input.metadata } : undefined
          if (metadata) Object.keys(metadata).filter((key) => metadata[key] === null).forEach((key) => delete metadata[key])
          const next = {
            ...current, ...input.updates, ...(metadata ? { metadata } : {}), id: current.id,
            ...(input.addBlocks ? { blocks: [...new Set([...current.blocks, ...input.addBlocks])] } : {}),
            ...(input.addBlockedBy ? { blockedBy: [...new Set([...current.blockedBy, ...input.addBlockedBy])] } : {}),
          }
          yield* fs.writeWithDirs(taskPath(global.data, input.listID, input.taskID), JSON.stringify(next, null, 2)).pipe(Effect.orDie)
          yield* Effect.forEach(all.filter((task) => task.id !== current.id), (task) => {
            const blocks = input.addBlockedBy?.includes(task.id) ? [...new Set([...task.blocks, current.id])] : task.blocks
            const blockedBy = input.addBlocks?.includes(task.id) ? [...new Set([...task.blockedBy, current.id])] : task.blockedBy
            if (blocks === task.blocks && blockedBy === task.blockedBy) return Effect.void
            return fs.writeWithDirs(taskPath(global.data, input.listID, task.id), JSON.stringify({ ...task, blocks, blockedBy }, null, 2)).pipe(Effect.orDie)
          }, { discard: true })
          yield* events.publish(TaskList.Updated, { listID: input.listID })
          return next
        }),
      )
    })

    const updateTeam: Interface["updateTeam"] = Effect.fn("TaskStore.updateTeam")(function* (input) {
      return yield* withListLock(input.listID, Effect.gen(function* () {
        const current = yield* readRaw(input.listID, input.taskID)
        if (!current) return { error: "Task not found" }
        if (input.expected && JSON.stringify(current) !== JSON.stringify(input.expected))
          return { error: "Task changed during completion validation; read it again before completing" }
        // Check ownership and dependencies in the same critical section as the
        // write: checking the tool's earlier snapshot permits two winners.
        if (!input.lead && current.owner && current.owner !== input.actor)
          return { error: `Task is already claimed by owner ${current.owner}` }
        if (!input.lead && input.updates.owner && input.updates.owner !== input.actor)
          return { error: "Only the team lead can assign a task to another owner" }
        const claiming = (!!input.updates.owner && input.updates.owner !== current.owner) ||
          (input.updates.status === "in_progress" && current.status !== "in_progress")
        if (!input.lead && current.status === "completed" && claiming)
          return { error: "Task is already completed and cannot be claimed" }
        const all = yield* list(input.listID)
        const blockedBy = [...new Set([...current.blockedBy, ...(input.addBlockedBy ?? [])])]
        if (claiming && (!input.lead || input.updates.status === "in_progress")) {
          const unresolved = blockedBy.filter((id) => all.some((task) => task.id === id && task.status !== "completed"))
          if (unresolved.length) return { error: `Task is blocked by dependencies: ${unresolved.join(", ")}` }
        }
        if (input.remove) {
          yield* fs.remove(taskPath(global.data, input.listID, current.id)).pipe(Effect.orDie)
          yield* Effect.forEach(all.filter((task) => task.id !== current.id), (task) => {
            const next = { ...task, blocks: task.blocks.filter((id) => id !== current.id), blockedBy: task.blockedBy.filter((id) => id !== current.id) }
            if (next.blocks.length === task.blocks.length && next.blockedBy.length === task.blockedBy.length) return Effect.void
            return fs.writeWithDirs(taskPath(global.data, input.listID, task.id), JSON.stringify(next, null, 2)).pipe(Effect.orDie)
          }, { discard: true })
          yield* events.publish(TaskList.Updated, { listID: input.listID })
          return { previous: current, deleted: true }
        }
        const missing = [...(input.addBlocks ?? []), ...(input.addBlockedBy ?? [])].find((id) => !all.some((task) => task.id === id))
        if (missing) return { error: `Task dependency not found: ${missing}` }
        if (input.addBlocks?.includes(current.id) || input.addBlockedBy?.includes(current.id))
          return { error: "A task cannot depend on itself" }
        const metadata = input.metadata ? { ...(current.metadata ?? {}), ...input.metadata } : undefined
        if (metadata) Object.keys(metadata).filter((key) => metadata[key] === null).forEach((key) => delete metadata[key])
        const next = { ...current, ...input.updates, ...(metadata ? { metadata } : {}), id: current.id, blocks: [...new Set([...current.blocks, ...(input.addBlocks ?? [])])], blockedBy }
        yield* fs.writeWithDirs(taskPath(global.data, input.listID, current.id), JSON.stringify(next, null, 2)).pipe(Effect.orDie)
        yield* Effect.forEach(all.filter((task) => task.id !== current.id), (task) => {
          const blocks = input.addBlockedBy?.includes(task.id) ? [...new Set([...task.blocks, current.id])] : task.blocks
          const blockers = input.addBlocks?.includes(task.id) ? [...new Set([...task.blockedBy, current.id])] : task.blockedBy
          if (blocks === task.blocks && blockers === task.blockedBy) return Effect.void
          return fs.writeWithDirs(taskPath(global.data, input.listID, task.id), JSON.stringify({ ...task, blocks, blockedBy: blockers }, null, 2)).pipe(Effect.orDie)
        }, { discard: true })
        yield* events.publish(TaskList.Updated, { listID: input.listID })
        return { previous: current, task: next }
      }))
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
      if (input.from === input.to) return false
      return yield* withListLock(input.listID, Effect.gen(function* () {
        const from = yield* readRaw(input.listID, input.from)
        const to = yield* readRaw(input.listID, input.to)
        if (!from || !to) return false
        yield* fs.writeWithDirs(taskPath(global.data, input.listID, from.id), JSON.stringify({
          ...from, blocks: [...new Set([...from.blocks, to.id])],
        }, null, 2)).pipe(Effect.orDie)
        yield* fs.writeWithDirs(taskPath(global.data, input.listID, to.id), JSON.stringify({
          ...to, blockedBy: [...new Set([...to.blockedBy, from.id])],
        }, null, 2)).pipe(Effect.orDie)
        yield* events.publish(TaskList.Updated, { listID: input.listID })
        return true
      }))
    })

    const get: Interface["get"] = (input) => readRaw(input.listID, input.taskID)
    return Service.of({ forSession, create, createTeam, get, list, update, updateTeam, remove, removeList, clearCompleted, block })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Global.node, FSUtil.node, EffectFlock.node, EventV2.node, TeamStore.node, Database.node] })
