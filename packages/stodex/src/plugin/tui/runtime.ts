/**
 * Legacy TUI plugin boundary.
 *
 * The Ink/CCB TUI does not expose the OpenTUI plugin surface. Keep the
 * boundary explicit so the CLI remains lazily loaded and older integrations
 * can be adapted without importing unsupported plugin services into the TUI.
 */
export function createLegacyTuiPluginHost() {
  return {
    start: async () => undefined,
    dispose: async () => undefined,
  }
}
