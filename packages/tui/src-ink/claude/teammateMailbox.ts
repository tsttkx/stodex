export type PlanApprovalRequestMessage = {
  type: "plan_approval_request"
  from: string
  timestamp: string
  planFilePath: string
  planContent: string
  requestId: string
}

export type PlanApprovalResponseMessage = {
  type: "plan_approval_response"
  requestId: string
  approved: boolean
  feedback?: string
  timestamp: string
  permissionMode?: string
}

export type ShutdownRequestMessage = {
  type: "shutdown_request"
  requestId: string
  from: string
  reason?: string
  timestamp: string
}

export type ShutdownApprovedMessage = {
  type: "shutdown_approved"
  requestId: string
  from: string
  timestamp: string
  paneId?: string
  backendType?: string
}

export type ShutdownRejectedMessage = {
  type: "shutdown_rejected"
  requestId: string
  from: string
  reason: string
  timestamp: string
}

export type TaskAssignmentMessage = {
  type: "task_assignment"
  taskId: string
  subject: string
  description: string
  assignedBy: string
  timestamp: string
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text) as unknown
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

function stringField(value: unknown): value is string {
  return typeof value === "string"
}

export function isPlanApprovalRequest(text: string): PlanApprovalRequestMessage | null {
  const value = parseObject(text)
  if (!value || value.type !== "plan_approval_request") return null
  if (!stringField(value.from) || !stringField(value.timestamp) || !stringField(value.planFilePath) || !stringField(value.planContent) || !stringField(value.requestId)) return null
  return value as unknown as PlanApprovalRequestMessage
}

export function isPlanApprovalResponse(text: string): PlanApprovalResponseMessage | null {
  const value = parseObject(text)
  if (!value || value.type !== "plan_approval_response") return null
  if (!stringField(value.requestId) || typeof value.approved !== "boolean" || !stringField(value.timestamp)) return null
  if (value.feedback !== undefined && !stringField(value.feedback)) return null
  return value as unknown as PlanApprovalResponseMessage
}

export function isShutdownRequest(text: string): ShutdownRequestMessage | null {
  const value = parseObject(text)
  if (!value || value.type !== "shutdown_request") return null
  if (!stringField(value.requestId) || !stringField(value.from) || !stringField(value.timestamp)) return null
  if (value.reason !== undefined && !stringField(value.reason)) return null
  return value as unknown as ShutdownRequestMessage
}

export function isShutdownApproved(text: string): ShutdownApprovedMessage | null {
  const value = parseObject(text)
  if (!value || value.type !== "shutdown_approved") return null
  if (!stringField(value.requestId) || !stringField(value.from) || !stringField(value.timestamp)) return null
  return value as unknown as ShutdownApprovedMessage
}

export function isShutdownRejected(text: string): ShutdownRejectedMessage | null {
  const value = parseObject(text)
  if (!value || value.type !== "shutdown_rejected") return null
  if (!stringField(value.requestId) || !stringField(value.from) || !stringField(value.reason) || !stringField(value.timestamp)) return null
  return value as unknown as ShutdownRejectedMessage
}

export function isTaskAssignment(text: string): TaskAssignmentMessage | null {
  const value = parseObject(text)
  if (!value || value.type !== "task_assignment") return null
  if (!stringField(value.taskId) || !stringField(value.subject) || !stringField(value.description) || !stringField(value.assignedBy) || !stringField(value.timestamp)) return null
  return value as unknown as TaskAssignmentMessage
}

export function isIdleNotification(text: string) {
  const value = parseObject(text)
  if (!value || value.type !== "idle_notification") return null
  return {
    type: "idle_notification" as const,
    completedTaskId: stringField(value.completedTaskId) ? value.completedTaskId : undefined,
    completedStatus: stringField(value.completedStatus) ? value.completedStatus : undefined,
    summary: stringField(value.summary) ? value.summary : undefined,
  }
}
