import { splitCommandWithOperators } from "../session/shell-command-parser"

const ENV_VAR_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const SAFE_ENV_VARS = new Set([
  "GOEXPERIMENT", "GOOS", "GOARCH", "CGO_ENABLED", "GO111MODULE",
  "RUST_BACKTRACE", "RUST_LOG", "NODE_ENV", "PYTHONUNBUFFERED",
  "PYTHONDONTWRITEBYTECODE", "PYTEST_DISABLE_PLUGIN_AUTOLOAD", "PYTEST_DEBUG",
  "ANTHROPIC_API_KEY", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_TIME",
  "CHARSET", "TERM", "COLORTERM", "NO_COLOR", "FORCE_COLOR", "TZ", "LS_COLORS",
  "LSCOLORS", "GREP_COLOR", "GREP_COLORS", "GCC_COLORS", "TIME_STYLE", "BLOCK_SIZE",
  "BLOCKSIZE",
])
const BARE_PREFIX_DENY = new Set([
  "sh", "bash", "zsh", "fish", "csh", "tcsh", "ksh", "dash", "cmd", "powershell",
  "pwsh", "env", "xargs", "nice", "stdbuf", "nohup", "timeout", "time", "sudo", "doas", "pkexec",
])

/** Claude's safe reusable BashArity prefix for an `always` permission rule. */
export function reusableCommandPrefix(command: string) {
  const tokens = command.trim().split(/\s+/).filter(Boolean)
  let index = 0
  while (index < tokens.length && ENV_VAR_ASSIGNMENT.test(tokens[index]!)) {
    const name = tokens[index]!.slice(0, tokens[index]!.indexOf("="))
    if (!SAFE_ENV_VARS.has(name)) return undefined
    index += 1
  }
  const executable = tokens[index]
  const subcommand = tokens[index + 1]
  if (!executable || !subcommand || BARE_PREFIX_DENY.has(executable)) return undefined
  if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(subcommand)) return undefined
  return `${executable} ${subcommand}`
}

/**
 * Claude Code's BashTool interprets exit codes according to the command that
 * produced the final pipeline/compound-command status. Several Unix tools
 * intentionally use non-zero values for ordinary results (for example grep's
 * "no matches" result), so treating every non-zero code as an error loses
 * information and produces misleading model output.
 */
export type CommandSemantic = (
  exitCode: number,
  stdout: string,
  stderr: string,
) => {
  isError: boolean
  message?: string
}

const DEFAULT_SEMANTIC: CommandSemantic = (exitCode) => ({
  isError: exitCode !== 0,
  message: exitCode !== 0 ? `Command failed with exit code ${exitCode}` : undefined,
})

const COMMAND_SEMANTICS = new Map<string, CommandSemantic>([
  [
    "grep",
    (exitCode) => ({
      isError: exitCode >= 2,
      message: exitCode === 1 ? "No matches found" : undefined,
    }),
  ],
  [
    "rg",
    (exitCode) => ({
      isError: exitCode >= 2,
      message: exitCode === 1 ? "No matches found" : undefined,
    }),
  ],
  [
    "find",
    (exitCode) => ({
      isError: exitCode >= 2,
      message: exitCode === 1 ? "Some directories were inaccessible" : undefined,
    }),
  ],
  [
    "diff",
    (exitCode) => ({
      isError: exitCode >= 2,
      message: exitCode === 1 ? "Files differ" : undefined,
    }),
  ],
  [
    "test",
    (exitCode) => ({
      isError: exitCode >= 2,
      message: exitCode === 1 ? "Condition is false" : undefined,
    }),
  ],
  [
    "[",
    (exitCode) => ({
      isError: exitCode >= 2,
      message: exitCode === 1 ? "Condition is false" : undefined,
    }),
  ],
])

const extractBaseCommand = (command: string) => command.trim().split(/\s+/)[0] || ""

/**
 * Match Claude's deliberately heuristic final-command selection. This is
 * presentation-only; permission/security checks must continue using the
 * structured shell boundary.
 */
const heuristicallyExtractBaseCommand = (command: string) => {
  const segments = splitCommandWithOperators(command)
  return extractBaseCommand(segments[segments.length - 1] || command)
}

export function interpretBashCommandResult(
  command: string,
  exitCode: number,
  stdout: string,
  stderr: string,
) {
  const semantic = COMMAND_SEMANTICS.get(heuristicallyExtractBaseCommand(command)) ?? DEFAULT_SEMANTIC
  return semantic(exitCode, stdout, stderr)
}
