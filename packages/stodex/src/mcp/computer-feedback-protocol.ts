// Negotiated only by the bundled Windows controller. The opaque ID owns
// visual feedback between tool calls and grants no input capability.
export const desktopFeedbackCapability = "io.stodex/desktop-feedback"
export const desktopFeedbackEnded = "notifications/stodex/desktop-feedback-ended"
export const desktopJianyingExportCapability = "io.stodex/jianying-export-v1"

export function isJianyingExportRequest(scope: unknown, platform: NodeJS.Platform, operation: string, button?: unknown) {
  if (scope === undefined) return false
  if (platform !== "win32" || scope !== "jianying-export") throw new Error("Unsupported Jianying export scope.")
  if (!["actions", "launch_app", "list_windows", "inspect_window", "capture_window", "click_control", "set_text", "click_point", "hover_point", "drag_pointer", "scroll_window"].includes(operation) ||
    (operation === "click_point" && button !== "left")) {
    throw new Error("This operation is unavailable in Jianying export. Use the editor's visible controls.")
  }
  return true
}
