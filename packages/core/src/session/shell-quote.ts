import { type ParseEntry, parse } from "shell-quote"

export type ShellParseResult =
  | { success: true; tokens: ParseEntry[] }
  | { success: false; error: string }

/** Claude's shell-quote boundary with product telemetry removed. */
export function tryParseShellCommand(
  command: string,
  env?: Record<string, string | undefined> | ((key: string) => string | undefined),
): ShellParseResult {
  try {
    return { success: true, tokens: parse(command, env) }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : "Unknown parse error",
    }
  }
}
