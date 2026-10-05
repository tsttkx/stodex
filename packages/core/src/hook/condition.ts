export * as HookCondition from "./condition"

import path from "node:path"
import { homedir } from "node:os"
import { ClaudePermissionUpdate } from "../permission/claude-update"

// Mirrors CCB's prepared per-tool matcher; parsing is shared by every handler
// for one event, and cannot grant or change a tool's execution permissions.
export async function prepare(toolName: string, input: unknown, cwd: string) {
  const name = ClaudePermissionUpdate.resolveToolName(toolName, [])
  const value = input && typeof input === "object" && !Array.isArray(input) ? input : {}
  const command = "command" in value && typeof value.command === "string" ? value.command : undefined
  const bash = name === "bash" && command !== undefined ? await prepareBash(command) : undefined
  const file =
    "path" in value
      ? value.path
      : "file_path" in value
        ? value.file_path
        : "filePath" in value
          ? value.filePath
          : undefined
  const target =
    typeof file === "string"
      ? path.resolve(cwd, file.startsWith("~/") ? path.join(homedir(), file.slice(2)) : file).replaceAll("\\", "/")
      : undefined
  return (condition: string) => {
    const opening = condition.indexOf("(")
    const closing = condition.length - 1
    const slashes = condition.slice(0, closing).match(/\\+$/)?.[0].length ?? 0
    const parsed =
      opening > 0 && condition[closing] === ")" && slashes % 2 === 0
        ? { name: condition.slice(0, opening), pattern: condition.slice(opening + 1, closing) }
        : { name: condition, pattern: undefined }
    if (ClaudePermissionUpdate.resolveToolName(parsed.name, []) !== name) return false
    if (parsed.pattern === undefined || parsed.pattern === "" || parsed.pattern === "*") return true
    const pattern = parsed.pattern.replace(/\\\(/g, "(").replace(/\\\)/g, ")").replace(/\\\\/g, "\\")
    if (bash) return bash(pattern)
    if (["read", "edit", "write"].includes(name) && target !== undefined) {
      const normalized = pattern.replaceAll("\\", "/")
      const absolute = normalized.startsWith("~/")
        ? path.join(homedir(), normalized.slice(2)).replaceAll("\\", "/")
        : normalized
      const candidate = path.isAbsolute(absolute)
        ? target
        : absolute.includes("/")
          ? path.relative(cwd, target).replaceAll("\\", "/")
          : path.basename(target)
      const glob = process.platform === "win32" ? absolute.toLowerCase() : absolute
      try {
        return new Bun.Glob(glob).match(process.platform === "win32" ? candidate.toLowerCase() : candidate)
      } catch {
        return false
      }
    }
    if ((name === "glob" || name === "grep") && "pattern" in value && typeof value.pattern === "string")
      return wildcard(pattern, value.pattern)
    return false
  }
}

async function prepareBash(command: string) {
  const { parseForSecurityFromAst, checkSemantics, containsAnyPlaceholder } = await import("../tool/bash-ast/ast")
  const { parseCommandRaw } = await import("../tool/bash-ast/parser")
  const root = await parseCommandRaw(command)
  if (root === null || typeof root === "symbol") return () => true
  const parsed = parseForSecurityFromAst(command, root)
  if (parsed.kind === "simple") {
    if (!checkSemantics(parsed.commands).ok) return () => true
    if (parsed.commands.some((entry) => entry.argv.some(containsAnyPlaceholder))) return () => true
    // Numeric expansion is validated, but argv contains its source expression,
    // not the integer Bash will pass. Do not skip argument-specific hooks.
    const pending = [root]
    while (pending.length > 0) {
      const node = pending.pop()!
      if (node.type === "arithmetic_expansion") return () => true
      pending.push(...node.children)
    }
    const commands = parsed.commands.map((entry) => entry.argv.join(" "))
    return (pattern: string) => {
      const prefix = pattern.match(/^(.+):\*$/)?.[1]
      return commands.some((entry) =>
        prefix === undefined ? wildcard(pattern, entry) : entry === prefix || entry.startsWith(`${prefix} `),
      )
    }
  }
  // Execution authorization deliberately rejects substitutions. Hook filters
  // can still compare static command names, including those inside $()/backticks.
  // Argument-specific patterns must run because their expanded text is unknown.
  if (parsed.kind !== "too-complex" || parsed.nodeType !== "command_substitution") return () => true
  const pending = [root]
  const names: string[] = []
  while (pending.length > 0) {
    const node = pending.pop()!
    if (node.type === "command") {
      const inspected = parseForSecurityFromAst(node.text, { ...root, text: node.text, children: [node] })
      if (inspected.kind === "simple" && !checkSemantics(inspected.commands).ok) return () => true
      if (inspected.kind === "too-complex" && inspected.nodeType !== "command_substitution") return () => true
    }
    if (node.type === "command_name") {
      if (!/^[\p{L}\p{N}_./:-]+$/u.test(node.text)) return () => true
      if (!checkSemantics([{ argv: [node.text], text: node.text, envVars: [], redirects: [] }]).ok) return () => true
      names.push(node.text)
    }
    for (const child of node.children) pending.push(child)
  }
  return (pattern: string) => {
    const prefix = pattern.match(/^([^\s*]+)(?: \*|:\*)$/)?.[1]
    return prefix === undefined || names.length === 0 || names.includes(prefix)
  }
}

function wildcard(pattern: string, input: string) {
  const tokens = pattern.trim().match(/\\[\\*]|[^]/g) ?? []
  const regex = tokens
    .map((token) =>
      token === "*"
        ? ".*"
        : (token === "\\*" || token === "\\\\" ? token.slice(1) : token).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    )
    .join("")
  const optional =
    regex.endsWith(" .*") && tokens.filter((token) => token === "*").length === 1
      ? regex.slice(0, -3) + "( .*)?"
      : regex
  return new RegExp(`^${optional}$`, "s").test(input)
}
