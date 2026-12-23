export * as Snapshot from "./snapshot"

import { makeLocationNode } from "./effect/app-node"
import path from "path"
import { Context, Effect, Layer, Option, Schema, SynchronizedRef } from "effect"
import { Config } from "./config"
import { File } from "./file"
import { FSUtil } from "./fs-util"
import { Git } from "./git"
import { Global } from "./global"
import { Location } from "./location"
import { AbsolutePath, RelativePath } from "./schema"
import { Hash } from "./util/hash"
import { SnapshotFiles } from "./snapshot-files"

export const ID = Schema.String.pipe(Schema.brand("Snapshot.ID"))
export type ID = typeof ID.Type

export class Error extends Schema.TaggedErrorClass<Error>()("Snapshot.Error", {
  operation: Schema.Literals(["capture", "files", "diff", "preview", "restore"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface CompareInput {
  readonly from: ID
  readonly to: ID
}

export interface DiffInput extends CompareInput {
  readonly context?: number
  readonly paths?: readonly RelativePath[]
}

export interface RestoreInput {
  /** Paths are relative to the project root. */
  readonly files: ReadonlyMap<RelativePath, ID>
}

export interface PreviewInput extends RestoreInput {
  readonly context?: number
}

export interface Interface {
  /**
   * Capture the current Location-scoped filesystem state as a content-addressed
   * tree. Returns `undefined` when snapshots are disabled, unsupported, or the
   * best-effort capture fails.
   */
  /** Additional known files outside the Location directory, still relative to this project. */
  readonly capture: (paths?: readonly RelativePath[]) => Effect.Effect<ID | undefined>

  /**
   * List project-relative paths changed between two captured trees without
   * loading file contents or generating patches.
   */
  readonly files: (input: CompareInput) => Effect.Effect<readonly RelativePath[], Error>

  /**
   * Generate structured per-file diffs between two captured trees. `context`
   * controls unchanged lines around each unified diff hunk.
   */
  readonly diff: (input: DiffInput) => Effect.Effect<readonly File.Diff[], Error>

  /**
   * Preview the filesystem result of a selective restore without modifying the
   * worktree. Each project-relative path maps to the tree it would be restored
   * from.
   */
  readonly preview: (input: PreviewInput) => Effect.Effect<readonly File.Diff[], Error>

  /**
   * Restore selected project-relative paths from their associated trees. A path
   * absent from its selected tree is removed; paths outside the map are untouched.
   */
  readonly restore: (input: RestoreInput) => Effect.Effect<void, Error>

  /**
   * Replace the snapshot index with a captured tree and check out all its entries.
   * Files absent from the tree remain untouched. Prefer selective `restore` when
   * only known paths should change.
   */
  readonly checkout: (snapshot: ID) => Effect.Effect<void, Error>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/v2/Snapshot") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const fs = yield* FSUtil.Service
    const git = yield* Git.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    // Loading a session also constructs Snapshot, but must not spawn Git until a snapshot is used.
    const discover = Effect.gen(function* () {
      const source = yield* git.repo.discover(location.project.directory)
      const worktree = source
        ? AbsolutePath.make(yield* fs.realPath(source.worktree).pipe(Effect.orDie))
        : location.project.directory
      return {
        source,
        worktree,
        gitDirectory: AbsolutePath.make(path.join(global.data, "snapshot", location.project.id, Hash.fast(worktree))),
      }
    })
    // Cache successful discovery only: interrupting the first capture must not poison later operations.
    const discovered = yield* SynchronizedRef.make(Option.none<Effect.Success<typeof discover>>())
    const state = SynchronizedRef.modifyEffect(discovered, (current) =>
      Option.isSome(current)
        ? Effect.succeed([current.value, current] as const)
        : discover.pipe(Effect.map((value) => [value, Option.some(value)] as const)),
    )

    const scope = Effect.fnUntraced(function* () {
      const worktree = (yield* state).worktree
      const relative = path.relative(worktree, location.directory)
      if (!FSUtil.contains(worktree, location.directory))
        return yield* new Error({ operation: "capture", message: "Location is outside the project" })
      return RelativePath.make(relative.replaceAll("\\", "/") || ".")
    })

    const repository = Effect.fnUntraced(function* () {
      const resolved = yield* state
      if (!resolved.source)
        return yield* new Error({ operation: "capture", message: "Project is not a Git repository" })
      if (yield* fs.existsSafe(path.join(resolved.gitDirectory, "HEAD")))
        return new Git.Repository({
          worktree: resolved.worktree,
          gitDirectory: resolved.gitDirectory,
          commonDirectory: resolved.gitDirectory,
        })
      return yield* git.repo
        .create({
          worktree: resolved.worktree,
          gitDirectory: resolved.gitDirectory,
          seed: resolved.source,
        })
        .pipe(Effect.mapError((cause) => failure("capture", cause)))
    })

    const enabled = Effect.fnUntraced(function* () {
      if (location.vcs?.type !== "git") return false
      return Config.latest(yield* config.entries(), "snapshots") !== false
    })

    const capture = Effect.fn("Snapshot.capture")(function* (paths?: readonly RelativePath[]) {
      if (!(yield* enabled())) return undefined
      return yield* Effect.gen(function* () {
        const repo = yield* repository()
        return ID.make(
          yield* git.tree.capture({
            repository: repo,
            // Recorded filenames are literal, including brackets and other Git pathspec characters.
            scopes: Array.from(
              new Set([yield* scope(), ...(paths ?? []).map((file) => RelativePath.make(`:(top,literal)${file}`))]),
            ),
            ignores: (yield* state).source,
            maximumUntrackedFileBytes: 2 * 1024 * 1024,
            exclude: SnapshotFiles.exclude,
          }),
        )
      }).pipe(
        Effect.catch((cause) => Effect.logWarning("failed to capture snapshot", { cause }).pipe(Effect.as(undefined))),
      )
    })

    const compare = Effect.fnUntraced(function* (operation: "files" | "diff", input: CompareInput) {
      const repo = yield* repository().pipe(Effect.mapError((cause) => failure(operation, cause)))
      return { repository: repo, from: Git.TreeID.make(input.from), to: Git.TreeID.make(input.to) }
    })

    const files = Effect.fn("Snapshot.files")(function* (input: CompareInput) {
      if (input.from === input.to) return []
      const comparison = yield* compare("files", input)
      const files = yield* git.tree.files(comparison).pipe(Effect.mapError((cause) => failure("files", cause)))
      const source = (yield* state).source
      if (!source) return files.filter((file) => !SnapshotFiles.isRuntimeFile(file))
      const ignored = yield* git.index
        .ignored({ repository: source, paths: files })
        .pipe(Effect.mapError((cause) => failure("files", cause)))
      return files.filter((file) => !ignored.has(file) && !SnapshotFiles.isRuntimeFile(file))
    })

    const diff = Effect.fn("Snapshot.diff")(function* (input: DiffInput) {
      const comparison = yield* compare("diff", input)
      // Resolve selectors through Git before filtering concrete files; a directory or glob can contain runtime entries.
      const files = yield* git.tree
        .files({ ...comparison, paths: input.paths })
        .pipe(Effect.mapError((cause) => failure("diff", cause)))
      const source = (yield* state).source
      const ignored = source
        ? yield* git.index
            .ignored({ repository: source, paths: files })
            .pipe(Effect.mapError((cause) => failure("diff", cause)))
        : new Set<RelativePath>()
      return yield* git.tree
        .diff({
          ...comparison,
          context: input.context,
          literalPaths: true,
          paths: files.filter((file) => !ignored.has(file) && !SnapshotFiles.isRuntimeFile(file)),
        })
        .pipe(Effect.mapError((cause) => failure("diff", cause)))
    })

    const plan = Effect.fnUntraced(function* (operation: "preview" | "restore", input: RestoreInput) {
      const worktree = (yield* state).worktree
      const files = new Map<RelativePath, Git.TreeID>()
      for (const [file, snapshot] of input.files) {
        const absolute = path.resolve(worktree, file)
        if (!FSUtil.contains(worktree, absolute))
          return yield* new Error({ operation, message: `Path escapes the project: ${file}` })
        const native = path.relative(worktree, absolute)
        const relative = RelativePath.make(
          (process.platform === "win32" ? native.replaceAll("\\", "/") : native) || ".",
        )
        if (SnapshotFiles.isRuntimeFile(relative)) continue
        // Resolve parents, not the leaf: restoring a symlink itself must still be supported.
        const physical = yield* Effect.gen(function* () {
          let directory = path.dirname(absolute)
          while (true) {
            const real = yield* fs.realPath(directory).pipe(
              Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
              Effect.mapError((cause) => failure(operation, cause)),
            )
            if (real !== undefined) return path.resolve(real, path.relative(directory, absolute))
            const parent = path.dirname(directory)
            if (parent === directory)
              return yield* new Error({ operation, message: `Cannot resolve snapshot path: ${file}` })
            directory = parent
          }
        })
        if (!FSUtil.contains(worktree, physical))
          return yield* new Error({ operation, message: `Path escapes the project through a directory link: ${file}` })
        if (SnapshotFiles.isRuntimeFile(path.relative(worktree, physical))) continue
        const current = yield* fs.stat(absolute).pipe(Effect.catch(() => Effect.succeed(undefined)))
        const link =
          current?.type === "Directory"
            ? yield* fs.readLink(absolute).pipe(Effect.catch(() => Effect.succeed(undefined)))
            : undefined
        if (current?.type === "Directory" && link === undefined)
          return yield* new Error({ operation, message: `Snapshot restore requires a file path: ${file}` })
        files.set(relative, Git.TreeID.make(snapshot))
      }
      return files
    })

    const preview = Effect.fn("Snapshot.preview")(function* (input: PreviewInput) {
      if (!(yield* enabled())) return yield* new Error({ operation: "preview", message: "Snapshots are disabled" })
      const repo = yield* repository().pipe(Effect.mapError((cause) => failure("preview", cause)))
      const files = yield* plan("preview", input)
      const current = yield* git.tree
        .capture({
          repository: repo,
          scopes: Array.from(files.keys()),
          ignores: (yield* state).source,
          maximumUntrackedFileBytes: 2 * 1024 * 1024,
          exclude: SnapshotFiles.exclude,
        })
        .pipe(Effect.mapError((cause) => failure("preview", cause)))
      return yield* git.tree
        .preview({
          repository: repo,
          current,
          files,
          context: input.context,
          exclude: SnapshotFiles.exclude,
        })
        .pipe(Effect.mapError((cause) => failure("preview", cause)))
    })

    const restore = Effect.fn("Snapshot.restore")(function* (input: RestoreInput) {
      if (!(yield* enabled())) return yield* new Error({ operation: "restore", message: "Snapshots are disabled" })
      const repo = yield* repository().pipe(Effect.mapError((cause) => failure("restore", cause)))
      yield* git.tree
        .restore({ repository: repo, files: yield* plan("restore", input), exclude: SnapshotFiles.exclude })
        .pipe(Effect.mapError((cause) => failure("restore", cause)))
    })

    const checkout = Effect.fn("Snapshot.checkout")(function* (snapshot: ID) {
      const repo = yield* repository().pipe(Effect.mapError((cause) => failure("restore", cause)))
      yield* git.tree
        .checkout({ repository: repo, tree: Git.TreeID.make(snapshot), exclude: SnapshotFiles.exclude })
        .pipe(Effect.mapError((cause) => failure("restore", cause)))
    })

    return Service.of({ capture, files, diff, preview, restore, checkout })
  }),
)

export const locationLayer = layer.pipe(Layer.provideMerge(Config.locationLayer))

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Config.node, FSUtil.node, Git.node, Global.node, Location.node],
})

export const noopLayer = Layer.succeed(
  Service,
  Service.of({
    capture: () => Effect.succeed(undefined),
    files: () => Effect.succeed([]),
    diff: () => Effect.succeed([]),
    preview: () => Effect.succeed([]),
    restore: () => Effect.void,
    checkout: () => Effect.void,
  }),
)

function failure(operation: Error["operation"], cause: unknown) {
  if (cause instanceof Error && cause.operation === operation) return cause
  return new Error({
    operation,
    message: cause instanceof globalThis.Error ? cause.message : String(cause),
    cause,
  })
}

/** Legacy persisted session diff shape. */
export type LegacyFileDiff = {
  file?: string
  patch?: string
  additions: number
  deletions: number
  status?: "added" | "deleted" | "modified"
}
