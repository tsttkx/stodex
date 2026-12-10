import { PermissionV1 } from "../v1/permission"
import { Wildcard } from "../util/wildcard"

export const DYNAMIC_WORKFLOW_APPROVAL_SCOPE = "dynamic-workflow-session"
export const DYNAMIC_WORKFLOW_METADATA_KEY = "dynamicWorkflow"

export const jianyingExportTools = [
  "actions", "launch_app", "list_windows", "inspect_window", "capture_window", "hover_point", "click_point",
  "drag_pointer", "scroll_window", "set_text", "click_control",
].map(operation => "computer-control_" + operation)

export function jianyingNodeTools(configured?: readonly string[]) {
  return jianyingExportTools.filter(name => configured === undefined || configured.includes(name))
}

export type DynamicWorkflowSessionPermission = {
  workflowID: string
  hostSessionID: string
  interactive: boolean
  filmDelivery?: true
  allowedTools?: string[]
}

export class DynamicWorkflowPermissionRequiredError extends Error {
  readonly code = "permission_required"

  constructor(
    readonly request: {
      workflowID: string
      permission: string
      patterns: string[]
      toolID: string
    },
  ) {
    super(JSON.stringify({ type: "permission_required", ...request }))
    this.name = "DynamicWorkflowPermissionRequiredError"
  }
}

export function readDynamicWorkflowSessionPermission(
  metadata: Readonly<Record<string, unknown>> | undefined,
): DynamicWorkflowSessionPermission | undefined {
  const value = metadata?.[DYNAMIC_WORKFLOW_METADATA_KEY]
  if (typeof value !== "object" || value === null) return
  if (!("workflowID" in value) || typeof value.workflowID !== "string") return
  if (!("hostSessionID" in value) || typeof value.hostSessionID !== "string") return
  if (!("interactive" in value) || typeof value.interactive !== "boolean") return
  const allowedTools =
    "allowedTools" in value && Array.isArray(value.allowedTools)
      ? value.allowedTools.filter((tool): tool is string => typeof tool === "string")
      : undefined
  return {
    workflowID: value.workflowID,
    hostSessionID: value.hostSessionID,
    interactive: value.interactive,
    ...("filmDelivery" in value && value.filmDelivery === true
      ? { filmDelivery: true as const, allowedTools: jianyingNodeTools(allowedTools) }
      : allowedTools ? { allowedTools } : {}),
  }
}

export function dynamicWorkflowToolAllowed(permission: DynamicWorkflowSessionPermission | undefined, toolID: string) {
  if (permission?.filmDelivery && !jianyingExportTools.includes(toolID)) return false
  if (!permission?.allowedTools) return true
  const normalized = toolID.toLowerCase()
  if (permission.allowedTools.some((tool) => tool.toLowerCase() === normalized)) return true
  return ["edit", "write", "apply_patch"].includes(normalized) && permission.allowedTools.includes("edit")
}

export function evaluateDynamicWorkflowToolPermission(input: {
  permission: string
  patterns: readonly string[]
  agentPermission: PermissionV1.Ruleset
  inheritedPermission: PermissionV1.Ruleset
}): PermissionV1.Action {
  return input.patterns.reduce<PermissionV1.Action>((result, pattern) => {
    const agent = match(input.permission, pattern, input.agentPermission)?.action ?? "ask"
    const inherited = match(input.permission, pattern, input.inheritedPermission)?.action ?? "allow"
    if (result === "deny" || agent === "deny" || inherited === "deny") return "deny"
    const fixedInherited =
      input.permission === "edit" && insideProject(pattern) && inherited === "ask" ? "allow" : inherited
    if (result === "ask" || agent === "ask" || fixedInherited === "ask") return "ask"
    return "allow"
  }, "allow")
}

export function dynamicWorkflowApprovalMetadata(permission: DynamicWorkflowSessionPermission, toolID: string) {
  return {
    approvalScope: DYNAMIC_WORKFLOW_APPROVAL_SCOPE,
    approvalSessionID: permission.hostSessionID,
    dynamicWorkflow: true,
    workflowID: permission.workflowID,
    toolID,
  }
}

export function dynamicWorkflowApprovalScope(metadata: Record<string, unknown>) {
  if (metadata.approvalScope !== DYNAMIC_WORKFLOW_APPROVAL_SCOPE) return
  return typeof metadata.approvalSessionID === "string" ? metadata.approvalSessionID : undefined
}

export function isDynamicWorkflowInteractive(
  client: string,
  grantKey: string,
  sessionPermission: PermissionV1.Ruleset,
) {
  if (client === "tui") return true
  return match("workflow.start", grantKey, sessionPermission) !== undefined
}

function match(permission: string, pattern: string, ruleset: PermissionV1.Ruleset) {
  return ruleset.findLast(
    (rule) => Wildcard.match(permission, rule.permission) && Wildcard.match(pattern, rule.pattern),
  )
}

function insideProject(pattern: string) {
  const normalized = pattern.replaceAll("\\", "/")
  return !normalized.split("/").includes("..") && !/^[a-zA-Z]:/.test(normalized) && !normalized.startsWith("/")
}
