import { createHash } from "node:crypto"
import { stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

export const CLAUDE_FLAG_SETTINGS = "STODEX_CLAUDE_FLAG_SETTINGS"
export const CLAUDE_SETTING_SOURCES = "STODEX_CLAUDE_SETTING_SOURCES"
export const CLAUDE_ADD_DIRS = "STODEX_CLAUDE_ADD_DIRS"
export const CLAUDE_PERMISSION_DIRS = "STODEX_CLAUDE_PERMISSION_DIRS"

export type SettingSource = "userSettings" | "projectSettings" | "localSettings"
export type StartupStage = "settings" | "--setting-sources" | "--add-dir"

export class ClaudeRunStartupError extends Error {
  constructor(
    readonly stage: StartupStage,
    error: unknown,
  ) {
    super(error instanceof Error ? error.message : String(error), { cause: error })
  }
}

export function parseClaudeSettingSources(flag: string): SettingSource[] {
  if (flag === "") return []
  return flag.split(",").map((name) => {
    const value = name.trim()
    if (value === "user") return "userSettings"
    if (value === "project") return "projectSettings"
    if (value === "local") return "localSettings"
    throw new Error(`Invalid setting source: ${value}. Valid options are: user, project, local`)
  })
}

export async function prepareClaudeRunStartup(input: {
  directory: string
  settings?: string
  settingSources?: string
  addDirs: readonly string[]
}) {
  const settings =
    input.settings === undefined
      ? undefined
      : await loadClaudeFlagSettings(input.settings, input.directory).catch((error) =>
          Promise.reject(new ClaudeRunStartupError("settings", error)),
        )
  const sources =
    input.settingSources === undefined
      ? undefined
      : await Promise.resolve(input.settingSources)
          .then(parseClaudeSettingSources)
          .catch((error) => Promise.reject(new ClaudeRunStartupError("--setting-sources", error)))
  const explicit = await validateClaudeDirectories(input.addDirs, input.directory).catch((error) =>
    Promise.reject(new ClaudeRunStartupError("--add-dir", error)),
  )
  const configured = await validateClaudeDirectories(settings?.additionalDirectories ?? [], input.directory).catch(
    (error) => Promise.reject(new ClaudeRunStartupError("settings", error)),
  )

  setOrDelete(CLAUDE_FLAG_SETTINGS, settings?.path)
  setOrDelete(CLAUDE_SETTING_SOURCES, sources === undefined ? undefined : JSON.stringify(sources))
  setOrDelete(CLAUDE_ADD_DIRS, JSON.stringify(explicit.directories))
  setOrDelete(
    CLAUDE_PERMISSION_DIRS,
    JSON.stringify([...new Set([...explicit.directories, ...configured.directories])]),
  )
  for (const [name, value] of Object.entries(settings?.env ?? {})) process.env[name] = value

  return { warnings: [...explicit.warnings, ...configured.warnings] }
}

export async function loadClaudeFlagSettings(value: string, directory: string) {
  const trimmed = value.trim()
  const looksLikeJson = trimmed.startsWith("{") && trimmed.endsWith("}")
  const filepath = looksLikeJson
    ? path.join(os.tmpdir(), `claude-settings-${createHash("sha256").update(trimmed).digest("hex").slice(0, 16)}.json`)
    : path.resolve(directory, value)
  const content = looksLikeJson
    ? parseInlineSettings(trimmed)
    : await Bun.file(filepath)
        .text()
        .then(
          (text) => text,
          (error) => {
            if (isNotFound(error)) throw new Error(`Settings file not found: ${filepath}`)
            throw error
          },
        )
  if (looksLikeJson) await Bun.write(filepath, trimmed)
  const parsed = parseSettings(
    content,
    looksLikeJson ? "Invalid JSON provided to --settings" : `Invalid JSON in settings file: ${filepath}`,
  )
  return {
    path: filepath,
    env: stringRecord(parsed, "env"),
    additionalDirectories: stringArray(record(parsed, "permissions"), "additionalDirectories"),
  }
}

export async function validateClaudeDirectories(values: readonly string[], directory: string) {
  const results = await Promise.all(
    values.map(async (value) => {
      if (!value) return { warning: "Please provide a directory path." }
      const expanded =
        value === "~"
          ? os.homedir()
          : value.startsWith("~/") || value.startsWith("~\\")
            ? path.join(os.homedir(), value.slice(2))
            : value
      const absolute = path.resolve(directory, expanded)
      const info = await stat(absolute).then(
        (result) => result,
        (error) => (isMissingDirectory(error) ? undefined : Promise.reject(error)),
      )
      if (!info) return {}
      if (!info.isDirectory()) {
        return {
          warning: `${value} is not a directory. Did you mean to add the parent directory ${path.dirname(absolute)}?`,
        }
      }
      if (contains(directory, absolute)) return {}
      return { directory: absolute }
    }),
  )
  return {
    directories: results.flatMap((result) => (result.directory ? [result.directory] : [])),
    warnings: results.flatMap((result) => (result.warning ? [result.warning] : [])),
  }
}

function parseInlineSettings(value: string) {
  parseSettings(value, "Invalid JSON provided to --settings")
  return value
}

function parseSettings(value: string, message: string): unknown {
  try {
    return JSON.parse(value) as unknown
  } catch {
    throw new Error(message)
  }
}

function record(input: unknown, key: string) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined
  const value = Reflect.get(input, key)
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function stringArray(input: Record<string, unknown> | undefined, key: string) {
  const value = input?.[key]
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === "string")
}

function stringRecord(input: unknown, key: string) {
  const value = record(input, key)
  if (!value) return {}
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  )
}

function contains(parent: string, child: string) {
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function isNotFound(error: unknown) {
  return !!error && typeof error === "object" && Reflect.get(error, "code") === "ENOENT"
}

function isMissingDirectory(error: unknown) {
  if (!error || typeof error !== "object") return false
  const code = Reflect.get(error, "code")
  return code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM"
}

function setOrDelete(name: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[name]
    return
  }
  process.env[name] = value
}
