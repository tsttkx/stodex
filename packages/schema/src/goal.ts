export * as Goal from "./goal"

import { Schema } from "effect"

// CCB services/goal/goalState.ts and commands/goal/goal.tsx.
export const MAX_TURNS = 150
export const State = Schema.Struct({
  objective: Schema.String,
  status: Schema.Literals(["active", "paused", "blocked", "budget_limited", "usage_limited", "max_turns", "complete"]),
  tokenBudget: Schema.NullOr(Schema.Finite),
  tokensUsed: Schema.Finite,
  startTime: Schema.Finite,
  accumulatedActiveMs: Schema.Finite,
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  turnsExecuted: Schema.Finite,
  blockedAttempts: Schema.Finite,
  lastBlockReason: Schema.NullOr(Schema.String),
  lastBlockedTurn: Schema.Finite,
  budgetReported: Schema.Boolean,
})
export type State = typeof State.Type

export const Command = Schema.Struct({
  arguments: Schema.String,
  replace: Schema.optional(Schema.Finite),
})
export const Result = Schema.Struct({
  goal: Schema.NullOr(State),
  message: Schema.String,
  shouldQuery: Schema.Boolean,
  needsConfirmation: Schema.Boolean,
})
export type Result = typeof Result.Type

export function elapsed(goal: State, now = Date.now()) {
  const seconds = Math.floor((goal.accumulatedActiveMs + (goal.status === "active" ? now - goal.startTime : 0)) / 1000)
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

export function statusLabel(status: State["status"]) {
  return { active: "Active", paused: "Paused", blocked: "Blocked", budget_limited: "Budget Limited", usage_limited: "Usage Limited", max_turns: "Max Turns Reached", complete: "Complete" }[status]
}

export function formatStatus(goal: State | null) {
  if (!goal) return "No active goal. Set one with `/goal <objective>`."
  return [
    `Goal: ${goal.objective}`,
    `Status: ${statusLabel(goal.status)}`,
    `Time: ${elapsed(goal)}`,
    `Tokens: ${goal.tokensUsed}${goal.tokenBudget === null ? "" : ` / ${goal.tokenBudget}`}`,
    `Continuation turns: ${goal.turnsExecuted}`,
    ...(goal.status === "max_turns" ? [`Hint: Max continuation turns reached (${MAX_TURNS}). Run \`/goal continue\` to reset and continue.`] : []),
  ].join("\n")
}
