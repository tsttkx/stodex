import path from "node:path"
import type { PermissionV1 } from "@opencode-ai/core/v1/permission"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { MemoryPaths } from "@/memory/paths"
import type { InstanceContext } from "@/project/instance-context"
import type { SessionID } from "@/session/schema"
import { MemoryShellReadOnly } from "@/memory/shell-read-only"
import type { CanUseToolFn } from "@/session/forked-agent"
import type { CacheSafeParams } from "@/session/forked-agent"

export interface Input {
  sessionID: SessionID
  messages: SessionV1.WithParts[]
  memoryDir: string
  worktree: string
}

export interface Context {
  extraction: Input
  instance: InstanceContext
  user: SessionV1.User
  cacheSafeParams: CacheSafeParams
}

interface State {
  running: boolean
  cursor?: string
  pending?: Context
}

const states = new Map<string, State>()

export function enqueue(input: Context) {
  const existing = states.get(input.extraction.sessionID)
  if (existing?.running) {
    existing.pending = input
    return false
  }
  states.set(input.extraction.sessionID, { ...existing, running: true, pending: undefined })
  return true
}

export function next(sessionID: string) {
  const state = states.get(sessionID)
  if (!state?.pending) {
    if (state) state.running = false
    return
  }
  const pending = state.pending
  state.pending = undefined
  return pending
}

export function release(sessionID: string) {
  const state = states.get(sessionID)
  if (state) state.running = false
}

export function count(input: Input) {
  const cursor = states.get(input.sessionID)?.cursor
  const index = cursor ? input.messages.findIndex((message) => message.info.id === cursor) : -1
  return input.messages.slice(index >= 0 ? index + 1 : 0).filter(modelVisible).length
}

export function hasDirectWrite(input: Input) {
  const cursor = states.get(input.sessionID)?.cursor
  const index = cursor ? input.messages.findIndex((message) => message.info.id === cursor) : -1
  return input.messages.slice(index >= 0 ? index + 1 : 0).some((message) =>
    message.info.role === "assistant"
      ? message.parts.some((part) => {
          if (part.type !== "tool") return false
          if (part.tool !== "write" && part.tool !== "edit") return false
          const target = filePath(part.state.input)
          if (!target) return false
          return MemoryPaths.contains(input.memoryDir, path.isAbsolute(target) ? target : path.resolve(input.worktree, target))
        })
      : false,
  )
}

export function writtenPaths(messages: SessionV1.WithParts[]) {
  return Array.from(
    new Set(
      messages.flatMap((message) =>
        message.info.role === "assistant"
          ? message.parts.flatMap((part) => {
              if (part.type !== "tool" || (part.tool !== "write" && part.tool !== "edit")) return []
              const target = filePath(part.state.input)
              return target ? [target] : []
            })
          : [],
      ),
    ),
  )
}

export function advance(input: Input) {
  const last = input.messages.at(-1)?.info.id
  if (last) states.get(input.sessionID)!.cursor = last
}

export function permissions(worktree: string, memoryDir: string): PermissionV1.Ruleset {
  const relative = path.relative(worktree, path.join(memoryDir, "*"))
  const absolute = path.join(memoryDir, "*")
  return [
    { permission: "*", pattern: "*", action: "deny" },
    { permission: "read", pattern: "*", action: "allow" },
    { permission: "grep", pattern: "*", action: "allow" },
    { permission: "glob", pattern: "*", action: "allow" },
    { permission: "bash", pattern: "*", action: "allow" },
    { permission: "external_directory", pattern: absolute, action: "allow" },
    { permission: "edit", pattern: "*", action: "deny" },
    { permission: "edit", pattern: relative, action: "allow" },
  ]
}

/** CCB createAutoMemCanUseTool, adapted to Stodex tool names and paths. */
export function canUseTool(worktree: string, memoryDir: string): CanUseToolFn {
  return async (tool, input) => {
    if (["read", "grep", "glob"].includes(tool.name)) return { behavior: "allow", updatedInput: input }
    if (tool.name === "bash" && typeof input.command === "string" && MemoryShellReadOnly.check(input.command)) {
      return { behavior: "allow", updatedInput: input }
    }
    if (["edit", "write"].includes(tool.name)) {
      const target = filePath(input)
      if (
        target &&
        MemoryPaths.contains(memoryDir, path.isAbsolute(target) ? target : path.resolve(worktree, target))
      ) {
        return { behavior: "allow", updatedInput: input }
      }
    }
    return {
      behavior: "deny",
      message: `only read, grep, glob, read-only bash, and edit/write within ${memoryDir} are allowed`,
    }
  }
}

export function reset(sessionID?: string) {
  if (sessionID) {
    states.delete(sessionID)
    return
  }
  states.clear()
}

function filePath(input: unknown) {
  if (typeof input !== "object" || input === null) return
  if ("filePath" in input && typeof input.filePath === "string") return input.filePath
  if ("file_path" in input && typeof input.file_path === "string") return input.file_path
}

function modelVisible(message: SessionV1.WithParts) {
  return !message.parts.some(
    (part) => part.type === "text" && part.metadata?.["memoryCommandOutput"] === true,
  )
}

export * as MemoryExtraction from "./extraction"
