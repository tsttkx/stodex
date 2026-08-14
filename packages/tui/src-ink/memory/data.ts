import { access, stat } from "node:fs/promises"
import path from "node:path"
import type { MemoryFileInfo, MemoryPanelData, MemoryPanelSource } from "./types"

const ENTRYPOINT = "MEMORY.md"

export async function buildMemoryPanelData(input: MemoryPanelSource): Promise<MemoryPanelData> {
  const autoMemoryPath = autoPath(input)
  const files = await memoryFiles(input)
  return {
    paths: input.paths,
    canonicalProjectRoot: input.canonicalProjectRoot,
    files,
    agents: input.agents,
    autoMemoryPath,
    lastDreamAt: await stat(path.join(autoMemoryPath, ".consolidate-lock"))
      .then((value) => value.mtimeMs)
      .catch(() => 0),
    autoMemoryEnabled: resolveAutoMemoryEnabled(
      input.globalConfig.autoMemoryEnabled,
      process.env.STODEX_DISABLE_AUTO_MEMORY,
    ),
    autoDreamEnabled: input.globalConfig.autoDreamEnabled ?? true,
  }
}

export function agentMemoryPath(input: {
  paths: MemoryPanelData["paths"]
  canonicalProjectRoot: string
  name: string
  scope: "user" | "project" | "local"
}) {
  const name = agentMemoryName(input.name)
  if (input.scope === "user") return path.join(memoryBase(input.paths.config), "agent-memory", name)
  if (input.scope === "project") return path.join(input.paths.directory, ".stodex", "agent-memory", name)
  if (process.env.STODEX_REMOTE_MEMORY_DIR) {
    return path.join(
      process.env.STODEX_REMOTE_MEMORY_DIR,
      "projects",
      sanitize(input.canonicalProjectRoot),
      "agent-memory-local",
      name,
    )
  }
  return path.join(input.paths.directory, ".stodex", "agent-memory-local", name)
}

function agentMemoryName(value: string) {
  const name = value.replaceAll(":", "-")
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0") ||
    path.isAbsolute(name)
  ) {
    throw new Error(`Invalid agent name for memory path: ${value}`)
  }
  return name
}

async function memoryFiles(input: MemoryPanelSource) {
  const result: MemoryFileInfo[] = []
  const seen = new Set<string>()
  const add = async (file: Omit<MemoryFileInfo, "exists">, includeMissing = false) => {
    const normalized = path.resolve(file.path)
    if (seen.has(normalized)) return
    const exists = await access(normalized).then(() => true).catch(() => false)
    if (!exists && !includeMissing) return
    seen.add(normalized)
    result.push({ ...file, path: normalized, exists })
  }

  const userMemoryPath = path.join(input.paths.config, "AGENTS.md")
  await add({ path: userMemoryPath, type: "User", description: "Saved in ~/.config/stodex/AGENTS.md" }, true)

  const projectDirs = directories(input.paths.worktree, input.paths.directory)
  for (const directory of projectDirs) {
    await add({
      path: path.join(directory, "AGENTS.md"),
      type: "Project",
      isNested: directory !== input.paths.directory && directory !== input.paths.worktree,
      description: directory === input.paths.directory
        ? `${await inGit(input.paths.worktree) ? "Checked in at" : "Saved in"} ./AGENTS.md`
        : "dynamically loaded",
    })
  }

  const projectMemoryPath = path.join(input.paths.directory, "AGENTS.md")
  await add({
    path: projectMemoryPath,
    type: "Project",
    description: `${await inGit(input.paths.worktree) ? "Checked in at" : "Saved in"} ./AGENTS.md`,
  }, true)

  const instructions = input.projectConfig.instructions ?? []
  for (const instruction of instructions) {
    if (instruction.startsWith("http://") || instruction.startsWith("https://")) continue
    const expanded = instruction.startsWith("~/") || instruction.startsWith("~\\")
      ? path.join(input.paths.home, instruction.slice(2))
      : instruction
    if (!hasGlob(expanded)) {
      await add({
        path: path.isAbsolute(expanded) ? expanded : path.join(input.paths.directory, expanded),
        type: "Project",
        description: "configured instruction",
      })
      continue
    }
    const pattern = path.isAbsolute(expanded) ? path.relative(input.paths.directory, expanded) : expanded
    const matches = Array.fromAsync(new Bun.Glob(pattern.replaceAll("\\", "/")).scan({
      cwd: input.paths.directory,
      absolute: true,
      onlyFiles: true,
      followSymlinks: false,
    }))
    for (const match of await matches) {
      await add({ path: match, type: "Project", description: "configured instruction" })
    }
  }

  return result
}

function autoPath(input: MemoryPanelSource) {
  const override = validate(process.env.STODEX_MEMORY_PATH_OVERRIDE, input.paths.home, false)
  if (override) return override
  const configured = validate(input.globalConfig.autoMemoryDirectory, input.paths.home, true)
  if (configured) return configured
  return path.join(memoryBase(input.paths.config), "projects", sanitize(input.canonicalProjectRoot), "memory")
}

function memoryBase(config: string) {
  return process.env.STODEX_REMOTE_MEMORY_DIR ?? config
}

function sanitize(value: string) {
  const sanitized = value.replace(/[^a-zA-Z0-9]/g, "-")
  if (sanitized.length <= 200) return sanitized
  return `${sanitized.slice(0, 200)}-${Bun.hash(value).toString(36)}`
}

function validate(raw: string | undefined, home: string, expandTilde: boolean) {
  if (!raw) return
  const candidate = (() => {
    if (!expandTilde || (!raw.startsWith("~/") && !raw.startsWith("~\\"))) return raw
    const rest = raw.slice(2)
    const normalized = path.normalize(rest || ".")
    if (normalized === "." || normalized === "..") return
    return path.join(home, rest)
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
  ) return
  return normalized.normalize("NFC")
}

function directories(worktree: string, directory: string) {
  const root = path.resolve(worktree)
  const target = path.resolve(directory)
  if (target !== root && !target.startsWith(root + path.sep)) return [target]
  const result = [target]
  for (let current = path.dirname(target); current !== root && current.startsWith(root + path.sep); current = path.dirname(current)) {
    result.push(current)
  }
  if (!result.includes(root)) result.push(root)
  return result.reverse()
}

function hasGlob(value: string) {
  return /[*?\[\]{}]/.test(value)
}

async function inGit(worktree: string) {
  return access(path.join(worktree, ".git")).then(() => true).catch(() => false)
}

export const memoryEntrypointName = ENTRYPOINT

export function resolveAutoMemoryEnabled(configured: boolean | undefined, disabled: string | undefined) {
  if (disabled === "1" || disabled?.toLowerCase() === "true") return false
  if (disabled === "0" || disabled?.toLowerCase() === "false") return true
  return configured ?? true
}
