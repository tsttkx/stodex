export * as AgentViewWorktree from "./agent-view-worktree"

import path from "node:path"
import { DateTime, Effect, Fiber, Option, Schema, Scope } from "effect"
import { BackgroundJob } from "../background-job"
import { Database } from "../database/database"
import { KeyedMutex } from "../effect/keyed-mutex"
import { EventV2 } from "../event"
import { FSUtil } from "../fs-util"
import { Config } from "../config"
import { Shell } from "../shell"
import { SessionCwd } from "./cwd"
import type { Location } from "../location"
import type { RelativePath } from "../schema"
import { SessionEvent } from "./event"
import { SessionExecution } from "./execution"
import { fromRow } from "./info"
import { TaskExecutionError } from "./runner"
import { SessionSchema } from "./schema"
import { SessionTable } from "./sql"
import { SessionStore } from "./store"
import { TaskIsolation } from "./task-isolation"
import type { Node } from "../tool/bash-ast/parser"

const admission = KeyedMutex.makeUnsafe<SessionSchema.ID>()
const writes = new Map<SessionSchema.ID, Set<string>>()
const prepared = new Map<SessionSchema.ID, TaskIsolation.Prepared>()
const rootQueries = new Set<SessionSchema.ID>()

export const make = Effect.gen(function* () {
  const database = yield* Database.Service
  const store = yield* SessionStore.Service
  const events = yield* EventV2.Service
  const jobs = yield* BackgroundJob.Service
  const cwd = Option.getOrUndefined(yield* Effect.serviceOption(SessionCwd.Service))
  const isolation = yield* TaskIsolation.make
  const rootFor = (session: SessionSchema.Info): Effect.Effect<SessionSchema.Info, TaskExecutionError> =>
    Effect.gen(function* () {
      const seen = new Set<SessionSchema.ID>()
      let current = session
      while (current.parentID) {
        if (seen.has(current.id)) return yield* new TaskExecutionError({ message: "The session ancestry is invalid" })
        seen.add(current.id)
        const parent = yield* store.get(current.parentID)
        if (!parent) return yield* new TaskExecutionError({ message: "The session's source is unavailable" })
        current = parent
      }
      return current
    })
  const protectedState = (
    session: SessionSchema.Info,
  ): Effect.Effect<TaskIsolation.State | undefined, TaskExecutionError> =>
    Effect.gen(function* () {
      const own = Option.getOrUndefined(
        Schema.decodeUnknownOption(TaskIsolation.State)(session.metadata?.taskIsolation),
      )
      if (own?.phase === "active") return own
      if (!session.parentID) return undefined
      const parent = yield* store.get(session.parentID)
      return parent && (!workflow(parent) || (parent.metadata?.dynamicWorkflow && parent.metadata?.taskIsolation))
        ? yield* protectedState(parent)
        : undefined
    })
  const descendants = (rootID: SessionSchema.ID) =>
    Effect.gen(function* () {
      const rows = (yield* database.db.select().from(SessionTable).all().pipe(Effect.orDie)).map(fromRow)
      const selected = new Set([rootID])
      while (true) {
        const children = rows.filter((row) => row.parentID && selected.has(row.parentID) && !selected.has(row.id))
        if (!children.length) return rows.filter((row) => selected.has(row.id))
        children.forEach((row) => selected.add(row.id))
      }
    })
  const run = <A, E, R>(
    input: { sessionID: SessionSchema.ID; callID: string; name: string; args: unknown },
    execute: (session: SessionSchema.Info) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | TaskExecutionError, R> =>
    Effect.gen(function* () {
      const session = yield* store.get(input.sessionID)
      if (!session) return yield* new TaskExecutionError({ message: "The session is unavailable" })
      if (workflow(session)) {
        yield* check(input)
        return yield* execute(session)
      }
      const root = yield* rootFor(session)
      if (workflow(root)) return yield* execute(session)
      const changes = yield* writable(input.name, input.args, session.location.directory)
      const token = `${session.id}:${input.callID}`
      return yield* admission
        .withLock(root.id)(
          Effect.gen(function* () {
            const currentRoot = yield* rootFor(session)
            const root = (yield* store.get(currentRoot.id))!
            const sessionNow = (yield* store.get(session.id))!
            const saved = root.metadata?.agentView
            const background =
              !!saved && typeof saved === "object" && "background" in saved && saved.background === true
            const state = Option.getOrUndefined(
              Schema.decodeUnknownOption(TaskIsolation.State)(root.metadata?.taskIsolation),
            )
            const origin = state?.origin ?? root.location
            const moving =
              sessionNow.location.directory === origin.directory && root.location.directory === origin.directory
            if (
              background &&
              !root.metadata?.sessionWorktree &&
              changes &&
              (moving || (state?.phase === "active" && !prepared.has(root.id))) &&
              (yield* isolation.canPrepare(root))
            ) {
              if (moving && writes.get(root.id)?.size)
                return yield* new TaskExecutionError({
                  message:
                    "Worktree isolation is waiting for a write already running in the original checkout. Retry after it finishes.",
                })
              const children = yield* descendants(root.id)
              const ids = new Set<string>(children.map((child) => child.id))
              const execution = Option.getOrUndefined(yield* Effect.serviceOption(SessionExecution.Service))
              const active = execution ? yield* execution.active : new Set<SessionSchema.ID>()
              if (
                moving &&
                (children.some((child) => workflow(child) && active.has(child.id)) ||
                  (yield* jobs.list()).some(
                    (job) =>
                      (job.type === "bash" || job.type === "monitor") &&
                      job.status === "running" &&
                      ids.has(String(job.metadata?.sessionID ?? "")),
                  ))
              )
                return yield* new TaskExecutionError({
                  message:
                    "Worktree isolation cannot move a checkout while an existing command or Workflow can still write to it.",
                })
              // Git, hooks and lock waits stay interruptible. Placement and all
              // descendants commit together before a cancelled tool can unwind.
              yield* isolation
                .prepare({
                  parent: root,
                  childID: root.id,
                  commit: (moved) =>
                    Effect.gen(function* () {
                      prepared.set(root.id, moved)
                      for (const child of children.filter(
                        (child) =>
                          child.id !== root.id && !workflow(child) && child.location.directory === origin.directory,
                      )) {
                        yield* events.publish(SessionEvent.Moved, {
                          sessionID: child.id,
                          location: moved.location,
                          subdirectory: moved.state.subpath,
                          timestamp: yield* DateTime.now,
                          metadata: { ...child.metadata, agentViewWorktreeRoot: root.id },
                        })
                      }
                      if (cwd)
                        for (const child of children.filter(
                          (child) => !workflow(child) && child.location.directory === origin.directory,
                        ))
                          yield* cwd
                            .set({
                              sessionID: child.id,
                              path: moved.location.directory,
                              relativeTo: moved.location.directory,
                            })
                            .pipe(Effect.orDie)
                    }),
                })
                .pipe(
                  Effect.catch((error) =>
                    error instanceof TaskExecutionError &&
                    error.message === "isolation: worktree requires a Git repository"
                      ? Effect.succeed(undefined)
                      : Effect.fail(
                          error instanceof TaskExecutionError
                            ? error
                            : new TaskExecutionError({ message: String(error) }),
                        ),
                  ),
                )
            }
            // A spawn can have captured its parent just before another child moved it.
            // Adopt that late child before any of its tools can use the old checkout.
            if (
              (background || root.metadata?.sessionWorktree) &&
              state?.phase === "active" &&
              sessionNow.id !== root.id &&
              sessionNow.location.directory === origin.directory &&
              root.location.directory !== origin.directory
            ) {
              yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  yield* events.publish(SessionEvent.Moved, {
                    sessionID: sessionNow.id,
                    location: root.location,
                    subdirectory: state.subpath,
                    timestamp: yield* DateTime.now,
                    metadata: { ...sessionNow.metadata, agentViewWorktreeRoot: root.id },
                  })
                  if (cwd)
                    yield* cwd
                      .set({
                        sessionID: sessionNow.id,
                        path: root.location.directory,
                        relativeTo: root.location.directory,
                      })
                      .pipe(Effect.orDie)
                }),
              )
            }
            const current = (yield* store.get(session.id))!
            const copied = root.metadata?.copiedWorktree
            if (
              copied &&
              typeof copied === "object" &&
              "sourceDirectory" in copied &&
              typeof copied.sourceDirectory === "string"
            )
              yield* rejectSourcePath(
                input.name,
                input.args,
                copied.sourceDirectory,
                current.location.directory,
                cwd?.current(current.id, current.location.directory),
                true,
              )
            const protection = yield* protectedState(current)
            if (protection && current.location.directory !== protection.origin.directory)
              yield* rejectSourcePath(
                input.name,
                input.args,
                protection.origin.directory,
                current.location.directory,
                cwd?.current(current.id, current.location.directory),
              )
            if (changes) {
              const active = writes.get(root.id) ?? new Set<string>()
              active.add(token)
              writes.set(root.id, active)
            }
            return current
          }),
        )
        .pipe(
          Effect.flatMap(execute),
          Effect.ensuring(
            Effect.sync(() => {
              writes.get(root.id)?.delete(token)
              if (!writes.get(root.id)?.size) writes.delete(root.id)
            }),
          ),
        )
    })
  const check = (input: { sessionID: SessionSchema.ID; name: string; args: unknown }) =>
    Effect.gen(function* () {
      const session = yield* store.get(input.sessionID)
      if (!session || (workflow(session) && !(session.metadata?.dynamicWorkflow && session.metadata?.taskIsolation)))
        return
      const state = yield* protectedState(session)
      const root = yield* rootFor(session)
      const copied = root.metadata?.copiedWorktree
      if (
        copied &&
        typeof copied === "object" &&
        "sourceDirectory" in copied &&
        typeof copied.sourceDirectory === "string"
      )
        yield* rejectSourcePath(
          input.name,
          input.args,
          copied.sourceDirectory,
          session.location.directory,
          cwd?.current(session.id, session.location.directory),
          true,
        )
      if (state && session.location.directory !== state.origin.directory)
        yield* rejectSourcePath(
          input.name,
          input.args,
          state.origin.directory,
          session.location.directory,
          cwd?.current(session.id, session.location.directory),
        )
    })
  const withMovement = <A, E, R>(sessionID: SessionSchema.ID, effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const session = yield* store.get(sessionID)
      if (!session || workflow(session))
        return yield* new TaskExecutionError({ message: "Session worktree switching is unavailable for this session" })
      const root = yield* rootFor(session)
      return yield* admission.withLock(root.id)(
        Effect.gen(function* () {
          const children = yield* descendants(session.id)
          const ids = new Set<string>(children.map((child) => child.id))
          const execution = Option.getOrUndefined(yield* Effect.serviceOption(SessionExecution.Service))
          const active = execution ? yield* execution.active : new Set<SessionSchema.ID>()
          if (
            writes.get(root.id)?.size ||
            children.some((child) => child.id !== session.id && active.has(child.id)) ||
            (yield* jobs.list()).some(
              (job) =>
                (job.type === "bash" || job.type === "monitor") &&
                job.status === "running" &&
                ids.has(String(job.metadata?.sessionID ?? "")),
            )
          )
            return yield* new TaskExecutionError({
              message: "Finish active child agents and commands before switching worktrees",
            })
          return yield* effect
        }),
      )
    })
  const moveChildren = (
    sessionID: SessionSchema.ID,
    from: Location.Ref,
    to: Location.Ref,
    subdirectory: RelativePath,
    only?: ReadonlySet<SessionSchema.ID>,
  ) =>
    Effect.gen(function* () {
      const children = (yield* descendants(sessionID)).filter(
        (child) =>
          child.id !== sessionID &&
          !workflow(child) &&
          (!only || only.has(child.id)) &&
          child.location.directory === from.directory &&
          child.location.workspaceID === from.workspaceID,
      )
      for (const child of children) {
        if (cwd)
          yield* cwd.set({ sessionID: child.id, path: to.directory, relativeTo: to.directory }).pipe(Effect.orDie)
        yield* events.publish(SessionEvent.Moved, {
          sessionID: child.id,
          location: to,
          subdirectory,
          metadata: child.metadata,
          timestamp: yield* DateTime.now,
        })
      }
      return new Set(children.map((child) => child.id))
    })
  const finish = (sessionID: SessionSchema.ID, settled = false) =>
    Effect.gen(function* () {
      const session = yield* store.get(sessionID)
      // Child query completion precedes its SubagentStop hooks and job settlement.
      if (!session || workflow(session) || (session.parentID && !settled)) return
      const root = yield* rootFor(session)
      return yield* admission.withLock(root.id)(
        Effect.gen(function* () {
          const tree = prepared.get(root.id)
          if (!tree || writes.get(root.id)?.size) return
          const children = yield* descendants(root.id)
          const execution = Option.getOrUndefined(yield* Effect.serviceOption(SessionExecution.Service))
          const active = execution ? yield* execution.active : new Set<SessionSchema.ID>()
          if (
            children.some(
              (child) =>
                child.id !== sessionID && active.has(child.id) && (child.id !== root.id || rootQueries.has(root.id)),
            )
          )
            return
          const ids = new Set<string>(children.map((child) => child.id))
          if (
            (yield* jobs.list()).some(
              (job) =>
                (job.type === "bash" || job.type === "monitor") &&
                job.status === "running" &&
                ids.has(String(job.metadata?.sessionID ?? "")),
            )
          )
            return
          const result = yield* tree.finish
          if (!result.retained)
            for (const child of children.filter(
              (child) =>
                child.id !== root.id &&
                child.metadata?.agentViewWorktreeRoot === root.id &&
                child.location.directory === tree.location.directory,
            )) {
              yield* events.publish(SessionEvent.Moved, {
                sessionID: child.id,
                location: tree.state.origin,
                subdirectory: tree.state.subpath,
                timestamp: yield* DateTime.now,
                metadata: child.metadata,
              })
            }
          if (!result.retained && cwd)
            for (const child of children.filter((child) => child.location.directory === tree.location.directory))
              yield* cwd
                .set({
                  sessionID: child.id,
                  path: tree.state.origin.directory,
                  relativeTo: tree.state.origin.directory,
                })
                .pipe(Effect.orDie)
          prepared.delete(root.id)
          return result
        }).pipe(Effect.uninterruptible),
      )
    })
  const enter = (sessionID: SessionSchema.ID) =>
    store.get(sessionID).pipe(
      Effect.tap((session) =>
        Effect.sync(() => {
          if (session && !session.parentID && !workflow(session)) rootQueries.add(sessionID)
        }),
      ),
      Effect.asVoid,
    )
  // A cancelled query's pending interrupt must not enter filesystem callbacks.
  // A bounded cleanup scope also works when the runtime's service scope is closing.
  const leave = (sessionID: SessionSchema.ID) =>
    Effect.sync(() => rootQueries.delete(sessionID)).pipe(
      Effect.andThen(
        Effect.scoped(
          Effect.gen(function* () {
            const cleanupScope = yield* Scope.Scope
            return yield* finish(sessionID).pipe(Effect.forkIn(cleanupScope), Effect.flatMap(Fiber.join))
          }),
        ),
      ),
    )
  return { run, check, finish, enter, leave, withMovement, moveChildren }
})

