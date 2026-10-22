export * as TaskIsolation from "./task-isolation"

import path from "path"
import { createHash } from "node:crypto"
import { Cause, DateTime, Effect, Option, Schema } from "effect"
import { ChildProcess } from "effect/unstable/process"
import type { Worktree } from "@stodex-ai/schema/session-agent-task"
import { EventV2 } from "../event"
import { BackgroundJob } from "../background-job"
import { FSUtil } from "../fs-util"
import { Git } from "../git"
import { Global } from "../global"
import { Hook } from "../hook"
import { Location } from "../location"
import { AppProcess } from "../process"
import { ProjectCopy } from "../project/copy"
import { ProjectDirectories } from "../project/directories"
import { AbsolutePath, RelativePath } from "../schema"
import { SessionEvent } from "./event"
import { SessionSchema } from "./schema"
import { SessionStore } from "./store"
import { TaskExecutionError } from "./runner"

export const State = Schema.Struct({
  directory: AbsolutePath,
  baseCommit: Schema.String,
  origin: Location.Ref,
  subpath: RelativePath,
  phase: Schema.Literals(["active", "removed"]),
  kind: Schema.optional(Schema.Literals(["git", "hook"])),
  fingerprint: Schema.optional(Schema.String),
  branch: Schema.optional(Schema.String),
})
export type State = typeof State.Type
export type Prepared = {
  readonly state: State
  readonly location: Location.Ref
  readonly finish: Effect.Effect<Worktree, unknown>
  readonly release: Effect.Effect<void, unknown>
}

