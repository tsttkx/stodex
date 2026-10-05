import { describe, expect, test } from "bun:test"
import path from "node:path"
import { Effect, Exit, Layer, Schedule } from "effect"
import { Project } from "@opencode-ai/schema/project"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { Database } from "../src/database/database"
import { Global } from "../src/global"
import { cronToHuman, nextCronRunMs, parseCronExpression } from "../src/schedule"
import { ScheduleStore } from "../src/schedule"
import { SessionSchema } from "../src/session/schema"
import { ProjectTable } from "../src/project/sql"
import { AbsolutePath } from "../src/schema"
import { SessionProjector } from "../src/session/projector"
import { SessionInputTable, SessionTable } from "../src/session/sql"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty).live

describe("ScheduleStore cron semantics", () => {
  test.each([
    ["0 9 1-31 * 5", new Date(2026, 9, 1, 9)],
    ["0 9 15 * 0-6", new Date(2026, 9, 1, 9)],
    ["0 9 */2 * 1", new Date(2026, 9, 5, 9)],
    ["0 9 2 * */2", new Date(2027, 0, 2, 9)],
  ] as const)("matches Vixie day-field semantics for %s", (cron, expected) => {
    expect(nextCronRunMs(cron, new Date(2026, 9, 1).getTime())).toBe(expected.getTime())
  })

  test("uses the documented half-interval and thirty-minute recurring jitter limits", () => {
    const from = new Date(2026, 9, 1, 8).getTime()
    const everyMinute = { cron: "* * * * *", id: "80000000", recurring: true }
    expect(ScheduleStore.nextJitteredCronRunMs(everyMinute, from)).toBe(new Date(2026, 9, 1, 8, 1, 15).getTime())
    expect(ScheduleStore.nextJitteredCronRunMs({ ...everyMinute, cron: "0 9 * * *" }, from)).toBe(
      new Date(2026, 9, 1, 9, 30).getTime(),
    )
    expect(ScheduleStore.nextJitteredCronRunMs({ ...everyMinute, cron: "0 9 * * *", recurring: false }, from)).toBe(
      new Date(2026, 9, 1, 8, 59, 15).getTime(),
    )
    expect(ScheduleStore.nextJitteredCronRunMs({ ...everyMinute, cron: "3 9 * * *", recurring: false }, from)).toBe(
      new Date(2026, 9, 1, 9, 3).getTime(),
    )
  })

  test.each(['{"unfinished":', '[{"id":"incomplete-task"}]'])(
    "invalid durable state cannot be overwritten: %s",
    async (contents) => {
      await using tmp = await tmpdir()
      const file = path.join(tmp.path, "scheduled-tasks.json")
      await Bun.write(file, contents)
      const layer = AppNodeBuilder.build(ScheduleStore.node, [
        [Global.node, Global.layerWith({ data: tmp.path, state: tmp.path })],
        [Database.node, Database.layerFromPath(path.join(tmp.path, "events.sqlite"))],
      ])
      await Effect.gen(function* () {
        const store = yield* ScheduleStore.Service
        const result = yield* store
          .create({
            cron: "0 9 * * *",
            prompt: "new job",
            recurring: true,
            durable: true,
            sessionID: SessionSchema.ID.create(),
            directory: tmp.path,
          })
          .pipe(Effect.exit)
        expect(Exit.isFailure(result)).toBe(true)
        expect(yield* Effect.promise(() => Bun.file(file).text())).toBe(contents)
      }).pipe(Effect.provide(layer), Effect.scoped, Effect.runPromise)
    },
  )

  test.each(["normal", "missing session", "corrupt storage"])(
    "queues all due durable jobs with %s",
    async (scenario) => {
      await using tmp = await tmpdir()
      const missing = scenario === "missing session"
      if (scenario === "corrupt storage") await Bun.write(path.join(tmp.path, "scheduled-tasks.json"), "{unfinished")
      const layer = AppNodeBuilder.build(LayerNode.group([Database.node, ScheduleStore.node, SessionProjector.node]), [
        [Global.node, Global.layerWith({ data: tmp.path, state: tmp.path })],
        [Database.node, Database.layerFromPath(path.join(tmp.path, "events.sqlite"))],
      ])
      await Effect.gen(function* () {
        const database = yield* Database.Service
        const store = yield* ScheduleStore.Service
        if (scenario === "corrupt storage") yield* Effect.sleep("1100 millis")
        const sessionID = SessionSchema.ID.create()
        yield* database.db
          .insert(ProjectTable)
          .values({
            id: Project.ID.global,
            worktree: AbsolutePath.make(tmp.path),
            sandboxes: [],
          })
          .run()
        yield* database.db
          .insert(SessionTable)
          .values({
            id: sessionID,
            project_id: Project.ID.global,
            slug: "scheduled",
            directory: tmp.path,
            title: "Scheduled",
            version: "test",
          })
          .run()
        const tasks = [1, 2, 3].map((index) => ({
          id: `0000000${index}`,
          cron: "* * * * *",
          prompt: `scheduled prompt ${index}`,
          createdAt: Date.now() - 120_000,
          recurring: true,
          durable: true,
          sessionID,
          directory: tmp.path,
        }))
        const unavailable = {
          ...tasks[0],
          id: "missing-session",
          recurring: false,
          sessionID: SessionSchema.ID.create(),
          createdAt: Date.now() - 240_000,
        }
        yield* Effect.promise(() =>
          Bun.write(
            path.join(tmp.path, "scheduled-tasks.json"),
            JSON.stringify(missing ? [unavailable, ...tasks] : tasks),
          ),
        )
        yield* store.list().pipe(
          Effect.repeat({
            until: (jobs) => jobs.filter((job) => job.lastFiredAt !== undefined).length === 3,
            schedule: Schedule.spaced("50 millis"),
          }),
          Effect.timeout("5 seconds"),
        )
        const rows = yield* database.db.select().from(SessionInputTable).all()
        expect(rows).toHaveLength(3)
        expect(rows.map((row) => row.prompt)).toEqual(tasks.map((task) => ({ text: task.prompt })))
        expect(rows.every((row) => row.delivery === "queue" && row.promoted_seq === null)).toBe(true)
        expect(
          (yield* store.list())
            .filter((task) => task.recurring)
            .every((task) => task.lastFiredAt! >= tasks[0].createdAt + 60_000),
        ).toBe(true)
        if (missing) {
          expect((yield* store.list()).find((task) => task.id === unavailable.id)).toEqual(unavailable)
          yield* database.db
            .insert(SessionTable)
            .values({
              id: unavailable.sessionID,
              project_id: Project.ID.global,
              slug: "recovered",
              directory: tmp.path,
              title: "Recovered",
              version: "test",
            })
            .run()
          yield* store.list().pipe(
            Effect.repeat({
              until: (jobs) => !jobs.some((job) => job.id === unavailable.id),
              schedule: Schedule.spaced("50 millis"),
            }),
            Effect.timeout("5 seconds"),
          )
          const recovered = yield* database.db.select().from(SessionInputTable).all()
          expect(recovered).toHaveLength(4)
          expect(recovered.find((row) => row.session_id === unavailable.sessionID)?.prompt).toMatchObject({
            text: expect.stringContaining("First use the question tool to ask the user"),
          })
        }
      }).pipe(Effect.provide(layer), Effect.scoped, Effect.runPromise)
    },
    15_000,
  )

  test("treats seven as Sunday only in the weekday field", () => {
    expect(parseCronExpression("7 7 7 7 7")).toEqual([[7], [7], [7], [7], [0]])
    expect(parseCronExpression("6-8 6-8 6-8 6-8 6-7")).toEqual([
      [6, 7, 8],
      [6, 7, 8],
      [6, 7, 8],
      [6, 7, 8],
      [0, 6],
    ])
    expect(nextCronRunMs("7 7 7 7 *", new Date(2026, 6, 6).getTime())).toBe(new Date(2026, 6, 7, 7, 7).getTime())
  })
  test("parses Claude's five-field cron subset", () => {
    expect(parseCronExpression("*/5 * * * *")).toEqual([
      [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55],
      Array.from({ length: 24 }, (_, index) => index),
      Array.from({ length: 31 }, (_, index) => index + 1),
      Array.from({ length: 12 }, (_, index) => index + 1),
      Array.from({ length: 7 }, (_, index) => index),
    ])
    expect(parseCronExpression("30 14 28 2 *")).toBeDefined()
    expect(parseCronExpression("0 0 0 0 0")).toBeUndefined()
  })

  test("computes the next local run strictly after the anchor", () => {
    const anchor = new Date(2026, 7, 22, 9, 4, 0, 0).getTime()
    expect(nextCronRunMs("*/5 * * * *", anchor)).toBe(new Date(2026, 7, 22, 9, 5).getTime())
    expect(nextCronRunMs("0 9 * * *", new Date(2026, 7, 22, 9, 1).getTime())).toBe(
      new Date(2026, 7, 23, 9, 0).getTime(),
    )
  })

  test("renders common schedules using Claude wording", () => {
    expect(cronToHuman("*/5 * * * *")).toBe("Every 5 minutes")
    expect(cronToHuman("0 * * * *")).toBe("Every hour")
    expect(cronToHuman("30 14 * * *")).toContain("Every day at")
  })

  it("persists, lists, and removes durable and session jobs", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        const database = Database.layerFromPath(path.join(tmp.path, "events.sqlite"))
        const layer = AppNodeBuilder.build(LayerNode.group([ScheduleStore.node]), [
          [Global.node, Global.layerWith({ data: tmp.path, state: tmp.path })],
          [Database.node, database],
        ])
        return Effect.gen(function* () {
          const store = yield* ScheduleStore.Service
          const sessionID = SessionSchema.ID.make("ses_schedule_test")
          const durable = yield* store.create({
            cron: "*/5 * * * *",
            prompt: "run checks",
            recurring: true,
            durable: true,
            sessionID,
            directory: tmp.path,
          })
          const session = yield* store.create({
            cron: "0 9 * * *",
            prompt: "send reminder",
            recurring: false,
            durable: false,
            sessionID,
            directory: tmp.path,
          })
          expect((yield* store.list({ sessionID })).map((task) => task.id)).toEqual([durable.id, session.id])
          expect(yield* store.remove({ id: durable.id })).toBe(true)
          expect(yield* store.remove({ id: session.id })).toBe(true)
          expect(yield* store.list({ sessionID })).toEqual([])
          const concurrent = yield* Effect.forEach([1, 2, 3, 4], (index) =>
            store.create({
              cron: "0 9 * * *",
              prompt: `job ${index}`,
              recurring: true,
              durable: true,
              sessionID,
              directory: tmp.path,
            }),
          )
          expect(
            yield* Effect.forEach(concurrent, (task) => store.remove({ id: task.id }), { concurrency: "unbounded" }),
          ).toEqual([true, true, true, true])
          expect(yield* store.list({ sessionID })).toEqual([])
        }).pipe(Effect.provide(layer))
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ))
})
