import { isReadOnlyBashCommand } from "./bash-read-only"

// Worktree admission only needs to recognize literal filesystem reads. This is
// deliberately not a general PowerShell parser or a permission authorization.
const commands: Record<string, readonly string[]> = {
  "get-content": [
    "path",
    "literalpath",
    "raw",
    "encoding",
    "totalcount",
    "tail",
    "readcount",
    "delimiter",
    "wait",
    "force",
    "filter",
    "include",
    "exclude",
    "asbytestream",
  ],
  "get-childitem": [
    "path",
    "literalpath",
    "filter",
    "include",
    "exclude",
    "recurse",
    "depth",
    "force",
    "name",
    "file",
    "directory",
    "hidden",
    "readonly",
    "system",
    "attributes",
  ],
  "get-item": ["path", "literalpath", "filter", "include", "exclude", "force"],
  "test-path": ["path", "literalpath", "pathtype", "isvalid", "olderthan", "newerthan"],
  "resolve-path": ["path", "literalpath", "relative"],
  "get-location": [],
  "select-object": ["property", "excludeproperty", "expandproperty", "first", "last", "skip", "skiplast", "index", "unique", "wait"],
  "format-table": ["property", "autosize", "hidetableheaders", "wrap", "groupby", "view", "force"],
  "format-list": ["property", "groupby", "view", "force"],
  "select-string": [
    "path",
    "literalpath",
    "pattern",
    "simplematch",
    "casesensitive",
    "quiet",
    "list",
    "allmatches",
    "notmatch",
    "context",
    "encoding",
    "include",
    "exclude",
    "raw",
  ],
}
const aliases: Record<string, string> = {
  gc: "get-content",
  cat: "get-content",
  type: "get-content",
  gci: "get-childitem",
  dir: "get-childitem",
  ls: "get-childitem",
  gi: "get-item",
  gl: "get-location",
  pwd: "get-location",
  sls: "select-string",
  select: "select-object",
  ft: "format-table",
  fl: "format-list",
}
const literal = String.raw`(?:'(?:[^']|'')*'|"[^"]*"|[^\s"'|]+)`
const segment = new RegExp(`^\\s*${literal}(?:\\s+${literal})*\\s*$`)
const token = new RegExp(literal, "g")

export function isReadOnlyPowerShellCommand(command: string, cwd: string) {
  return check(command, cwd)
}

export function isReadOnlyPowerShellFileRead(command: string) {
  return check(command)
}

function check(command: string, cwd?: string) {
  // Reject substitutions, expressions, redirection, statement chaining and
  // escaped syntax even inside quotes. Unknown syntax stays on the write path.
  if (!command.trim() || /[$`();{}<>&@\r\n\u0085\u2028\u2029\0]/.test(command)) return false
  return command.split("|").every((part) => {
    if (!segment.test(part)) return false
    const words = part.match(token)!
    const name = words[0]!.toLowerCase()
    const flags = commands[aliases[name] ?? name]
    // These external tools have the same flags in both shells. Keep their
    // established read-only checks after rejecting PowerShell expressions.
    if (!flags)
      return (
        cwd !== undefined &&
        ["git", "rg", "gh", "docker", "fd", "fdfind"].includes(name) &&
        isReadOnlyBashCommand(part, cwd)
      )
    return words
      .slice(1)
      .every(
        (word) =>
          !word.startsWith("-") ||
          flags.includes(word.slice(1).toLowerCase()) ||
          ["-erroraction", "-warningaction", "-informationaction", "-verbose", "-debug"].includes(word.toLowerCase()),
      )
  })
}
