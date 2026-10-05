export * as ScheduleStore from "./schedule"

import { randomUUID } from "node:crypto"
import path from "node:path"
import { Context, Effect, Layer, Schedule, Schema } from "effect"
import { Global } from "./global"
import { FSUtil } from "./fs-util"
import { Database } from "./database/database"
import { EventV2 } from "./event"
import { SessionInput } from "./session/input"
import { SessionMessage } from "./session/message"
import { Prompt } from "./session/prompt"
import { SessionSchema } from "./session/schema"
import { makeGlobalNode } from "./effect/app-node"
import { EffectFlock } from "./util/effect-flock"

export const Task = Schema.Struct({
  id: Schema.String,
  cron: Schema.String,
  prompt: Schema.String,
  createdAt: Schema.Number,
  lastFiredAt: Schema.Number.pipe(Schema.optional),
  recurring: Schema.Boolean.pipe(Schema.optional),
  durable: Schema.Boolean.pipe(Schema.optional),
  sessionID: SessionSchema.ID,
  directory: Schema.String,
})
export type Task = typeof Task.Type

export const MAX_JOBS = 50
export const MAX_RECURRING_AGE_MS = 7 * 24 * 60 * 60 * 1000

export class LimitError extends Schema.TaggedErrorClass<LimitError>()("ScheduleStore.LimitError", {}) {
  override get message() {
    return `Too many scheduled jobs (max ${MAX_JOBS})`
  }
}

const jitterFraction = (id: string) => {
  const value = Number.parseInt(id.slice(0, 8), 16)
  return Number.isFinite(value) ? value / 0x1_0000_0000 : 0
}

export function parseCronExpression(expression: string) {
  const parts = expression.trim().split(/\s+/)
  if (parts.length !== 5) return
  const ranges = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 6],
  ] as const
  const fields = parts.map((part, index) => expandCronField(part, ranges[index]!, index === 4))
  if (fields.some((field) => field === undefined)) return
  return fields as [number[], number[], number[], number[], number[]]
}

export function nextCronRunMs(expression: string, from: number) {
  const fields = parseCronExpression(expression)
  if (!fields) return
  const [minutes, hours, days, months, weekdays] = fields.map((field) => new Set(field))
  const parts = expression.trim().split(/\s+/)
  const wildcardDay = parts[2]!.startsWith("*") || parts[4]!.startsWith("*")
  const date = new Date(from)
  date.setSeconds(0, 0)
  date.setMinutes(date.getMinutes() + 1)
  for (let index = 0; index < 366 * 24 * 60; index++) {
    if (!months.has(date.getMonth() + 1)) {
      date.setMonth(date.getMonth() + 1, 1)
      date.setHours(0, 0, 0, 0)
      continue
    }
    const dayMatches = wildcardDay
      ? days.has(date.getDate()) && weekdays.has(date.getDay())
      : days.has(date.getDate()) || weekdays.has(date.getDay())
    if (!dayMatches) {
      date.setDate(date.getDate() + 1)
      date.setHours(0, 0, 0, 0)
      continue
    }
    if (!hours.has(date.getHours())) {
      date.setHours(date.getHours() + 1, 0, 0, 0)
      continue
    }
    if (!minutes.has(date.getMinutes())) {
      date.setMinutes(date.getMinutes() + 1)
      continue
    }
    return date.getTime()
  }
  return
}

export function nextJitteredCronRunMs(task: Pick<Task, "cron" | "id" | "recurring">, from: number) {
  const first = nextCronRunMs(task.cron, from)
  if (first === undefined) return
  if (!task.recurring) {
    if (new Date(first).getMinutes() % 30 !== 0) return first
    return Math.max(first - jitterFraction(task.id) * 90_000, from)
  }
  const second = nextCronRunMs(task.cron, first)
  if (second === undefined) return first
  return first + Math.min(jitterFraction(task.id) * 0.5 * (second - first), 30 * 60_000)
}

