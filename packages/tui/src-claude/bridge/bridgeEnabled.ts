/**
 * Stodex does not run Claude's remote bridge service. Keep the copied UI's
 * feature check available so bridge indicators remain inert rather than
 * pulling the remote transport into the TUI.
 */
export function isBridgeEnabled() {
  return false
}

export function isEnvLessBridgeEnabled() {
  return false
}
