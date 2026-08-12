function isEnvTruthy(value: string | undefined) {
  if (!value) return false
  return ["1", "true", "yes", "on"].includes(value.toLowerCase().trim())
}

function isEnvDefinedFalsy(value: string | undefined) {
  if (value === undefined || !value) return false
  return ["0", "false", "no", "off"].includes(value.toLowerCase().trim())
}

// Mirrors CCB's external-user fullscreen contract. Stodex does not ship the
// internal ant bootstrap or tmux debug services used by the upstream helper.
export function isFullscreenEnvEnabled() {
  if (isEnvDefinedFalsy(process.env.CLAUDE_CODE_NO_FLICKER)) return false
  if (isEnvTruthy(process.env.CLAUDE_CODE_NO_FLICKER)) return true
  return process.env.USER_TYPE === "ant"
}

export function isMouseTrackingEnabled() {
  return !isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_MOUSE)
}
