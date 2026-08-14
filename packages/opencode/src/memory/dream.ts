import path from "node:path"
import type { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { MemoryDreamLock } from "@/memory/dream-lock"

export interface Config {
  minHours: number
  minSessions: number
}

export const DEFAULT_CONFIG: Config = {
  minHours: 24,
  minSessions: 5,
}

const SESSION_SCAN_INTERVAL_MS = 10 * 60 * 1000
const scans = new Map<string, number>()

export async function due(memoryRoot: string, config = DEFAULT_CONFIG) {
  const lastAt = await MemoryDreamLock.readLastConsolidatedAt(memoryRoot)
  const hoursSince = (Date.now() - lastAt) / 3_600_000
  if (hoursSince < config.minHours) return
  const lastScanAt = scans.get(memoryRoot) ?? 0
  if (Date.now() - lastScanAt < SESSION_SCAN_INTERVAL_MS) return
  scans.set(memoryRoot, Date.now())
  return { lastAt, hoursSince, config }
}

export async function acquire(input: {
  memoryRoot: string
  currentSessionID: string
  sessionIDs: string[]
  due: NonNullable<Awaited<ReturnType<typeof due>>>
}) {
  const sessionIDs = input.sessionIDs.filter((sessionID) => sessionID !== input.currentSessionID)
  if (sessionIDs.length < input.due.config.minSessions) return
  const priorMtime = await MemoryDreamLock.tryAcquire(input.memoryRoot)
  if (priorMtime === null) return
  return { priorMtime, sessionIDs, hoursSince: input.due.hoursSince }
}

export function permissions(worktree: string, memoryRoot: string, transcriptDir: string): PermissionV1.Ruleset {
  return [
    { permission: "*", pattern: "*", action: "deny" },
    { permission: "read", pattern: "*", action: "allow" },
    { permission: "grep", pattern: "*", action: "allow" },
    { permission: "glob", pattern: "*", action: "allow" },
    { permission: "bash", pattern: "*", action: "allow" },
    { permission: "external_directory", pattern: path.join(memoryRoot, "*"), action: "allow" },
    { permission: "external_directory", pattern: path.join(transcriptDir, "*"), action: "allow" },
    { permission: "edit", pattern: "*", action: "deny" },
    { permission: "edit", pattern: path.relative(worktree, path.join(memoryRoot, "*")), action: "allow" },
  ]
}

export function reset() {
  scans.clear()
}

export * as MemoryDream from "./dream"
