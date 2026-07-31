export function formatToolInput(input: Record<string, unknown>, omit?: string[]) {
  const primitives = Object.entries(input).filter(([key, value]) => {
    if (omit?.includes(key)) return false
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
  })
  if (primitives.length === 0) return ""
  return `[${primitives.map(([key, value]) => `${key}=${value}`).join(", ")}]`
}

/** Coordinator tool IDs stay unchanged; this only projects structured calls into concise UI labels. */
export function toolLabel(
  tool: string,
  values: Record<string, unknown>,
  metadata: Record<string, unknown> = {},
): string {
  if (tool === "coordinator_execution") {
    const mode = stringValue(values.mode) ?? "ensure"
    const action =
      (
        {
          ensure: "prepare",
          new: "create",
          list: "list",
          use: "switch",
          attach: "attach",
          import_legacy: "import legacy",
        } as Record<string, string>
      )[mode] ?? mode
    return joinToolLabel("Pipeline", action, mode === "new" ? conciseText(values.label) : undefined)
  }

  if (tool === "coordinator_graph") {
    const revision = numberValue(metadata.revision)
    if (!stringValue(values.source)) {
      return joinToolLabel("Blueprint", "inspect", revision === undefined ? undefined : `rev ${revision}`)
    }
    const source = concisePath(values.source) ?? "task graph"
    return joinToolLabel("Blueprint", "publish", revision === undefined ? source : `${source} → rev ${revision}`)
  }

  if (tool === "coordinator_control") {
    const action = stringValue(values.action) ?? "control"
    const taskAction = (
      { cancel_task: "cancel", retry_task: "retry", approve_task: "approve" } as Record<string, string>
    )[action]
    if (taskAction) return joinToolLabel("Task", taskAction, conciseText(values.task_id))
    return joinToolLabel("Pipeline", action === "cancel_execution" ? "cancel" : action.replace(/_/g, " "))
  }

  if (tool === "coordinator_tick") {
    if (stringValue(values.import_from)) return joinToolLabel("Blueprint", "import", concisePath(values.import_from))
    return joinToolLabel("Pipeline", "reconcile", stringValue(values.resume) ? "clarifications" : undefined)
  }

  if (tool === "coordinator_status") return "Pipeline · status"
  if (tool === "coordinator_listen") return "Pipeline · wait for workers"
  if (tool === "coordinator_operations") {
    return joinToolLabel("Operations", stringValue(values.action) ?? "list", conciseText(values.outbox_id))
  }
  if (tool === "coordinator_context_fetch") {
    const requests = Array.isArray(values.requests) ? values.requests.length : undefined
    return joinToolLabel(
      "Context",
      "load",
      requests === undefined ? undefined : `${requests} file${requests === 1 ? "" : "s"}`,
    )
  }
  if (tool === "coordinator_review_verdict") {
    return joinToolLabel("Review", stringValue(values.verdict), conciseText(metadata.taskID))
  }
  return `${tool} ${formatToolInput(values)}`.trimEnd()
}

export function summarizeShellCommand(command: string, limit = 100) {
  const lines = command
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const first = lines[0]?.replace(/\s+/g, " ") ?? ""
  const summary = lines.length > 1 ? `${first} …` : first
  if (summary.length <= limit) return summary
  return `${summary.slice(0, Math.max(1, limit - 1)).trimEnd()}…`
}

function joinToolLabel(...parts: Array<string | undefined>) {
  return parts.filter((part): part is string => Boolean(part)).join(" · ")
}

function conciseText(value: unknown) {
  const text = stringValue(value)?.trim()
  if (!text) return
  if (text.length <= 60) return text
  return `${text.slice(0, 59).trimEnd()}…`
}

function concisePath(value: unknown) {
  const normalized = stringValue(value)?.replaceAll("\\", "/")
  if (!normalized) return
  const executionRelative = normalized.match(/\.stodex\/executions\/[^/]+\/(.+)$/)?.[1]
  if (executionRelative) return executionRelative
  return normalized.split("/").at(-1) || normalized
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value : undefined
}

function numberValue(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}
