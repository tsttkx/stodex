import { extractHeredocs } from "../session/shell-heredoc"
import { tryParseShellCommand } from "../session/shell-quote"

export type BashSecurityIssue = {
  readonly check: string
  readonly message: string
}

const CONTROL_CHARACTERS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/
const UNICODE_WHITESPACE = /[\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]/
const SUBSTITUTIONS = [
  [/<\(/, "process substitution <()"],
  [/>\(/, "process substitution >()"],
  [/\$\(/, "$() command substitution"],
  [/\$\{/, "${} parameter substitution"],
  [/\$\[/, "$[] arithmetic expansion"],
  [/~\[/, "Zsh parameter expansion"],
] as const
const ZSH_DANGEROUS = new Set([
  "zmodload",
  "emulate",
  "sysopen",
  "sysread",
  "syswrite",
  "sysseek",
  "zpty",
  "ztcp",
  "zsocket",
  "mapfile",
  "zf_rm",
  "zf_mv",
  "zf_ln",
  "zf_chmod",
  "zf_chown",
  "zf_mkdir",
  "zf_rmdir",
  "zf_chgrp",
])

function extraction(command: string) {
  const processed = extractHeredocs(command, { quotedOnly: true }).processedCommand
  let withDoubleQuotes = ""
  let fullyUnquoted = ""
  let keepQuotes = ""
  let single = false
  let double = false
  let escaped = false
  for (const char of processed) {
    if (escaped) {
      escaped = false
      if (!single) withDoubleQuotes += char
      if (!single && !double) {
        fullyUnquoted += char
        keepQuotes += char
      }
      continue
    }
    if (char === "\\" && !single) {
      escaped = true
      if (!single) {
        withDoubleQuotes += char
        if (!double) {
          fullyUnquoted += char
          keepQuotes += char
        }
      }
      continue
    }
    if (char === "'" && !double) {
      single = !single
      keepQuotes += char
      continue
    }
    if (char === '"' && !single) {
      double = !double
      keepQuotes += char
      continue
    }
    if (!single) withDoubleQuotes += char
    if (!single && !double) {
      fullyUnquoted += char
      keepQuotes += char
    }
  }
  return { withDoubleQuotes, fullyUnquoted, keepQuotes }
}

function unescaped(content: string, target: string) {
  for (let index = 0; index < content.length; index++) {
    if (content[index] === "\\") {
      index++
      continue
    }
    if (content[index] === target) return true
  }
  return false
}

function issue(check: string, message: string): BashSecurityIssue {
  return { check, message }
}

export function bashSecurityIssue(command: string): BashSecurityIssue | undefined {
  if (CONTROL_CHARACTERS.test(command))
    return issue("control-characters", "Command contains non-printable control characters that could bypass security checks")
  if (UNICODE_WHITESPACE.test(command))
    return issue("unicode-whitespace", "Command contains Unicode whitespace that shell parsers handle inconsistently")

  const { withDoubleQuotes, fullyUnquoted, keepQuotes } = extraction(command)
  if (unescaped(withDoubleQuotes, "`")) return issue("command-substitution", "Command contains backticks (`) for command substitution")
  for (const [pattern, label] of SUBSTITUTIONS) {
    if (pattern.test(withDoubleQuotes)) return issue("command-substitution", `Command contains ${label}`)
  }
  if (/(?:^|\s)\$['"][^]*['"]/.test(command) || /(?:^|\s)(?:''|"")+\s*-/.test(command))
    return issue("obfuscated-flags", "Command contains quoting that can hide flag characters")
  if (/\$IFS|\$\{[^}]*IFS/.test(command)) return issue("ifs-injection", "Command contains IFS expansion which can bypass command validation")
  if (/\/proc\/.*\/environ/.test(command)) return issue("proc-environ", "Command accesses /proc/*/environ and may expose sensitive environment variables")
  if (/(?:[<>|]\s*\$[A-Za-z_]|\$[A-Za-z_][A-Za-z0-9_]*\s*[|<>])/.test(fullyUnquoted))
    return issue("dangerous-variable", "Command contains a variable in a redirection or pipe")
  if (/\bjq\b/.test(command) && /\bsystem\s*\(/.test(command))
    return issue("jq-system", "jq system() executes arbitrary commands")
  if (/\bjq\b/.test(command) && /(?:^|\s)(?:-f|--from-file|--rawfile|--slurpfile|-L|--library-path)(?:\s|$)/.test(command))
    return issue("jq-file-argument", "jq contains a file or library flag that can execute code or read arbitrary files")
  if (/\$'[^']*'/.test(command) || /\$"[^"]*"/.test(command))
    return issue("special-quoting", "Command contains ANSI-C or locale quoting that can hide characters")

  let single = false
  let double = false
  let escaped = false
  for (let index = 0; index < fullyUnquoted.length; index++) {
    const char = fullyUnquoted[index]
    if (escaped) {
      escaped = false
      continue
    }
    if (char === "\\" && !single) {
      const next = fullyUnquoted[index + 1]
      if (!double && (next === " " || next === "\t")) return issue("escaped-whitespace", "Command contains backslash-escaped whitespace that alters tokenization")
      if (!double && next && ";|&<>".includes(next)) return issue("escaped-operator", "Command contains a backslash before a shell operator that can hide command structure")
      escaped = true
      continue
    }
    if (char === "'" && !double) {
      single = !single
      continue
    }
    if (char === '"' && !single) {
      double = !double
      continue
    }
    if (!single && !double && (char === "<" || char === ">")) return issue("redirection", "Command contains redirection which can read or write arbitrary files")
    if (!single && !double && (char === "\r" || char === "\n")) {
      const nextLine = fullyUnquoted.slice(index + 1).split("\n", 1)[0] ?? ""
      if (nextLine.trim() && !nextLine.trim().startsWith("#")) return issue("newline", "Command contains a newline that can separate commands")
    }
  }

  const parsed = tryParseShellCommand(command)
  if (!parsed.success) return issue("parse-failure", "Command could not be parsed reliably and requires approval")
  if (/[{}]/.test(fullyUnquoted)) {
    const open = [...fullyUnquoted].filter((char) => char === "{").length
    const close = [...fullyUnquoted].filter((char) => char === "}").length
    if (open !== close || /\{[^{}]*(?:,|\.\.)[^{}]*\}/.test(fullyUnquoted))
      return issue("brace-expansion", "Command contains brace expansion that can alter command parsing")
  }
  if (/\S#/.test(keepQuotes.replace(/\$\{[^}]*\}/g, ""))) return issue("mid-word-hash", "Command contains a mid-word # parsed differently by shell parsers")

  const base = command.trim().split(/\s+/, 1)[0]?.replace(/^[A-Za-z_][A-Za-z0-9_]*=/, "") ?? ""
  if (ZSH_DANGEROUS.has(base)) return issue("zsh-dangerous-command", `Command uses Zsh-specific '${base}' which can bypass security checks`)
  return undefined
}

/**
 * Claude's primary Bash security path parses the command before permission
 * matching and fails closed when the parser cannot produce a trustworthy
 * command structure. Keep the existing synchronous validators as the
 * compatibility fallback, then add the AST gate before auto-allowing.
 */
export async function bashSecurityIssueAsync(command: string): Promise<BashSecurityIssue | undefined> {
  const { parseForSecurity } = await import("./bash-ast/ast")
  const parsed = await parseForSecurity(command)
  if (parsed.kind === "too-complex") {
    return issue("ast-too-complex", `Command requires approval because its shell structure is too complex to analyze: ${parsed.reason}`)
  }
  if (parsed.kind === "parse-unavailable") {
    return issue("ast-unavailable", "Command requires approval because its shell parser is unavailable")
  }
  return bashSecurityIssue(command)
}
