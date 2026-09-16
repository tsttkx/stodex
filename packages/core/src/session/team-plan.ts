export * as TeamPlan from "./team-plan"

import { Option, Schema } from "effect"
import { createHash } from "node:crypto"
import type { Permission } from "@opencode-ai/schema/permission"
import { PermissionModeRules } from "@opencode-ai/schema/permission-mode"

export const Request = Schema.Struct({
  type: Schema.Literal("plan_approval_request"),
  requestId: Schema.String,
  plan: Schema.String,
  planFilePath: Schema.String,
})
export const Response = Schema.Struct({
  type: Schema.Literal("plan_approval_response"),
  requestId: Schema.String,
  approved: Schema.Boolean,
  feedback: Schema.String.pipe(Schema.optional),
})
export const State = Schema.Struct({
  requestId: Schema.String,
  leadSessionID: Schema.String,
  status: Schema.Literals(["pending", "approved", "rejected"]),
})
export const state = (metadata: Readonly<Record<string, unknown>> | null | undefined) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(State)(metadata?.teamPlanApproval))

export const requestID = (sessionID: string, messageID: string, callID: string, leadID: string) =>
  `msg_team_${createHash("sha256")
    .update(JSON.stringify([sessionID, messageID, callID, leadID]))
    .digest("hex")}`

export function active(sessionID: string, metadata: Readonly<Record<string, unknown>> | null | undefined) {
  const binding = metadata?.teamTaskBinding
  return (
    metadata?.staticWorkflow === undefined &&
    metadata?.dynamicWorkflow === undefined &&
    metadata?.permissionMode === "plan" &&
    typeof binding === "object" &&
    binding !== null &&
    "leadSessionID" in binding &&
    typeof binding.leadSessionID === "string" &&
    binding.leadSessionID !== sessionID
  )
}

/** Only generated mode rules change. A plan approval is never a tool grant. */
export function permissions(rules: Permission.Ruleset, planning: boolean): Permission.Ruleset {
  const explicit = rules.filter((rule) => rule.origin !== "mode")
  return planning
    ? [
        ...explicit,
        { action: "edit", resource: "*", effect: "deny", origin: "mode" },
        { action: "bash", resource: "*", effect: "deny", origin: "mode" },
      ]
    : [
        ...PermissionModeRules.autoRules.map((rule) =>
          rule.action === "edit" ? { ...rule, effect: "ask" as const } : rule,
        ),
        ...explicit,
      ]
}
