import { mkdir, readFile, stat, unlink, utimes, writeFile } from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import { makeRuntime } from "@/effect/run-service"

const LOCK_FILE = ".consolidate-lock"
const HOLDER_STALE_MS = 60 * 60 * 1000
const locks = makeRuntime(EffectFlock.Service, LayerNode.compile(EffectFlock.node))

function file(memoryRoot: string) {
  return path.join(memoryRoot, LOCK_FILE)
}

export async function readLastConsolidatedAt(memoryRoot: string) {
  return stat(file(memoryRoot))
    .then((value) => value.mtimeMs)
    .catch(() => 0)
}

export function tryAcquire(memoryRoot: string) {
  return locks.runPromise((flock) =>
    Effect.promise(async () => {
      const target = file(memoryRoot)
      const previous = await Promise.all([stat(target), readFile(target, "utf8")])
        .then(([value, raw]) => ({ mtimeMs: value.mtimeMs, holderPid: parse(raw) }))
        .catch(() => ({ mtimeMs: undefined, holderPid: undefined }))

      if (
        previous.mtimeMs !== undefined &&
        Date.now() - previous.mtimeMs < HOLDER_STALE_MS &&
        previous.holderPid !== undefined &&
        running(previous.holderPid)
      )
        return null

      await mkdir(memoryRoot, { recursive: true })
      await writeFile(target, String(process.pid))
      const verify = await readFile(target, "utf8").catch(() => "")
      if (parse(verify) !== process.pid) return null
      return previous.mtimeMs ?? 0
    }).pipe(flock.withLock("memory-dream-admission", memoryRoot)),
  )
}

export async function rollback(memoryRoot: string, priorMtime: number) {
  const target = file(memoryRoot)
  try {
    if (priorMtime === 0) {
      await unlink(target)
      return
    }
    await writeFile(target, "")
    const time = priorMtime / 1000
    await utimes(target, time, time)
  } catch {
    return
  }
}

export async function record(memoryRoot: string) {
  try {
    await mkdir(memoryRoot, { recursive: true })
    await writeFile(file(memoryRoot), String(process.pid))
  } catch {}
}

function parse(raw: string) {
  const value = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(value) ? value : undefined
}

function running(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export * as MemoryDreamLock from "./dream-lock"
