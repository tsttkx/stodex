export * as MemoryPaths from "./paths"

import path from "node:path"

export const ENTRYPOINT_NAME = "MEMORY.md"

export function projectKey(directory: string) {
  // Keep existing memory locations until legacy directory ownership can be migrated safely.
  const sanitized = directory.replace(/[^a-zA-Z0-9]/g, "-")
  if (sanitized.length <= 200) return sanitized
  return `${sanitized.slice(0, 200)}-${Bun.hash(directory).toString(36)}`
}

export function enabled(configured: boolean | undefined, disabled = process.env.STODEX_DISABLE_AUTO_MEMORY) {
  if (disabled === "1" || disabled?.toLowerCase() === "true") return false
  if (disabled === "0" || disabled?.toLowerCase() === "false") return true
  return configured ?? true
}

export function agent(input: {
  config: string
  directory: string
  project: string
  name: string
  scope: "user" | "project" | "local"
}) {
  const name = input.name.replaceAll(":", "-")
  if (!name || name === "." || name === ".." || /[/\\\0]/.test(name) || path.isAbsolute(name))
    throw new Error(`Invalid agent name for memory path: ${input.name}`)
  const base = process.env.STODEX_REMOTE_MEMORY_DIR ?? input.config
  if (input.scope === "user") return path.join(base, "agent-memory", name)
  if (input.scope === "project") return path.join(input.directory, ".stodex", "agent-memory", name)
  if (process.env.STODEX_REMOTE_MEMORY_DIR)
    return path.join(base, "projects", projectKey(input.project), "agent-memory-local", name)
  return path.join(input.directory, ".stodex", "agent-memory-local", name)
}
