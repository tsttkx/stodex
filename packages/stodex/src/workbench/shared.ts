import path from "node:path"
import { mkdir, realpath } from "node:fs/promises"
import { Effect } from "effect"
import { personalMaterialsRoot } from "@stodex-ai/core/personal-materials"
import { Database } from "@stodex-ai/core/database/database"
import { ProjectDirectoryTable, ProjectTable } from "@stodex-ai/core/project/sql"
import { SessionTable } from "@stodex-ai/core/session/sql"
import { checkPath, importProjectDefinitions } from "./store"

export const sharedKind = (kind?: string) => kind === "workflow" || kind === "experience"
export const sharedPath = (data: string) => path.join(personalMaterialsRoot(data), "workbench")
const imports = new Map<string, Promise<void>>()

export async function sharedWorkbench(data: string, legacy?: string) {
  const root = await realpath(personalMaterialsRoot(data))
  const directory = path.join(root, "workbench")
  await checkPath(root, directory)
  await mkdir(directory, { recursive: true })
  if (!legacy || !path.isAbsolute(legacy) || !path.relative(legacy, directory)) return directory
  const key = JSON.stringify([directory, path.resolve(legacy)])
  const previous = imports.get(key)
  if (!previous) {
    const pending = importProjectDefinitions(legacy, directory).catch((error: NodeJS.ErrnoException) => {
      imports.delete(key)
      if (error.code !== "ENOENT") throw error
    })
    imports.set(key, pending)
    await pending
  } else await previous
  return directory
}

export const registeredWorkbenchDirectories = Effect.fn("Workbench.registeredDirectories")(function* (service: Database.Interface) {
  const locations = yield* Effect.all([
    service.db.select({ worktree: ProjectTable.worktree, sandboxes: ProjectTable.sandboxes }).from(ProjectTable).all(),
    service.db.select({ directory: ProjectDirectoryTable.directory }).from(ProjectDirectoryTable).all(),
    service.db.select({ directory: SessionTable.directory }).from(SessionTable).groupBy(SessionTable.directory).all(),
  ]).pipe(Effect.orDie)
  return new Set([...locations[0].flatMap(row => [row.worktree, ...row.sandboxes]), ...locations[1].map(row => row.directory), ...locations[2].map(row => row.directory)])
})

// Old releases stored definitions in registered project and session directories.
// Enumerate those locations once per database, never walk a user's drive.
export const knownWorkbench = Effect.fn("Workbench.legacyDefinitions")(function* (data: string, current: string) {
  const service = yield* Database.Service
  const directory = yield* Effect.promise(() => sharedWorkbench(data, current))
  const known = catalogs.get(service)
  if (known) {
    yield* Effect.promise(() => known)
    return directory
  }
  const sources = yield* registeredWorkbenchDirectories(service)
  const migration = (async () => {
    for (const source of sources) {
      if (source === "/" || source === current) continue
      await sharedWorkbench(data, source).catch((error: unknown) => {
        // One offline or damaged legacy project cannot hide the shared catalog.
        console.warn("Could not import legacy workbench definitions", source, error)
      })
    }
  })()
  catalogs.set(service, migration)
  yield* Effect.promise(() => migration)
  return directory
})

const catalogs = new WeakMap<Database.Interface, Promise<void>>()
