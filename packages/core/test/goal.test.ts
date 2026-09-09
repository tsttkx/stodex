import { expect, test } from "bun:test"
import path from "node:path"
import { Effect, Layer } from "effect"
import { Goal } from "@opencode-ai/schema/goal"
import { buildPrompt, USAGE_MESSAGE } from "@opencode-ai/schema/loop"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { Global } from "../src/global"
import { SessionGoal } from "../src/session/goal"
import { SessionSchema } from "../src/session/schema"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty).live
const sessionID = SessionSchema.ID.make("ses_goal_test")

it("persists isolated goals, confirms replacements, and controls continuation", () => Effect.acquireUseRelease(
  Effect.promise(() => tmpdir()),
  (tmp) => Effect.gen(function* () {
    const goals = yield* SessionGoal.Service
    expect((yield* goals.command(sessionID, { arguments: "status" })).goal).toBeNull()
    const created = yield* goals.command(sessionID, { arguments: "Implement all requested behavior" })
    expect(created.shouldQuery).toBeTrue()
    expect(created.goal?.turnsExecuted).toBe(1)
    expect(yield* goals.get(SessionSchema.ID.make("ses_other"))).toBeNull()
    const pending = yield* goals.command(sessionID, { arguments: "Different objective" })
    expect(pending.needsConfirmation).toBeTrue()
    expect((yield* goals.get(sessionID))?.objective).toBe(created.goal!.objective)
    const replaced = yield* goals.command(sessionID, { arguments: "Different objective", replace: created.goal!.createdAt })
    expect(replaced.shouldQuery).toBeTrue()
    yield* goals.account(sessionID, created.goal!.createdAt, 100)
    expect((yield* goals.get(sessionID))?.tokensUsed).toBe(0)
    yield* goals.account(sessionID, replaced.goal!.createdAt, 123)
    expect((yield* goals.get(sessionID))?.tokensUsed).toBe(123)
    yield* goals.command(sessionID, { arguments: "pause" })
    expect(yield* goals.continuation(sessionID)).toBeUndefined()
    expect((yield* goals.command(sessionID, { arguments: "resume" })).shouldQuery).toBeTrue()
    expect(yield* goals.continuation(sessionID)).toContain("Different objective")
    yield* goals.update(sessionID, "complete", "All requirements verified")
    expect(yield* goals.continuation(sessionID)).toBeUndefined()
    expect((yield* goals.command(sessionID, { arguments: "resume" })).shouldQuery).toBeFalse()
    expect(JSON.parse(yield* Effect.promise(() => Bun.file(path.join(tmp.path, "goals", `${sessionID}.json`)).text())).status).toBe("complete")
    yield* goals.command(sessionID, { arguments: "clear" })
    expect(yield* goals.get(sessionID)).toBeNull()
  }).pipe(Effect.provide(AppNodeBuilder.build(SessionGoal.node, [[Global.node, Global.layerWith({ data: tmp.path })]]))),
  (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
))

it("counts blockers by consecutive turns and caps automatic continuation", () => Effect.acquireUseRelease(
  Effect.promise(() => tmpdir()),
  (tmp) => Effect.gen(function* () {
    const goals = yield* SessionGoal.Service
    yield* goals.command(sessionID, { arguments: "Finish the task" })
    yield* goals.update(sessionID, "blocked", "Missing input")
    yield* goals.update(sessionID, "blocked", "Missing input")
    expect((yield* goals.get(sessionID))?.blockedAttempts).toBe(1)
    yield* goals.continuation(sessionID)
    yield* goals.update(sessionID, "blocked", "Missing input")
    yield* goals.continuation(sessionID)
    const blocked = yield* goals.update(sessionID, "blocked", "Missing input")
    expect(blocked.goal?.status).toBe("blocked")
    expect(yield* goals.continuation(sessionID)).toBeUndefined()
    yield* goals.command(sessionID, { arguments: "resume" })
    expect((yield* goals.get(sessionID))?.blockedAttempts).toBe(0)
    const active = yield* goals.get(sessionID)
    yield* Effect.promise(() => Bun.write(path.join(tmp.path, "goals", `${sessionID}.json`), JSON.stringify({ ...active, turnsExecuted: Goal.MAX_TURNS - 1 })))
    yield* goals.continuation(sessionID)
    yield* goals.continuation(sessionID)
    expect((yield* goals.get(sessionID))?.status).toBe("max_turns")
    expect((yield* goals.get(sessionID))?.turnsExecuted).toBe(Goal.MAX_TURNS)
    expect((yield* goals.command(sessionID, { arguments: "resume" })).shouldQuery).toBeFalse()
    expect((yield* goals.command(sessionID, { arguments: "continue" })).shouldQuery).toBeTrue()
    expect((yield* goals.get(sessionID))?.turnsExecuted).toBe(0)
  }).pipe(Effect.provide(AppNodeBuilder.build(SessionGoal.node, [[Global.node, Global.layerWith({ data: tmp.path })]]))),
  (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
))

test("loop preserves Claude parsing and immediate execution instructions", () => {
  expect(USAGE_MESSAGE).toContain("defaults to 10m")
  const prompt = buildPrompt("5m check the deploy")
  expect(prompt).toContain("CronCreate")
  expect(prompt).toContain("immediately execute the parsed prompt now")
  expect(prompt).toContain("Trailing")
  expect(prompt).toContain("5m check the deploy")
})
