function isEnvTruthy(value: string | undefined) {
  if (!value) return false
  return ["1", "true", "yes", "on"].includes(value.toLowerCase().trim())
}

function isEnvDefinedFalsy(value: string | undefined) {
  if (value === undefined || !value) return false
  return ["0", "false", "no", "off"].includes(value.toLowerCase().trim())
}

// Stodex uses CCB's fullscreen UI by default. Keep CCB's explicit opt-out for
// terminals where the alternate screen or mouse tracking is unsuitable.
export function isFullscreenEnvEnabled() {
  if (isEnvDefinedFalsy(process.env.CLAUDE_CODE_NO_FLICKER)) return false
  if (isEnvTruthy(process.env.CLAUDE_CODE_NO_FLICKER)) return true
  return true
}

export function isMouseTrackingEnabled() {
  return !isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_MOUSE)
}
