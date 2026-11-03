import path from "node:path"
import { lstat, realpath, readdir, mkdir, rename, unlink, link } from "node:fs/promises"
import { Effect } from "effect"
import { and, eq, sql } from "drizzle-orm"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { InstanceState } from "@/effect/instance-state"
import { Database } from "@stodex-ai/core/database/database"
import { SessionTable } from "@stodex-ai/core/session/sql"
import { Global } from "@stodex-ai/core/global"
import { KeyedMutex } from "@stodex-ai/core/effect/keyed-mutex"
import { buildMemoryPanelData, agentMemoryPath } from "@stodex-ai/core/memory/panel-data"
import { WebMemory } from "@stodex-ai/schema/web-memory"
import { ConflictError } from "@stodex-ai/protocol/errors"
import { InstanceHttpApi } from "../runtime-api"
import { WebMemoryError } from "../groups/web-memory"

const saves = KeyedMutex.makeUnsafe<string>()
const failure = (error: unknown) =>
  new WebMemoryError({ message: error instanceof Error ? error.message : String(error) })
const normalized = (value: string) =>
  process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value)
const inside = (root: string, file: string) =>
  normalized(file) === normalized(root) || normalized(file).startsWith(normalized(root) + path.sep)
const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT"

export const webMemoryHandlers = HttpApiBuilder.group(InstanceHttpApi, "webMemory", (handlers) =>
  Effect.gen(function* () {
    const config = yield* Config.Service
    const agents = yield* Agent.Service
    const database = yield* Database.Service
    const global = yield* Global.Service

    const panel = Effect.fn("WebMemory.panel")(function* () {
      const instance = yield* InstanceState.context
      const [projectConfig, globalConfig, agentList] = yield* Effect.all([
        config.get(),
        config.getGlobal(),
        agents.list(),
      ])
      const data = yield* Effect.tryPromise({
        try: () =>
          buildMemoryPanelData({
            paths: {
              home: global.home,
              config: global.config,
              directory: instance.directory,
              worktree: instance.worktree,
            },
            canonicalProjectRoot: instance.project.worktree,
            projectConfig,
            globalConfig,
            agents: agentList,
          }),
        catch: failure,
      })
      const folders: WebMemory.Folder[] = data.autoMemoryEnabled
        ? [
            { path: data.autoMemoryPath, label: "Auto-memory", scope: "auto" },
            ...agentList.flatMap((agent) =>
              agent.memory
                ? [
                    {
                      path: agentMemoryPath({
                        paths: data.paths,
                        canonicalProjectRoot: data.canonicalProjectRoot,
                        name: agent.name,
                        scope: agent.memory,
                      }),
                      label: agent.name,
                      scope: agent.memory,
                    },
                  ]
                : [],
            ),
          ]
        : []
      return { data, folders }
    })

    const authorize = Effect.fn("WebMemory.authorize")(function* (requested: string, folder = false) {
      if (!path.isAbsolute(requested) || requested.includes("\0"))
        return yield* new WebMemoryError({ message: "Memory path must be absolute" })
      const selected = path.resolve(requested)
      const allowed = yield* panel()
      const file = !folder && allowed.data.files.find((item) => normalized(item.path) === normalized(selected))
      const root = allowed.folders.find((item) => inside(item.path, selected))
      if (!file && !root)
        return yield* new WebMemoryError({ message: "Path is not a recognized memory file or folder" })
      if (
        !file &&
        root &&
        path
          .relative(root.path, selected)
          .split(path.sep)
          .some((part) => part.startsWith(".") || (process.platform === "win32" && part.includes(":")))
      )
        return yield* new WebMemoryError({ message: "Internal memory state files are not editable memory" })
      // Exact configured instruction files may deliberately live outside a project.
      // Descendants of auto/agent memory must stay under their approved root.
      const instance = yield* InstanceState.context
      // Walk from the trusted project/config anchor, not just the memory leaf:
      // an ancestor such as .stodex/agent-memory can itself be a junction.
      const boundary =
        [instance.directory, instance.worktree, global.config, global.home]
          .filter((item) => inside(item, selected))
          .toSorted((left, right) => right.length - left.length)[0] ??
        root?.path ??
        path.dirname(selected)
      yield* Effect.tryPromise({ try: () => checkPath(boundary, selected), catch: failure })
      return { path: selected, boundary, create: !!file && !file.exists && file.type !== "AutoMem" }
    })

    const read = Effect.fn("WebMemory.read")(function* (ctx: { query: { path: string } }) {
      const target = yield* authorize(ctx.query.path)
      return yield* Effect.tryPromise({ try: () => readText(target.path, target.create), catch: failure })
    })

    return handlers
      .handle("list", () =>
        Effect.gen(function* () {
          const instance = yield* InstanceState.context
          const result = yield* panel()
          const dream = yield* database.db
            .select({ id: SessionTable.id })
            .from(SessionTable)
            .where(
              and(
                eq(SessionTable.project_id, instance.project.id),
                eq(SessionTable.directory, instance.directory),
                sql`json_extract(${SessionTable.metadata}, '$.memoryDream.status') = 'running'`,
              ),
            )
            .limit(1)
            .get()
            .pipe(Effect.mapError(failure))
          return {
            files: result.data.files.map((file) => ({
              path: file.path,
              type: file.type,
              exists: file.exists,
              description: file.description,
              isNested: file.isNested,
            })),
            folders: result.folders,
            autoMemoryEnabled: result.data.autoMemoryEnabled,
            autoMemoryLocked: ["1", "true", "0", "false"].includes(
              process.env.STODEX_DISABLE_AUTO_MEMORY?.toLowerCase() ?? "",
            ),
            autoDreamEnabled: result.data.autoDreamEnabled,
            lastDreamAt: result.data.lastDreamAt,
            dreamRunning: !!dream,
          }
        }),
      )
      .handle("browse", (ctx) =>
        Effect.gen(function* () {
          const target = yield* authorize(ctx.query.path, true)
          return yield* Effect.tryPromise({
            try: async () => ({
              path: target.path,
              entries: await readdir(target.path, { withFileTypes: true }).then(
                (entries) =>
                  entries
                    .filter(
                      (item) =>
                        !item.isSymbolicLink() && !item.name.startsWith(".") && (item.isDirectory() || item.isFile()),
                    )
                    .map((item) => ({
                      path: path.join(target.path, item.name),
                      name: item.name,
                      type: item.isDirectory() ? ("directory" as const) : ("file" as const),
                    }))
                    .toSorted(
                      (left, right) => left.type.localeCompare(right.type) || left.name.localeCompare(right.name),
                    ),
                (error: unknown) => {
                  if (missing(error)) return []
                  throw error
                },
              ),
            }),
            catch: failure,
          })
        }),
      )
      .handle("read", read)
      .handle("save", (ctx) =>
        Effect.gen(function* () {
          yield* authorize(ctx.payload.path)
          return yield* saves.withLock(normalized(ctx.payload.path))(
            Effect.gen(function* () {
              const target = yield* authorize(ctx.payload.path)
              yield* Effect.tryPromise({ try: () => checkPath(target.boundary, target.path), catch: failure })
              const current = yield* Effect.tryPromise({
                try: () => readText(target.path, true),
                catch: failure,
              })
              if (current.exists !== ctx.payload.expectedExists || current.content !== ctx.payload.expectedContent)
                return yield* new ConflictError({
                  message: "Memory file changed on disk. Your edits have not been saved.",
                })
              if (!current.exists && !target.create)
                return yield* new WebMemoryError({
                  message: "Only recognized User and Project memory files may be created",
                })
              if (ctx.payload.content.includes("\0") || !ctx.payload.content.isWellFormed())
                return yield* new WebMemoryError({ message: "Memory must contain UTF-8 text" })
              const temporary = `${target.path}.stodex-save-${crypto.randomUUID()}`
              yield* Effect.tryPromise({
                try: async () => {
                  await mkdir(path.dirname(target.path), { recursive: true })
                  await checkPath(target.boundary, target.path)
                  const mode = current.exists ? (await lstat(target.path)).mode & 0o777 : 0o600
                  await Bun.write(temporary, ctx.payload.content, { mode })
                  // Creating a new memory file must not replace a file created by
                  // another writer since the expected-existence check.
                  if (!current.exists) await link(temporary, target.path)
                  else await rename(temporary, target.path)
                },
                catch: failure,
              }).pipe(Effect.ensuring(Effect.promise(() => unlink(temporary).catch(() => undefined))))
              return { path: target.path, exists: true, content: ctx.payload.content }
            }),
          )
        }),
      )
  }),
)