/** Git owns creation/removal; the ordinary task owns this checkout's lifetime. */
export const make = Effect.gen(function* () {
  // Ordinary callers without isolation do not need a filesystem or Git runtime.
  const available = yield* Effect.all({
    copies: Effect.serviceOption(ProjectCopy.Service),
    directories: Effect.serviceOption(ProjectDirectories.Service),
    git: Effect.serviceOption(Git.Service),
    fs: Effect.serviceOption(FSUtil.Service),
    process: Effect.serviceOption(AppProcess.Service),
    global: Effect.serviceOption(Global.Service),
    jobs: Effect.serviceOption(BackgroundJob.Service),
    hooks: Effect.serviceOption(Hook.Service),
  })
  const events = yield* EventV2.Service
  const store = yield* SessionStore.Service

  const prepare = Effect.fn("TaskIsolation.prepare")(
    function* (input: {
      parent: SessionSchema.Info
      childID: SessionSchema.ID
      session?: { name?: string; path?: string }
      commit?: (tree: Prepared) => Effect.Effect<void, unknown>
    }): Effect.fn.Return<Prepared, unknown> {
      if (
        Option.isNone(available.copies) ||
        Option.isNone(available.directories) ||
        Option.isNone(available.git) ||
        Option.isNone(available.fs) ||
        Option.isNone(available.process) ||
        Option.isNone(available.global)
      )
        return yield* new TaskExecutionError({ message: "Git worktree isolation is unavailable in this runtime" })
      const copies = available.copies.value
      const directories = available.directories.value
      const git = available.git.value
      const fs = available.fs.value
      const appProcess = available.process.value
      const global = available.global.value
      const child = yield* store.get(input.childID)
      const saved = input.session
        ? undefined
        : Option.getOrUndefined(Schema.decodeUnknownOption(State)(child?.metadata?.taskIsolation))
      if (!input.session && child?.metadata?.taskIsolation !== undefined && !saved)
        return yield* new TaskExecutionError({ message: "The agent's saved worktree placement is invalid" })
      const name = input.session?.name ?? `agent-${input.childID}`
      if (
        input.session?.name &&
        (name.length > 64 ||
          name.split("/").some((part) => !/^[a-zA-Z0-9._-]+$/.test(part) || part === "." || part === ".."))
      )
        return yield* new TaskExecutionError({ message: "Invalid worktree name" })
      // A retained checkout is already the Session's current location on resume.
      // Validate it against its saved source, not against itself.
      const source = yield* git.repo.discover(saved?.origin.directory ?? input.parent.location.directory)
      const target = input.session
        ? AbsolutePath.make(
            input.session.path
              ? path.resolve(input.parent.location.directory, input.session.path)
              : path.join(source?.worktree ?? input.parent.location.directory, ".claude", "worktrees", name),
          )
        : saved?.directory
      const exists = target ? yield* fs.isDir(target) : false
      if (saved?.phase === "active" && !exists)
        return yield* new TaskExecutionError({
          message: `The agent's retained worktree is missing: ${saved.directory}`,
        })
      if (input.session?.path && !exists)
        return yield* new TaskExecutionError({ message: `Worktree does not exist: ${target}` })
      const created =
        !exists && Option.isSome(available.hooks) && available.hooks.value.worktreeCreate
          ? yield* available.hooks.value.worktreeCreate({ sessionID: input.childID, name })
          : undefined
      const custom = saved?.kind === "hook" || !!created?.executions.length
      if (
        created?.executions.some((execution) => execution.outcome !== "success") ||
        (created?.executions.length && !created.worktreePath)
      )
        return yield* new TaskExecutionError({ message: "WorktreeCreate hook failed or returned no worktree path" })
      if (!source && !custom)
        return yield* new TaskExecutionError({ message: "isolation: worktree requires a Git repository" })
      if (input.session && !exists && !custom) {
        const root = source!.worktree
        const segments = path.relative(root, target!).split(path.sep)
        for (let index = 0; index < segments.length; index++) {
          const parent = path.join(root, ...segments.slice(0, index))
          if (!(yield* fs.isDir(parent))) break
          if (
            (yield* fs.readDirectoryEntries(parent)).some(
              (entry) => entry.name === segments[index] && entry.type === "symlink",
            )
          )
            return yield* new TaskExecutionError({ message: `Worktree creation refuses a symlinked path: ${target}` })
        }
      }
      // Core callers may open a Session before the application registers its root.
      if (source)
        yield* directories.create({ projectID: input.parent.projectID, directory: source.worktree, behavior: "ignore" })
      const subpath =
        (input.session ? RelativePath.make("") : saved?.subpath) ??
        RelativePath.make(
          custom ? "" : path.relative(source!.worktree, input.parent.location.directory).replaceAll("\\", "/"),
        )
      const directory = exists
        ? input.session
          ? yield* safeHookPath(fs, target!, input.parent.location.directory)
          : saved!.directory
        : created?.worktreePath
          ? yield* safeHookPath(fs, created.worktreePath, input.parent.location.directory)
          : (yield* copies.create({
              projectID: input.parent.projectID,
              sourceDirectory: source!.worktree,
              directory: input.session
                ? AbsolutePath.make(path.dirname(target!))
                : AbsolutePath.make(path.join(global.data, "worktree", input.parent.projectID)),
              name: input.session ? path.basename(name) : name,
              strategy: ProjectCopy.StrategyID.make("git_worktree"),
            })).directory
      const cleanup = { unlock: Effect.void as Effect.Effect<void, unknown>, committed: false }
      return yield* Effect.gen(function* () {
        const repository = yield* git.repo.discover(directory)
        if (!custom && (!repository || path.resolve(repository.worktree) !== path.resolve(directory)))
          return yield* new TaskExecutionError({
            message: `Agent worktree is not an independent Git checkout: ${directory}`,
          })
        if (
          repository &&
          source &&
          (repository.gitDirectory === source.gitDirectory ||
            (!custom && repository.commonDirectory !== source.commonDirectory))
        )
          return yield* new TaskExecutionError({
            message: "The worktree must be an independent checkout of the source repository",
          })
        if (input.session && !exists && !custom)
          yield* appProcess
            .run(ChildProcess.make("git", ["checkout", "-b", `worktree-${name}`], { cwd: directory }))
            .pipe(Effect.flatMap(AppProcess.requireSuccess))
        const head = repository ? yield* git.history.head(repository) : undefined
        if (!custom && !head) return yield* new TaskExecutionError({ message: "Agent worktree has no initial commit" })
        const reason = `stodex:${input.childID}:${process.pid}`
        const lock =
          repository && repository.gitDirectory !== repository.commonDirectory
            ? path.join(repository.gitDirectory, "locked")
            : undefined
        const lockValue = lock ? (yield* fs.readFileStringSafe(lock))?.trim() : undefined
        const owner = lockValue?.match(/^stodex:([\s\S]*):(\d+)$/)
        const stale = owner?.[1] === input.childID && !alive(Number(owner[2]))
        if (lockValue && lockValue !== reason && !stale)
          return yield* new TaskExecutionError({ message: `Worktree is already locked: ${directory}` })
        if (lock && stale)
          yield* appProcess
            .run(ChildProcess.make("git", ["worktree", "unlock", directory], { cwd: directory }))
            .pipe(Effect.flatMap(AppProcess.requireSuccess))
        if (lock && (!lockValue || stale))
          yield* appProcess
            .run(ChildProcess.make("git", ["worktree", "lock", "--reason", reason, directory], { cwd: directory }))
            .pipe(Effect.flatMap(AppProcess.requireSuccess))
        const unlock = lock
          ? Effect.gen(function* () {
              if ((yield* fs.readFileStringSafe(lock))?.trim() !== reason) return
              yield* appProcess
                .run(ChildProcess.make("git", ["worktree", "unlock", directory], { cwd: directory }))
                .pipe(Effect.flatMap(AppProcess.requireSuccess))
            })
          : Effect.void
        cleanup.unlock = unlock
        const state: State = {
          directory,
          baseCommit: saved && exists ? saved.baseCommit : (head ?? ""),
          origin: saved?.origin ?? input.parent.location,
          subpath,
          phase: "active",
          kind: custom ? "hook" : "git",
          ...(saved?.branch
            ? { branch: saved.branch }
            : input.session && !exists && !custom
              ? { branch: `worktree-${name}` }
              : {}),
          ...(custom ? { fingerprint: saved && exists ? saved.fingerprint : yield* fingerprint(fs, directory) } : {}),
        }
        const location = Location.Ref.make({
          directory: AbsolutePath.make(path.join(directory, subpath)),
          ...(input.parent.location.workspaceID ? { workspaceID: input.parent.location.workspaceID } : {}),
        })
        const move = (placement: Location.Ref, phase: State["phase"]) =>
          Effect.gen(function* () {
            const current = yield* store.get(input.childID)
            if (!current) return
            yield* events.publish(SessionEvent.Moved, {
              sessionID: current.id,
              location: placement,
              subdirectory: state.subpath,
              metadata: { ...current.metadata, taskIsolation: { ...state, phase } },
              timestamp: yield* DateTime.now,
            })
          })
        const finished: { value?: Worktree } = {}
        const finish = Effect.gen(function* () {
          if (finished.value) return finished.value
          if (!(yield* fs.isDir(directory))) {
            const current = yield* store.get(input.childID)
            const metadata = Option.getOrUndefined(Schema.decodeUnknownOption(State)(current?.metadata?.taskIsolation))
            if (metadata?.phase !== "removed" || metadata.directory !== directory)
              return yield* new TaskExecutionError({
                message: `Agent worktree disappeared before cleanup: ${directory}`,
              })
            return (finished.value = { directory, retained: false })
          }
          // Include ignored and empty untracked files. A patch-only diff misses both.
          const status = !repository
            ? undefined
            : yield* appProcess
                .run(
                  ChildProcess.make("git", ["status", "--porcelain=v1", "--ignored", "--untracked-files=all", "-z"], {
                    cwd: directory,
                  }),
                )
                .pipe(Effect.flatMap(AppProcess.requireSuccess))
          const head = repository ? yield* git.history.head(repository) : undefined
          const backgroundTaskIDs = Option.isSome(available.jobs)
            ? (yield* available.jobs.value.list())
                .filter(
                  (job) =>
                    (job.type === "bash" || job.type === "monitor") &&
                    job.status === "running" &&
                    job.metadata?.sessionID === input.childID,
                )
                .map((job) => job.id)
            : []
          const changed = custom
            ? !state.fingerprint || (yield* fingerprint(fs, directory)) !== state.fingerprint
            : !!status?.stdout.length || status?.stdoutTruncated || head !== state.baseCommit
          if (changed || backgroundTaskIDs.length) {
            yield* move(location, "active")
            if (!backgroundTaskIDs.length) yield* unlock
            return (finished.value = {
              directory,
              retained: true,
              ...(backgroundTaskIDs.length ? { backgroundTaskIDs } : {}),
            })
          }
          // Persist the safe resume destination before removal. If removal is interrupted,
          // the next explicit resume reuses the still-existing checkout instead of losing it.
          yield* move(state.origin, "removed")
          yield* unlock
          if (custom) {
            yield* safeHookPath(fs, directory, state.origin.directory)
            const removed =
              Option.isSome(available.hooks) && available.hooks.value.worktreeRemove
                ? yield* available.hooks.value.worktreeRemove({ sessionID: input.childID, worktreePath: directory })
                : []
            if (
              !removed.length ||
              removed.some((execution) => execution.outcome !== "success") ||
              (yield* fs.isDir(directory))
            ) {
              yield* move(location, "active")
              return (finished.value = { directory, retained: true })
            }
          } else {
            if (Option.isSome(available.hooks))
              yield* available.hooks.value.worktreeRemove?.({ sessionID: input.childID, worktreePath: directory }) ??
                Effect.void
            yield* copies
              .remove({ projectID: input.parent.projectID, directory, force: false })
              .pipe(Effect.tapCause(() => move(location, "active")))
            if (state.branch)
              yield* appProcess
                .run(ChildProcess.make("git", ["branch", "-d", state.branch], { cwd: state.origin.directory }))
                .pipe(Effect.flatMap(AppProcess.requireSuccess))
          }
          return (finished.value = { directory, retained: false })
        })
        const prepared = { state, location, finish, release: unlock }
        // Git and hooks remain cancellable. Only durable placement and explicit
        // Session ownership handoff form one indivisible commit.
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            if (child) yield* move(location, "active")
            if (input.commit) {
              yield* input.commit(prepared)
              cleanup.committed = true
            }
            return prepared
          }),
        )
      }).pipe(
        Effect.onError(() =>
          Effect.gen(function* () {
            if (cleanup.committed) return
            const current = yield* store.get(input.childID)
            if (
              child &&
              current?.metadata?.taskIsolation &&
              current.location.directory === path.join(directory, subpath)
            ) {
              const metadata = { ...current.metadata }
              for (const key of ["taskIsolation", "sessionWorktree"]) {
                if (child.metadata?.[key] === undefined) delete metadata[key]
                else metadata[key] = child.metadata[key]
              }
              yield* events.publish(SessionEvent.Moved, {
                sessionID: child.id,
                location: child.location,
                subdirectory: child.subpath,
                metadata,
                timestamp: yield* DateTime.now,
              })
            }
            yield* cleanup.unlock
            if (!exists && !custom) yield* copies.remove({ projectID: input.parent.projectID, directory, force: false })
          }).pipe(Effect.orDie),
        ),
      )
    },
    (effect) =>
      effect.pipe(
        Effect.mapError((error) =>
          error instanceof TaskExecutionError
            ? error
            : new TaskExecutionError({
                message: error instanceof Error && error.message ? error.message : Cause.pretty(Cause.fail(error)),
              }),
        ),
      ),
  )
  // Check support before lazy admission blocks other writers. A plain directory
  // cannot move into a Git worktree, but registered creation hooks still can.
  const canPrepare = (session: SessionSchema.Info) => Effect.gen(function* () {
    if (session.metadata?.taskIsolation !== undefined || Option.isNone(available.git)) return true
    if (yield* available.git.value.repo.discover(session.location.directory)) return true
    if (Option.isNone(available.hooks) || !available.hooks.value.worktreeCreate) return false
    // Older/custom Hook implementations without capability discovery stay guarded.
    return available.hooks.value.hasWorktreeCreate?.(session.id) ?? true
  }).pipe(Effect.mapError((error) => new TaskExecutionError({ message: String(error) })))

  return { prepare, canPrepare }
})

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function safeHookPath(fs: FSUtil.Interface, value: string, origin: string) {
  return Effect.gen(function* () {
    if (path.isAbsolute(value) && value.split(/[\\/]/).some((segment) => segment === "." || segment === ".."))
      return yield* new TaskExecutionError({
        message: `Worktree hook returned a non-normalized absolute path: ${value}`,
      })
    const resolved = path.resolve(origin, value)
    if (resolved === path.resolve(origin) || !(yield* fs.isDir(resolved)))
      return yield* new TaskExecutionError({
        message: `Worktree hook returned an invalid independent directory: ${resolved}`,
      })
    const relative = path.relative(origin, resolved)
    if (FSUtil.contains(origin, resolved)) {
      const segments = relative.split(path.sep)
      for (let index = 0; index < segments.length; index++) {
        const parent = path.join(origin, ...segments.slice(0, index))
        if (
          (yield* fs.readDirectoryEntries(parent)).some(
            (entry) => entry.name === segments[index] && entry.type === "symlink",
          )
        )
          return yield* new TaskExecutionError({
            message: `Worktree hook path passes through a repository symlink: ${resolved}`,
          })
      }
    }
    const physical = yield* fs.realPath(resolved)
    if (!path.relative(yield* fs.realPath(origin), physical))
      return yield* new TaskExecutionError({
        message: `Worktree hook returned the original directory: ${resolved}`,
      })
    return AbsolutePath.make(physical)
  })
}

function fingerprint(fs: FSUtil.Interface, directory: string): Effect.Effect<string, FSUtil.Error> {
  return Effect.gen(function* () {
    const hash = createHash("sha256")
    for (const entry of (yield* fs.readDirectoryEntries(directory)).toSorted((a, b) => a.name.localeCompare(b.name))) {
      hash.update(`${entry.type}:${entry.name}\0`)
      const file = path.join(directory, entry.name)
      hash.update(
        entry.type === "directory"
          ? yield* fingerprint(fs, file)
          : entry.type === "file"
            ? yield* fs.readFile(file)
            : entry.type === "symlink"
              ? yield* fs.readLink(file)
              : "",
      )
    }
    return hash.digest("hex")
  })
}
