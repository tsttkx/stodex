import { existsSync, readFileSync, watch, type FSWatcher } from "node:fs"
import path from "node:path"
import { parseBindings } from "@anthropic/ink"
import type { KeybindingBlock, KeybindingsLoadResult } from "@anthropic/ink"
import { DEFAULT_BINDINGS } from "./defaultBindings"

type Options = {
  readonly configDirectory: string
  readonly directory?: string
  readonly overrides: Record<string, unknown>
}

type Runtime = {
  readonly load: () => KeybindingsLoadResult
  readonly subscribe: (callback: (result: KeybindingsLoadResult) => void) => () => void
  readonly initWatcher: () => void
  readonly setDirectory: (directory?: string) => void
  readonly dispose: () => void
}

export function createKeybindingRuntime(options: Options): Runtime {
  const subscribers = new Set<(result: KeybindingsLoadResult) => void>()
  const watchers: FSWatcher[] = []
  let timer: ReturnType<typeof setTimeout> | undefined

  let files = [
    path.join(options.configDirectory, "keybindings.json"),
    ...(options.directory ? [path.join(options.directory, ".stodex", "keybindings.json")] : []),
  ].filter((file, index, all) => all.indexOf(file) === index)

  const load = () => {
    const loaded = files.map(readBlocks)
    const blocks = applyOverrides(
      [...DEFAULT_BINDINGS, ...loaded.flatMap((result) => result.blocks)].map((block) => ({
        ...block,
        bindings: { ...block.bindings },
      })),
      options.overrides,
    )
    return { bindings: parseBindings(blocks), warnings: loaded.flatMap((result) => result.warnings) }
  }

  const reload = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      const result = load()
      for (const subscriber of subscribers) subscriber(result)
    }, 500)
  }

  const initWatcher = () => {
    if (watchers.length > 0) return
    for (const file of files) {
      const directory = path.dirname(file)
      if (!existsSync(directory)) continue
      watchers.push(
        watch(directory, (_event, name) => {
          if (name === null || name.toString() === path.basename(file)) reload()
        }),
      )
    }
  }

  return {
    load,
    subscribe: (callback) => {
      subscribers.add(callback)
      return () => subscribers.delete(callback)
    },
    initWatcher,
    setDirectory: (directory) => {
      const next = [
        path.join(options.configDirectory, "keybindings.json"),
        ...(directory ? [path.join(directory, ".stodex", "keybindings.json")] : []),
      ].filter((file, index, all) => all.indexOf(file) === index)
      if (next.length === files.length && next.every((file, index) => file === files[index])) return
      if (timer) clearTimeout(timer)
      for (const watcher of watchers) watcher.close()
      watchers.length = 0
      files = next
      initWatcher()
      const result = load()
      for (const subscriber of subscribers) subscriber(result)
    },
    dispose: () => {
      if (timer) clearTimeout(timer)
      for (const watcher of watchers) watcher.close()
      watchers.length = 0
      subscribers.clear()
    },
  }
}

function readBlocks(file: string) {
  if (!existsSync(file)) return { blocks: [] as KeybindingBlock[], warnings: [] as KeybindingsLoadResult["warnings"] }
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"))
    if (typeof parsed !== "object" || parsed === null || !("bindings" in parsed))
      return {
        blocks: [] as KeybindingBlock[],
        warnings: [
          {
            type: "parse_error" as const,
            severity: "error" as const,
            message: `${file} must contain a bindings array`,
          },
        ],
      }
    const value = (parsed as { bindings: unknown }).bindings
    if (!Array.isArray(value))
      return {
        blocks: [] as KeybindingBlock[],
        warnings: [
          { type: "parse_error" as const, severity: "error" as const, message: `${file} bindings must be an array` },
        ],
      }
    const blocks = value.filter(isBlock)
    if (blocks.length !== value.length)
      return {
        blocks,
        warnings: [
          {
            type: "parse_error" as const,
            severity: "error" as const,
            message: `${file} contains invalid binding blocks`,
          },
        ],
      }
    return { blocks, warnings: [] as KeybindingsLoadResult["warnings"] }
  } catch (error) {
    return {
      blocks: [] as KeybindingBlock[],
      warnings: [
        {
          type: "parse_error" as const,
          severity: "error" as const,
          message: `Failed to parse ${file}: ${String(error)}`,
        },
      ],
    }
  }
}

function isBlock(value: unknown): value is KeybindingBlock {
  if (typeof value !== "object" || value === null) return false
  const block = value as { context?: unknown; bindings?: unknown }
  return typeof block.context === "string" && typeof block.bindings === "object" && block.bindings !== null
}

function applyOverrides(blocks: KeybindingBlock[], overrides: Record<string, unknown>) {
  for (const [configuredAction, value] of Object.entries(overrides)) {
    const action = configuredAction.includes(":") ? configuredAction : configuredAction.replaceAll(".", ":")
    const target = blocks.find((candidate) => Object.values(candidate.bindings).includes(action)) ?? blocks[0]
    for (const block of blocks) {
      for (const [key, boundAction] of Object.entries(block.bindings)) {
        if (boundAction === action) delete block.bindings[key]
      }
    }
    if (typeof value === "string" && target) target.bindings[value] = action
  }
  return blocks
}
