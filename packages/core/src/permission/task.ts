export * as TaskPermission from "./task"

import { Schema } from "effect"
import { Permission } from "@stodex-ai/schema/permission"
import { SessionSchema } from "../session/schema"
import { Wildcard } from "../util/wildcard"

export const Principal = Schema.Struct({
  // The prospective child has no Session ID yet. Its plan-file exception is
  // resolved against the real child only when a tool asks for permission.
  session: Schema.String,
  agent: Schema.String,
  mode: Schema.String,
  agentRules: Permission.Ruleset,
  sessionRules: Permission.Ruleset,
  effectiveSessionRules: Permission.Ruleset,
})
export type Principal = typeof Principal.Type

export const Snapshot = Schema.Struct({
  version: Schema.Literal(1),
  parentSessionID: SessionSchema.ID,
  parentAgent: Schema.String,
  childAgent: Schema.String,
  principals: Schema.Array(Principal),
  saved: Permission.Ruleset,
})
export type Snapshot = typeof Snapshot.Type

export const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Snapshot))

/** Rules retain their ordering within a source; independent sources intersect. */
export function evaluate(input: {
  action: string
  resource: string
  principal: Principal
  plan: Permission.Ruleset
}): { effect: Permission.Effect; explicitAsk: boolean } {
  const match = (rules: Permission.Ruleset) => rules.findLast(
    (rule) => Wildcard.match(input.action, rule.action) && Wildcard.match(input.resource, rule.resource),
  )
  // A child may choose its own ordinary mode, but cannot use that choice to
  // mutate while any captured or live parent remains in plan mode.
  if (input.principal.mode === "plan" && ["edit", "bash"].includes(input.action) &&
    !input.plan.some((rule) => rule.action === input.action && Wildcard.match(input.resource, rule.resource)))
    return { effect: "deny", explicitAsk: false }
  // A fresh child may select a different mode. Its own principal enforces that
  // mode; ancestor principals continue to constrain it with explicit rules.
  const inherited = (rules: Permission.Ruleset) =>
    input.principal.session === "child"
      ? input.principal.mode === "plan" && match(input.plan)
        ? [...rules.filter((rule) => rule.origin === "mode"), ...input.plan, ...rules.filter((rule) => rule.origin !== "mode")]
        : rules
      : rules.filter((rule) => rule.origin !== "mode")
  const agent = match([...input.principal.agentRules, ...input.plan])
  const session = match(inherited(input.principal.sessionRules))
  const effective = match(inherited(input.principal.effectiveSessionRules))
  const effects = [agent?.effect ?? "ask", session?.effect ?? "allow", effective?.effect ?? "allow"]
  const policy = [[...input.principal.agentRules, ...input.plan], input.principal.sessionRules, input.principal.effectiveSessionRules]
    .flatMap((rules) => match(rules.filter((rule) => rule.origin !== "mode")) ?? [])
  const explicitAsk = input.principal.mode === "auto" && policy.some((rule) => rule.effect === "ask" && rule.origin !== "default")
  return {
    effect: effects.includes("deny") || policy.some((rule) => rule.effect === "deny")
      ? "deny"
      : effects.includes("ask") || explicitAsk ? "ask" : "allow",
    explicitAsk,
  }
}
