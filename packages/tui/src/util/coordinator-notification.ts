const STATUS = new Set(["completed", "blocked", "failed", "paused", "cancelled"])

export type CoordinatorNotification = {
  status: "completed" | "blocked" | "failed" | "paused" | "cancelled"
  summary: string
}

export function parseCoordinatorNotification(parts: readonly unknown[]): CoordinatorNotification | undefined {
  const text = parts.flatMap((part) => {
    if (!part || typeof part !== "object" || Array.isArray(part)) return []
    if (!("type" in part) || part.type !== "text") return []
    if (!("synthetic" in part) || part.synthetic !== true) return []
    if (!("text" in part) || typeof part.text !== "string") return []
    return [part.text]
  })[0]
  if (!text) return

  const match = text.match(
    /^<coordinator-event execution="[^"]+" status="([^"]+)">\r?\n([\s\S]*?)\r?\n<\/coordinator-event>$/,
  )
  if (!match || !STATUS.has(match[1])) return
  const first = match[2]
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
  if (!first) return

  const status = match[1] as CoordinatorNotification["status"]
  const summary =
    status === "completed" ? first.replace(/^执行实例 \S+ 已完成，/, "") : first.replace(/^执行实例 \S+ /, "")
  return {
    status,
    summary: summary.length <= 180 ? summary : `${summary.slice(0, 179).trimEnd()}…`,
  }
}