function workflow(session: SessionSchema.Info) {
  return session.metadata?.staticWorkflow !== undefined || session.metadata?.dynamicWorkflow !== undefined
}

function writable(name: string, args: unknown, cwd: string) {
  const tool = name.toLowerCase()
  if (["write", "edit", "multiedit", "apply_patch", "notebookedit"].includes(tool)) return Effect.succeed(true)
  if (!["bash", "powershell", "monitor"].includes(tool)) return Effect.succeed(false)
  const command = args && typeof args === "object" && "command" in args ? args.command : undefined
  if (typeof command !== "string") return Effect.succeed(true)
  return Effect.gen(function* () {
    if (yield* usesPowerShell(name)) {
      const { isReadOnlyPowerShellCommand } = yield* Effect.promise(() => import("../tool/powershell-read-only"))
      return !isReadOnlyPowerShellCommand(command, cwd)
    }
    const { isReadOnlyBashCommand } = yield* Effect.promise(() => import("../tool/bash-read-only"))
    return !isReadOnlyBashCommand(command, cwd)
  })
}

function usesPowerShell(name: string) {
  if (name.toLowerCase() === "powershell") return Effect.succeed(true)
  return Effect.gen(function* () {
    const config = Option.getOrUndefined(yield* Effect.serviceOption(Config.Service))
    return Shell.ps(Shell.acceptable(config ? Config.latest(yield* config.entries(), "shell") : undefined))
  })
}

