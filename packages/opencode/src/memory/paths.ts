import path from "path"
import os from "os"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Global } from "@opencode-ai/core/global"
import type { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import type { InstanceContext } from "@/project/instance-context"
import { projectKey } from "@opencode-ai/core/memory/paths"
import { MemoryValidate } from "./validate"

export const ENTRYPOINT_NAME = "MEMORY.md"
export const MAX_SANITIZED_LENGTH = 200

function envTruthy(value: string | undefined) {
  return value === "1" || value?.toLowerCase() === "true"
}

function envDefinedFalsy(value: string | undefined) {
  return value !== undefined && (value === "0" || value.toLowerCase() === "false")
}

export function enabled(config: ConfigV1.Info) {
  const disabled = process.env.STODEX_DISABLE_AUTO_MEMORY
  if (envTruthy(disabled)) return false
  if (envDefinedFalsy(disabled)) return true
  return config.autoMemoryEnabled ?? true
}

export function dreamEnabled(config: ConfigV1.Info) {
  return config.autoDreamEnabled ?? true
}

export function base() {
  return process.env.STODEX_REMOTE_MEMORY_DIR ?? Global.make().config
}

export function sanitize(name: string) {
  const sanitized = name.replace(/[^a-zA-Z0-9]/g, "-")
  if (sanitized.length <= MAX_SANITIZED_LENGTH) return sanitized
  return `${sanitized.slice(0, MAX_SANITIZED_LENGTH)}-${Bun.hash(name).toString(36)}`
}

export function projectRoot(instance: InstanceContext) {
  return instance.project.worktree || instance.worktree || instance.directory
}

export function project(instance: InstanceContext) {
  return path.join(base(), "projects", projectKey(projectRoot(instance)))
}

function currentProject(instance: InstanceContext) {
  return path.join(base(), "projects", sanitize(instance.directory))
}

export function validate(raw: string | undefined, expandTilde: boolean) {
  if (!raw) return
  const candidate = (() => {
    if (!expandTilde || (!raw.startsWith("~/") && !raw.startsWith("~\\"))) return raw
    const rest = raw.slice(2)
    const normalized = path.normalize(rest || ".")
    if (normalized === "." || normalized === "..") return
    return path.join(os.homedir(), rest)
  })()
  if (!candidate) return
  const normalized = path.normalize(candidate).replace(/[/\\]+$/, "")
  if (
    !path.isAbsolute(normalized) ||
    normalized.length < 3 ||
    /^[A-Za-z]:$/.test(normalized) ||
    normalized.startsWith("\\\\") ||
    normalized.startsWith("//") ||
    normalized.includes("\0")
  )
    return
  return (normalized + path.sep).normalize("NFC")
}

export function auto(input: { instance: InstanceContext; globalConfig: ConfigV1.Info }) {
  const override = validate(process.env.STODEX_MEMORY_PATH_OVERRIDE, false)
  if (override) return override
  const configured = validate(input.globalConfig.autoMemoryDirectory, true)
  if (configured) return configured
  return (path.join(project(input.instance), "memory") + path.sep).normalize("NFC")
}

export function entrypoint(input: { instance: InstanceContext; globalConfig: ConfigV1.Info }) {
  return path.join(auto(input), ENTRYPOINT_NAME)
}

export function team(input: { instance: InstanceContext; globalConfig: ConfigV1.Info }) {
  return (path.join(auto(input), "team") + path.sep).normalize("NFC")
}

export function session(input: { instance: InstanceContext; sessionID: string }) {
  // Session IDs are exact identities; normalizing one can merge two sessions' notes.
  return (
    path.join(
      currentProject(input.instance).normalize("NFC"),
      MemoryValidate.sessionName(input.sessionID),
      "session-memory",
    ) + path.sep
  )
}

export function sessionSummary(input: { instance: InstanceContext; sessionID: string }) {
  return path.join(session(input), "summary.md")
}

export function transcripts(instance: InstanceContext) {
  return currentProject(instance)
}

export function localStore() {
  return path.join(base(), "local-memory")
}

export function agentName(name: string) {
  const sanitized = name.replaceAll(":", "-")
  if (
    !sanitized ||
    sanitized === "." ||
    sanitized === ".." ||
    sanitized.includes("/") ||
    sanitized.includes("\\") ||
    sanitized.includes("\0") ||
    path.isAbsolute(sanitized)
  ) {
    throw new Error(`Invalid agent name for memory path: ${name}`)
  }
  return sanitized
}

export function agent(input: { instance: InstanceContext; name: string; scope: "user" | "project" | "local" }) {
  if (input.scope === "user") return path.join(base(), "agent-memory", agentName(input.name))
  if (input.scope === "project")
    return path.join(input.instance.directory, ".stodex", "agent-memory", agentName(input.name))
  if (process.env.STODEX_REMOTE_MEMORY_DIR) {
    return path.join(
      process.env.STODEX_REMOTE_MEMORY_DIR,
      "projects",
      projectKey(projectRoot(input.instance)),
      "agent-memory-local",
      agentName(input.name),
    )
  }
  return path.join(input.instance.directory, ".stodex", "agent-memory-local", agentName(input.name))
}

export function agentSnapshots(instance: InstanceContext) {
  return path.join(instance.directory, ".stodex", "agent-memory-snapshots")
}

export function contains(root: string, target: string) {
  const relative = path.relative(path.resolve(root), path.resolve(target))
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

export * as MemoryPaths from "./paths"