export function cronToHuman(expression: string) {
  const [minute, hour, dayOfMonth, month, dayOfWeek] = expression.trim().split(/\s+/)
  if (!minute || !hour || !dayOfMonth || !month || !dayOfWeek) return expression
  if (/^\*\/\d+$/.test(minute) && hour === "*" && dayOfMonth === "*" && month === "*" && dayOfWeek === "*") {
    const amount = Number(minute.slice(2))
    return amount === 1 ? "Every minute" : `Every ${amount} minutes`
  }
  if (/^\d+$/.test(minute) && hour === "*" && dayOfMonth === "*" && month === "*" && dayOfWeek === "*") {
    return Number(minute) === 0 ? "Every hour" : `Every hour at :${minute.padStart(2, "0")}`
  }
  if (/^\d+$/.test(minute) && /^\d+$/.test(hour) && dayOfMonth === "*" && month === "*" && dayOfWeek === "*") {
    return `Every day at ${new Date(2000, 0, 1, Number(hour), Number(minute)).toLocaleTimeString("en-US", {
      hour: "numeric",
      minute: "2-digit",
    })}`
  }
  return expression
}

export interface Interface {
  readonly create: (input: {
    readonly cron: string
    readonly prompt: string
    readonly recurring: boolean
    readonly durable: boolean
    readonly sessionID: SessionSchema.ID
    readonly directory: string
  }) => Effect.Effect<Task, LimitError>
  readonly list: (input?: { readonly sessionID?: SessionSchema.ID }) => Effect.Effect<ReadonlyArray<Task>>
  readonly remove: (input: { readonly id: string }) => Effect.Effect<boolean>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ScheduleStore") {}

const durablePath = (root: string) => path.join(root, "scheduled-tasks.json")

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const flock = yield* EffectFlock.Service
    const database = yield* Database.Service
    const events = yield* EventV2.Service
    const sessionTasks = new Map<string, Task>()
    const readDurable = Effect.fn("ScheduleStore.readDurable")(function* () {
      const raw = yield* fs.readJson(durablePath(global.data)).pipe(
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])),
        Effect.orDie,
      )
      return yield* Schema.decodeUnknownEffect(Schema.Array(Task))(raw).pipe(Effect.orDie)
    })
    const writeDurable = Effect.fn("ScheduleStore.writeDurable")(function* (tasks: ReadonlyArray<Task>) {
      const file = durablePath(global.data)
      const temporary = `${file}.${randomUUID()}.tmp`
      yield* fs
        .writeJson(temporary, tasks)
        .pipe(
          Effect.andThen(fs.rename(temporary, file)),
          Effect.ensuring(fs.remove(temporary).pipe(Effect.ignore)),
          Effect.orDie,
        )
    })
    const list: Interface["list"] = Effect.fn("ScheduleStore.list")(function* (input = {}) {
      const durable = yield* readDurable()
      const all = [...durable, ...sessionTasks.values()]
      return all
        .filter((task) => input.sessionID === undefined || task.sessionID === input.sessionID)
        .toSorted((left, right) => left.createdAt - right.createdAt)
    })
    const removeUnlocked: Interface["remove"] = Effect.fn("ScheduleStore.removeUnlocked")(function* (input) {
      const sessionRemoved = sessionTasks.delete(input.id)
      const durable = yield* readDurable()
      const remaining = durable.filter((task) => task.id !== input.id)
      const durableRemoved = remaining.length !== durable.length
      if (durableRemoved) yield* writeDurable(remaining)
      return sessionRemoved || durableRemoved
    })
    const remove: Interface["remove"] = (input) =>
      flock.withLock(removeUnlocked(input), "scheduled-tasks").pipe(Effect.orDie)
    const admit = Effect.fn("ScheduleStore.admit")(function* (
      task: Task,
      text: string,
      metadata: Record<string, unknown>,
    ) {
      yield* SessionInput.admit(database.db, events, {
        id: SessionMessage.ID.create(),
        sessionID: SessionSchema.ID.make(task.sessionID),
        prompt: Prompt.fromUserMessage({ text }),
        delivery: "queue",
        metadata: { scheduledTaskID: task.id, hookAsyncRewake: true, ...metadata },
      })
    })
    const create: Interface["create"] = Effect.fn("ScheduleStore.create")(function* (input) {
      return yield* flock
        .withLock(
          Effect.gen(function* () {
            const durable = yield* readDurable()
            if (
              [...durable, ...sessionTasks.values()].filter((task) => task.sessionID === input.sessionID).length >=
              MAX_JOBS
            )
              return yield* new LimitError()
            const id = randomUUID().slice(0, 8)
            const task: Task = {
              id,
              cron: input.cron,
              prompt: input.prompt,
              createdAt: Date.now(),
              ...(input.recurring ? { recurring: true } : {}),
              ...(input.durable ? { durable: true } : { durable: false }),
              sessionID: input.sessionID,
              directory: input.directory,
            }
            if (input.durable) {
              yield* writeDurable([...durable, task])
            } else sessionTasks.set(task.id, task)
            return task
          }),
          "scheduled-tasks",
        )
        .pipe(Effect.catch((error) => (error instanceof LimitError ? Effect.fail(error) : Effect.die(error))))
    })
    const fire = Effect.fn("ScheduleStore.fire")(function* (task: Task) {
      yield* admit(task, task.prompt, {})
      if (task.recurring && Date.now() - task.createdAt < MAX_RECURRING_AGE_MS) {
        const durable = yield* readDurable()
        const updated = durable.map((candidate) =>
          candidate.id === task.id ? { ...candidate, lastFiredAt: Date.now() } : candidate,
        )
        if (updated.some((candidate, index) => candidate !== durable[index])) yield* writeDurable(updated)
        const session = sessionTasks.get(task.id)
        if (session) sessionTasks.set(task.id, { ...session, lastFiredAt: Date.now() })
        return
      }
      yield* removeUnlocked({ id: task.id })
    })
    const fireMissed = Effect.fn("ScheduleStore.fireMissed")(function* (task: Task) {
      const longestRun = (task.prompt.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0)
      const fence = "`".repeat(Math.max(3, longestRun + 1))
      yield* admit(
        task,
        `The scheduled task ${task.id} (${cronToHuman(task.cron)}) was missed while Stodex was not running and has been removed. Do NOT execute the task yet. First use the question tool to ask the user whether to run it now; only execute the task prompt if the user confirms.\n\n${fence}\n${task.prompt}\n${fence}`,
        { missed: true },
      )
      yield* removeUnlocked({ id: task.id })
    })
    const tick = Effect.gen(function* () {
      const now = Date.now()
      const tasks = yield* list()
      yield* Effect.forEach(
        tasks.filter((task) => {
          const next = nextJitteredCronRunMs(task, task.lastFiredAt ?? task.createdAt)
          return next !== undefined && next <= now
        }),
        (task) => {
          const scheduled = nextCronRunMs(task.cron, task.createdAt)
          const missed =
            task.durable &&
            !task.recurring &&
            task.lastFiredAt === undefined &&
            scheduled !== undefined &&
            scheduled < now - 60_000
          return (missed ? fireMissed(task) : fire(task)).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Scheduled task could not be admitted", { taskID: task.id, cause }),
            ),
          )
        },
        { discard: true },
      )
    }).pipe(
      flock.withLock("scheduled-tasks"),
      Effect.catchCause((cause) => Effect.logWarning("Scheduled task scan failed", cause)),
    )
    yield* tick.pipe(Effect.repeat(Schedule.spaced("1 second")), Effect.forkScoped)
    return { create, list, remove }
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Global.node, FSUtil.node, EffectFlock.node, Database.node, EventV2.node],
})