function rejectSourcePath(
  name: string,
  args: unknown,
  source: string,
  target: string,
  workingDirectory = target,
  protectNested = false,
) {
  return Effect.gen(function* () {
    const command = args && typeof args === "object" && "command" in args ? args.command : undefined
    // Reading the original files is also allowed by the Read tool. Only verified
    // PowerShell reads bypass the write-destination check; mixed commands do not.
    if (
      ["bash", "powershell", "monitor"].includes(name.toLowerCase()) &&
      typeof command === "string"
    ) {
      const { isReadOnlyPowerShellFileRead } = yield* Effect.promise(() => import("../tool/powershell-read-only"))
      if (isReadOnlyPowerShellFileRead(command) && (yield* usesPowerShell(name))) return
    }
    yield* rejectWritableSourcePath(name, args, source, target, workingDirectory, protectNested)
  })
}

function rejectWritableSourcePath(
  name: string,
  args: unknown,
  source: string,
  target: string,
  workingDirectory: string,
  protectNested: boolean,
) {
  if (
    ![
      "write",
      "edit",
      "multiedit",
      "apply_patch",
      "notebookedit",
      "enterworktree",
      "bash",
      "powershell",
      "monitor",
    ].includes(name.toLowerCase())
  )
    return Effect.void
  const values: string[] = []
  const shell = ["bash", "powershell", "monitor"].includes(name.toLowerCase())
  const visit = (value: unknown, key?: string) => {
    if (typeof value === "string" && (shell || ["path", "file_path", "filePath", "notebook_path"].includes(key ?? "")))
      values.push(value)
    if (typeof value === "string" && ["patch", "patchText"].includes(key ?? ""))
      values.push(
        ...value.split(/\r?\n/).flatMap((line) => {
          const path = line.match(/^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+)$/)?.[1]
          return path ? [path] : []
        }),
      )
    if (Array.isArray(value)) value.forEach((item) => visit(item, key))
    if (value && typeof value === "object" && !Array.isArray(value))
      Object.entries(value).forEach(([key, item]) => visit(item, key))
  }
  visit(args)
  const slash = (value: string) => value.replaceAll("\\", "/").replace(/\/+/g, "/").toLowerCase()
  const paths = (value: string) => [
    slash(value),
    ...(/^[a-z]:\//.test(slash(value))
      ? [`/${slash(value)[0]}${slash(value).slice(2)}`, `/mnt/${slash(value)[0]}${slash(value).slice(2)}`]
      : []),
  ]
  if (
    values.some(
      (value) =>
        (!shell &&
          (protectNested || !FSUtil.contains(target, path.resolve(target, value))) &&
          FSUtil.contains(source, path.resolve(target, value))) ||
        (shell &&
          paths(source).some((origin) =>
            (protectNested
              ? slash(value)
              : paths(target).reduce((command, target) => command.replaceAll(target, ""), slash(value))
            ).includes(origin),
          )),
    )
  )
    return Effect.fail(
      new TaskExecutionError({
        message: `This session edits its isolated checkout at ${target}. The original checkout is not a write destination.`,
      }),
    )
  return Effect.gen(function* () {
    const fs = Option.getOrUndefined(yield* Effect.serviceOption(FSUtil.Service))
    const blocked = (value: string) =>
      (protectNested || !FSUtil.contains(target, value)) && FSUtil.contains(source, value)
    const canonical = (value: string): Effect.Effect<string, TaskExecutionError> =>
      Effect.gen(function* () {
        if (!fs) return path.resolve(value)
        let candidate = value
        while (!(yield* fs.existsSafe(candidate))) {
          const parent = path.dirname(candidate)
          if (parent === candidate)
            return yield* new TaskExecutionError({ message: "Cannot verify the worktree destination" })
          candidate = parent
        }
        return path.resolve(yield* fs.realPath(candidate), path.relative(candidate, value))
      }).pipe(
        Effect.mapError((error) =>
          error instanceof TaskExecutionError
            ? error
            : new TaskExecutionError({ message: "Cannot verify the worktree destination" }),
        ),
      )
    const refusal = () =>
      new TaskExecutionError({
        message: `This session edits its isolated checkout at ${target}. The original checkout is not a write destination.`,
      })
    if (!shell) {
      for (const value of values) if (blocked(yield* canonical(path.resolve(target, value)))) return yield* refusal()
      return
    }
    const input = args && typeof args === "object" ? (args as Record<string, unknown>) : {}
    const commandCwd = typeof input.workdir === "string" ? path.resolve(target, input.workdir) : workingDirectory
    if (blocked(yield* canonical(commandCwd))) return yield* refusal()
    if (name.toLowerCase() === "powershell") return
    if (name.toLowerCase() === "bash") {
      const config = Option.getOrUndefined(yield* Effect.serviceOption(Config.Service))
      const shell = Shell.preferred(config ? Config.latest(yield* config.entries(), "shell") : undefined)
      if (shell && Shell.ps(shell)) return
    }
    if (typeof input.command !== "string")
      return yield* new TaskExecutionError({
        message: "Use a plain shell command whose Git destination can be verified",
      })
    const { parseCommandRaw, extractCommandArguments } = yield* Effect.promise(
      () => import("../tool/bash-ast/parser"),
    )
    const ast = yield* Effect.promise(() => parseCommandRaw(input.command as string))
    if (!ast || typeof ast === "symbol")
      return yield* new TaskExecutionError({
        message: "Cannot verify Git isolation; split this into plain, separate shell commands",
      })
    const inspect = (node: Node): Effect.Effect<void, TaskExecutionError> =>
      Effect.gen(function* () {
        if (
          node.type === "ERROR" ||
          ([")", "}", "fi", "done", "esac"].includes(node.type) && !node.text) ||
          (node.type === "command_name" && !/^[A-Za-z0-9_.:/\\-]+$/.test(node.text.replace(/^(['"])(.*)\1$/, "$2")))
        )
          return yield* new TaskExecutionError({
            message: "Cannot verify a computed command name; use plain, separate commands inside the worktree",
          })
        if (node.type === "variable_assignment" && /^(?:GIT_DIR|GIT_WORK_TREE)=/.test(node.text)) {
          const value = node.text.slice(node.text.indexOf("=") + 1).replace(/^(['"])(.*)\1$/, "$2")
          if (/[$`]/.test(value) || blocked(yield* canonical(path.resolve(commandCwd, value)))) return yield* refusal()
        }
        if (node.type === "command") {
          const words = extractCommandArguments(node)
          const executable = path.basename(words[0]?.replace(/^(['"])(.*)\1$/, "$2") ?? "").toLowerCase()
          if (["eval", "source", "."].includes(executable))
            return yield* new TaskExecutionError({
              message: "Cannot verify Git isolation through evaluated shell source; use plain, separate commands",
            })
          if (["cd", "pushd"].includes(executable)) {
            const value = words[1] ?? ""
            if (!value || /[$`~]/.test(value) || blocked(yield* canonical(path.resolve(commandCwd, value))))
              return yield* refusal()
          }
          if (executable === "git" || executable === "git.exe")
            for (let index = 1; index < words.length; index++) {
              const item = words[index]!
              const value = ["-C", "--git-dir", "--work-tree"].includes(item)
                ? words[++index]
                : item.match(/^(?:--git-dir|--work-tree)=(.*)$/)?.[1]
              if (
                value !== undefined &&
                (/[$`~]/.test(value) || blocked(yield* canonical(path.resolve(commandCwd, value))))
              )
                return yield* refusal()
            }
        }
        for (const child of node.children) yield* inspect(child)
      })
    yield* inspect(ast)
  })
}
