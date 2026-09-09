export * as SessionGoal from "./goal"

import path from "node:path"
import { Context, Effect, Layer, Schema } from "effect"
import { Goal } from "@opencode-ai/schema/goal"
import { buildBudgetLimitPrompt, buildContinuationPrompt } from "@opencode-ai/schema/goal-prompts"
import { makeGlobalNode } from "../effect/app-node"
import { FSUtil } from "../fs-util"
import { Global } from "../global"
import { EffectFlock } from "../util/effect-flock"
import { SessionSchema } from "./schema"

export interface Interface {
  readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<Goal.State | null>
  readonly command: (sessionID: SessionSchema.ID, input: typeof Goal.Command.Type) => Effect.Effect<Goal.Result>
  readonly update: (sessionID: SessionSchema.ID, status: "complete" | "blocked", reason: string) => Effect.Effect<Goal.Result>
  readonly account: (sessionID: SessionSchema.ID, createdAt: number, tokens: number) => Effect.Effect<void>
  readonly continuation: (sessionID: SessionSchema.ID) => Effect.Effect<string | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionGoal") {}

// CCB goal state/storage boundary, persisted per Session instead of REPL JSONL.
const layer = Layer.effect(Service, Effect.gen(function* () {
  const fs = yield* FSUtil.Service
  const global = yield* Global.Service
  const flock = yield* EffectFlock.Service
  const file = (id: SessionSchema.ID) => path.join(global.data, "goals", `${encodeURIComponent(id)}.json`)
  const get: Interface["get"] = Effect.fn("SessionGoal.get")(function* (id) {
    if (!(yield* fs.exists(file(id)).pipe(Effect.orDie))) return null
    const raw = yield* fs.readJson(file(id)).pipe(Effect.orDie)
    return yield* Schema.decodeUnknownEffect(Schema.NullOr(Goal.State))(raw).pipe(Effect.orDie)
  })
  const save = Effect.fn("SessionGoal.save")(function* (id: SessionSchema.ID, goal: Goal.State | null) {
    yield* fs.ensureDir(path.dirname(file(id))).pipe(Effect.orDie)
    yield* fs.writeJson(`${file(id)}.tmp`, goal).pipe(Effect.orDie)
    yield* fs.rename(`${file(id)}.tmp`, file(id)).pipe(Effect.orDie)
  })
  const locked = <A, E, R>(id: SessionSchema.ID, effect: Effect.Effect<A, E, R>) =>
    flock.withLock(effect, `goal-${encodeURIComponent(id)}`).pipe(Effect.orDie)
  const command: Interface["command"] = (id, input) => locked(id, Effect.gen(function* () {
    const current = yield* get(id)
    const args = input.arguments.trim()
    const lower = args.toLowerCase()
    const result = (message: string, goal = current, shouldQuery = false, needsConfirmation = false): Goal.Result =>
      ({ goal, message, shouldQuery, needsConfirmation })
    if (!args || lower === "status") return result(Goal.formatStatus(current))
    if (lower === "clear") {
      yield* save(id, null)
      return result(current ? "Goal cleared." : "No active goal to clear.", null)
    }
    if (["pause", "resume", "continue", "complete"].includes(lower)) {
      if (lower === "resume" && current?.status === "max_turns")
        return result(`Goal reached max continuation turns (${Goal.MAX_TURNS}). Run \`/goal continue\` to reset turn counter and continue.`)
      const allowed = current && (lower === "complete" ||
        (lower === "pause" && current.status === "active") ||
        (lower === "resume" && ["paused", "blocked", "usage_limited"].includes(current.status)) ||
        (lower === "continue" && current.status === "max_turns"))
      if (!allowed || !current) return result(lower === "continue" ? "Current goal is not in max-turns state." : `No ${lower === "resume" ? "paused" : "active"} goal to ${lower}.`)
      const active = lower === "resume" || lower === "continue"
      const goal: Goal.State = {
        ...current,
        ...stopClock(current),
        status: active ? "active" : lower === "pause" ? "paused" : "complete",
        startTime: Date.now(),
        updatedAt: Date.now(),
        ...(active ? { blockedAttempts: 0, lastBlockReason: null, lastBlockedTurn: -1 } : {}),
        ...(lower === "continue" ? { turnsExecuted: 0 } : {}),
      }
      yield* save(id, goal)
      return result(lower === "continue" ? `Goal continuation counter reset (0/${Goal.MAX_TURNS}). Continuing...` : `Goal ${lower === "resume" ? "resumed" : lower === "pause" ? "paused" : "marked complete"}.`, goal, active)
    }
    if (args.length > 4000) return result(`Goal objective is too long (${args.length} chars; limit 4000). Save the detailed instructions to a file and reference it from a shorter objective.`)
    if (current && current.status !== "complete" && input.replace !== current.createdAt)
      return result("A goal is already in progress.", current, false, true)
    const now = Math.max(Date.now(), (current?.createdAt ?? 0) + 1)
    const goal: Goal.State = {
      objective: args, status: "active", tokenBudget: null, tokensUsed: 0,
      startTime: now, accumulatedActiveMs: 0, createdAt: now, updatedAt: now,
      turnsExecuted: 1, blockedAttempts: 0, lastBlockReason: null, lastBlockedTurn: -1, budgetReported: false,
    }
    yield* save(id, goal)
    return result("Goal set.", goal, true)
  }))
  const update: Interface["update"] = (id, status, reason) => locked(id, Effect.gen(function* () {
    const current = yield* get(id)
    const result = (message: string, goal = current): Goal.Result => ({ goal, message, shouldQuery: false, needsConfirmation: false })
    if (!current) return result("No active goal to update.")
    if (!reason.trim()) return result("A reason is required to update the goal.")
    if (status === "complete") {
      const goal = { ...current, ...stopClock(current), status, updatedAt: Date.now() }
      yield* save(id, goal)
      return result(`Goal achieved — usage report:\n  Token usage: ${goal.tokensUsed}\n  Active time: ${Goal.elapsed(goal)}\n  Continuation turns: ${goal.turnsExecuted}`, goal)
    }
    if (current.status !== "active") return result("Goal is not in a state that accepts blocked attempts.")
    // CCB's three strikes refer to consecutive turns, not three calls in one turn.
    if (current.lastBlockedTurn === current.turnsExecuted) return result("Blocked attempt already recorded for this turn. Continue working before retrying.")
    const attempts = current.lastBlockReason?.trim().toLowerCase() === reason.trim().toLowerCase() &&
      current.lastBlockedTurn === current.turnsExecuted - 1 ? current.blockedAttempts + 1 : 1
    const goal: Goal.State = {
      ...current, ...(attempts >= 3 ? stopClock(current) : {}),
      status: attempts >= 3 ? "blocked" : "active", blockedAttempts: attempts,
      lastBlockReason: reason, lastBlockedTurn: current.turnsExecuted, updatedAt: Date.now(),
    }
    yield* save(id, goal)
    return result(attempts >= 3 ? `Goal marked as blocked after ${attempts} consecutive attempts. Reason: ${reason}` : `Blocked attempt ${attempts} recorded. The goal remains active — the same condition must persist for 3 consecutive turns before it is marked blocked.`, goal)
  }))
  const account: Interface["account"] = (id, createdAt, tokens) => locked(id, Effect.gen(function* () {
    const current = yield* get(id)
    if (!current || current.createdAt !== createdAt || !Number.isFinite(tokens) || tokens <= 0) return
    const tokensUsed = current.tokensUsed + tokens
    const limited = current.status === "active" && current.tokenBudget !== null && tokensUsed >= current.tokenBudget
    yield* save(id, { ...current, ...(limited ? stopClock(current) : {}), tokensUsed, status: limited ? "budget_limited" : current.status, updatedAt: Date.now() })
  }))
  const continuation: Interface["continuation"] = (id) => locked(id, Effect.gen(function* () {
    const current = yield* get(id)
    if (!current) return
    if (current.status === "budget_limited" && !current.budgetReported) {
      yield* save(id, { ...current, budgetReported: true })
      return buildBudgetLimitPrompt(current)
    }
    if (current.status !== "active") return
    if (current.turnsExecuted >= Goal.MAX_TURNS) {
      yield* save(id, { ...current, ...stopClock(current), status: "max_turns", updatedAt: Date.now() })
      return
    }
    const goal = { ...current, turnsExecuted: current.turnsExecuted + 1, updatedAt: Date.now() }
    yield* save(id, goal)
    return buildContinuationPrompt(goal)
  }))
  return { get, command, update, account, continuation }
}))

function stopClock(goal: Goal.State) {
  return { accumulatedActiveMs: goal.accumulatedActiveMs + (goal.status === "active" ? Math.max(0, Date.now() - goal.startTime) : 0) }
}

export const node = makeGlobalNode({ service: Service, layer, deps: [Global.node, FSUtil.node, EffectFlock.node] })
