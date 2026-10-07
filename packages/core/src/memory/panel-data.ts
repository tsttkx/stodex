import { access, stat } from "node:fs/promises"
import path from "node:path"
import { MemoryPaths } from "@stodex-ai/core/memory/paths"
import type { MemoryFileInfo, MemoryPanelData, MemoryPanelSource } from "./panel-types"

const ENTRYPOINT = "MEMORY.md"

export async function buildMemoryPanelData<T extends MemoryPanelSource>(
  input: T,
): Promise<MemoryPanelData<T["paths"], T["agents"]>> {
  const autoMemoryPath = autoPath(input)
  const files = await memoryFiles(input, autoMemoryPath)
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
      input.projectConfig.autoMemoryEnabled ?? input.globalConfig.autoMemoryEnabled,
      process.env.STODEX_DISABLE_AUTO_MEMORY,
    ),
    autoDreamEnabled: input.projectConfig.autoDreamEnabled ?? input.globalConfig.autoDreamEnabled ?? true,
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
      MemoryPaths.projectKey(input.canonicalProjectRoot),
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

async function memoryFiles(input: MemoryPanelSource, autoMemoryPath: string) {
  const result: MemoryFileInfo[] = []
  const seen = new Set<string>()
  const add = async (file: Omit<MemoryFileInfo, "content" | "exists">, includeMissing = false) => {
    const normalized = path.resolve(file.path)
    if (seen.has(normalized)) return
    const exists = await access(normalized)
      .then(() => true)
      .catch(() => false)
    if (!exists && !includeMissing) return
    seen.add(normalized)
    const rawContent = exists
      ? await Bun.file(normalized)
          .text()
          .catch(() => "")
      : ""
    result.push({
      ...file,
      path: normalized,
      exists,
      content: file.type === "AutoMem" ? truncateEntrypointContent(rawContent) : rawContent,
    })
  }

  const userMemoryPath = path.join(input.paths.config, "STODEX.md")
  await add({ path: userMemoryPath, type: "User", description: "Saved in ~/.config/stodex/STODEX.md" }, true)

  const projectDirs = directories(input.paths.worktree, input.paths.directory)
  for (const directory of projectDirs) {
    await add({
      path: path.join(directory, "STODEX.md"),
      type: "Project",
      isNested: directory !== input.paths.directory && directory !== input.paths.worktree,
      description:
        directory === input.paths.directory
          ? `${(await inGit(input.paths.worktree)) ? "Checked in at" : "Saved in"} ./STODEX.md`
          : "dynamically loaded",
    })
    await add({
      path: path.join(directory, "STODEX.local.md"),
      type: "Local",
      isNested: directory !== input.paths.directory && directory !== input.paths.worktree,
      description: "user's private project instructions, not checked in",
    })
  }

  const projectMemoryPath = path.join(input.paths.directory, "STODEX.md")
  await add(
    {
      path: projectMemoryPath,
      type: "Project",
      description: `${(await inGit(input.paths.worktree)) ? "Checked in at" : "Saved in"} ./STODEX.md`,
    },
    true,
  )

  const instructions = input.projectConfig.instructions ?? []
  for (const instruction of instructions) {
    if (instruction.startsWith("http://") || instruction.startsWith("https://")) continue
    const expanded =
      instruction.startsWith("~/") || instruction.startsWith("~\\")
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
    const matches = Array.fromAsync(
      new Bun.Glob(pattern.replaceAll("\\", "/")).scan({
        cwd: input.paths.directory,
        absolute: true,
        onlyFiles: true,
        followSymlinks: false,
      }),
    )
    for (const match of await matches) {
      await add({ path: match, type: "Project", description: "configured instruction" })
    }
  }

  if (
    resolveAutoMemoryEnabled(
      input.projectConfig.autoMemoryEnabled ?? input.globalConfig.autoMemoryEnabled,
      process.env.STODEX_DISABLE_AUTO_MEMORY,
    )
  ) {
    await add({
      path: path.join(autoMemoryPath, ENTRYPOINT),
      type: "AutoMem",
      description: "user's auto-memory, persists across conversations",
    })
  }

  return result
}

function autoPath(input: MemoryPanelSource) {
  const override = validate(process.env.STODEX_MEMORY_PATH_OVERRIDE, input.paths.home, false)
  if (override) return override
  const configured = validate(input.globalConfig.autoMemoryDirectory, input.paths.home, true)
  if (configured) return configured
  return path.join(
    memoryBase(input.paths.config),
    "projects",
    MemoryPaths.projectKey(input.canonicalProjectRoot),
    "memory",
  )
}

function memoryBase(config: string) {
  return process.env.STODEX_REMOTE_MEMORY_DIR ?? config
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
  )
    return
  return normalized.normalize("NFC")
}

function directories(worktree: string, directory: string) {
  const root = path.resolve(worktree)
  const target = path.resolve(directory)
  if (target !== root && !target.startsWith(root + path.sep)) return [target]
  const result = [target]
  for (
    let current = path.dirname(target);
    current !== root && current.startsWith(root + path.sep);
    current = path.dirname(current)
  ) {
    result.push(current)
  }
  if (!result.includes(root)) result.push(root)
  return result.reverse()
}

function hasGlob(value: string) {
  return /[*?\[\]{}]/.test(value)
}

async function inGit(worktree: string) {
  return access(path.join(worktree, ".git"))
    .then(() => true)
    .catch(() => false)
}

export const memoryEntrypointName = ENTRYPOINT

export function resolveAutoMemoryEnabled(configured: boolean | undefined, disabled: string | undefined) {
  return MemoryPaths.enabled(configured, disabled)
}

function truncateEntrypointContent(raw: string) {
  const trimmed = raw.trim()
  const contentLines = trimmed.split("\n")
  const lineCount = contentLines.length
  const byteCount = trimmed.length
  const wasLineTruncated = lineCount > 200
  const wasByteTruncated = byteCount > 25_000
  if (!wasLineTruncated && !wasByteTruncated) return trimmed

  const lineTruncated = wasLineTruncated ? contentLines.slice(0, 200).join("\n") : trimmed
  const truncated = (() => {
    if (lineTruncated.length <= 25_000) return lineTruncated
    const cutAt = lineTruncated.lastIndexOf("\n", 25_000)
    return lineTruncated.slice(0, cutAt > 0 ? cutAt : 25_000)
  })()
  const reason = (() => {
    if (wasByteTruncated && !wasLineTruncated) {
      return `${formatFileSize(byteCount)} (limit: ${formatFileSize(25_000)}) — index entries are too long`
    }
    if (wasLineTruncated && !wasByteTruncated) return `${lineCount} lines (limit: 200)`
    return `${lineCount} lines and ${formatFileSize(byteCount)}`
  })()
  return `${truncated}\n\n> WARNING: ${ENTRYPOINT} is ${reason}. Only part of it was loaded. Keep index entries to one line under ~200 chars; move detail into topic files.`
}

function formatFileSize(sizeInBytes: number) {
  const kb = sizeInBytes / 1024
  if (kb < 1) return `${sizeInBytes} bytes`
  if (kb < 1024) return `${kb.toFixed(1).replace(/\.0$/, "")}KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb.toFixed(1).replace(/\.0$/, "")}MB`
  return `${(mb / 1024).toFixed(1).replace(/\.0$/, "")}GB`
}