function expandCronField(value: string, range: readonly [number, number], allowSundayAlias = false) {
  const values = new Set<number>()
  for (const part of value.split(",")) {
    const stepMatch = part.match(/^\*(?:\/(\d+))?$/)
    if (stepMatch) {
      const step = Number(stepMatch[1] ?? 1)
      if (step < 1) return
      for (let item = range[0]; item <= range[1]; item += step) values.add(item)
      continue
    }
    const rangeMatch = part.match(/^(\d+)-(\d+)(?:\/(\d+))?$/)
    if (rangeMatch) {
      const start = Number(rangeMatch[1])
      const end = Number(rangeMatch[2])
      const step = Number(rangeMatch[3] ?? 1)
      if (start > end || start < range[0] || end > range[1] + (allowSundayAlias ? 1 : 0) || step < 1) return
      for (let item = start; item <= end; item += step) values.add(allowSundayAlias && item === 7 ? 0 : item)
      continue
    }
    if (!/^\d+$/.test(part)) return
    const item = Number(part)
    if (item < range[0] || item > range[1] + (allowSundayAlias ? 1 : 0)) return
    values.add(allowSundayAlias && item === 7 ? 0 : item)
  }
  return values.size === 0 ? undefined : Array.from(values).toSorted((left, right) => left - right)
}
