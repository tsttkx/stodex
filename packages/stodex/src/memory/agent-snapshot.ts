import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { InstanceContext } from "@/project/instance-context"
import { MemoryPaths } from "@/memory/paths"

const SNAPSHOT_JSON = "snapshot.json"
const SYNCED_JSON = ".snapshot-synced.json"

export function directory(instance: InstanceContext, agent: string) {
  return join(MemoryPaths.agentSnapshots(instance), agent)
}

export async function check(input: {
  instance: InstanceContext
  agent: string
  scope: "user" | "project" | "local"
}) {
  const snapshot = await json(join(directory(input.instance, input.agent), SNAPSHOT_JSON), "updatedAt")
  if (!snapshot) return { action: "none" as const }
  const local = MemoryPaths.agent({ instance: input.instance, name: input.agent, scope: input.scope })
  const files = await readdir(local, { withFileTypes: true }).catch(() => [])
  if (!files.some((file) => file.isFile() && file.name.endsWith(".md"))) {
    return { action: "initialize" as const, snapshotTimestamp: snapshot }
  }
  const synced = await json(join(local, SYNCED_JSON), "syncedFrom")
  if (!synced || new Date(snapshot) > new Date(synced)) {
    return { action: "prompt-update" as const, snapshotTimestamp: snapshot }
  }
  return { action: "none" as const }
}

export async function initialize(input: {
  instance: InstanceContext
  agent: string
  scope: "user" | "project" | "local"
  snapshotTimestamp: string
}) {
  await copy(input)
  await mark(input)
}

export async function replace(input: {
  instance: InstanceContext
  agent: string
  scope: "user" | "project" | "local"
  snapshotTimestamp: string
}) {
  const local = MemoryPaths.agent({ instance: input.instance, name: input.agent, scope: input.scope })
  await readdir(local, { withFileTypes: true })
    .then((files) =>
      Promise.all(
        files
          .filter((file) => file.isFile() && file.name.endsWith(".md"))
          .map((file) => unlink(join(local, file.name))),
      ),
    )
    .catch(() => undefined)
  await copy(input)
  await mark(input)
}

export async function mark(input: {
  instance: InstanceContext
  agent: string
  scope: "user" | "project" | "local"
  snapshotTimestamp: string
}) {
  const local = MemoryPaths.agent({ instance: input.instance, name: input.agent, scope: input.scope })
  await mkdir(local, { recursive: true })
    .then(() => writeFile(join(local, SYNCED_JSON), JSON.stringify({ syncedFrom: input.snapshotTimestamp })))
    .catch(() => undefined)
}

async function copy(input: {
  instance: InstanceContext
  agent: string
  scope: "user" | "project" | "local"
}) {
  const snapshot = directory(input.instance, input.agent)
  const local = MemoryPaths.agent({ instance: input.instance, name: input.agent, scope: input.scope })
  await mkdir(local, { recursive: true })
    .then(() => readdir(snapshot, { withFileTypes: true }))
    .then((files) =>
      Promise.all(
        files
          .filter((file) => file.isFile() && file.name !== SNAPSHOT_JSON)
          .map(async (file) => writeFile(join(local, file.name), await readFile(join(snapshot, file.name), "utf8"))),
      ),
    )
    .catch(() => undefined)
}

async function json(file: string, key: "updatedAt" | "syncedFrom") {
  try {
    const value: unknown = JSON.parse(await readFile(file, "utf8"))
    if (typeof value !== "object" || value === null || !(key in value)) return
    const item = Object.entries(value).find(([name]) => name === key)?.[1]
    return typeof item === "string" && item.length ? item : undefined
  } catch {
    return
  }
}

export * as AgentMemorySnapshot from "./agent-snapshot"