async function checkPath(boundary: string, selected: string) {
  if (!inside(boundary, selected)) throw new Error("Memory path escapes its recognized folder")
  const relative = path.relative(boundary, selected)
  const parts = relative ? relative.split(path.sep) : []
  // Validate the root itself and every existing descendant. This rejects
  // directory junctions as well as final-file symlinks before reads or writes.
  for (const item of [boundary, ...parts.map((_, index) => path.join(boundary, ...parts.slice(0, index + 1)))]) {
    const info = await lstat(item).catch((error: unknown) => {
      if (missing(error)) return undefined
      throw error
    })
    if (!info) continue
    if (info.isSymbolicLink()) throw new Error("Memory paths cannot traverse symbolic links")
    const root = await realpath(boundary).catch((error: unknown) => {
      if (missing(error)) return undefined
      throw error
    })
    if (root && !inside(root, await realpath(item)))
      throw new Error("Memory path resolves outside its recognized folder")
  }
}

async function readText(file: string, allowMissing: boolean): Promise<WebMemory.Content> {
  const info = await lstat(file).catch((error: unknown) => {
    if (missing(error) && allowMissing) return undefined
    throw error
  })
  if (!info) return { path: file, exists: false, content: "" }
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("Memory must be a regular text file")
  const bytes = new Uint8Array(await Bun.file(file).arrayBuffer())
  if (bytes.includes(0)) throw new Error("Memory is not a text file")
  return { path: file, exists: true, content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) }
}
