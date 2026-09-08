import { describe, expect, test } from "bun:test"
import path from "node:path"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { Database } from "../src/database/database"
import { Global } from "../src/global"
import { cronToHuman, nextCronRunMs, parseCronExpression } from "../src/schedule"
import { ScheduleStore } from "../src/schedule"
import { SessionSchema } from "../src/session/schema"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty).live

describe("ScheduleStore cron semantics", () => {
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
        }).pipe(Effect.provide(layer))
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ))
})
