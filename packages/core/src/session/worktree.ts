export * as SessionWorktree from "./worktree"
export { Enter, Exit, Result } from "@opencode-ai/schema/session-worktree"

import path from "node:path"
import { DateTime, Effect, Option, Schema } from "effect"
import type { SessionWorktree } from "@opencode-ai/schema/session-worktree"
import { Database } from "../database/database"
import { EventV2 } from "../event"
import { Git } from "../git"
import { FSUtil } from "../fs-util"
import { Location } from "../location"
import { SessionCwd } from "./cwd"
import { SessionEvent } from "./event"
import { updateMetadata } from "./info"
import { TaskExecutionError } from "./runner"
import { SessionSchema } from "./schema"
import { SessionStore } from "./store"
import { TaskIsolation } from "./task-isolation"
import { AgentViewWorktree } from "./agent-view-worktree"

const State = Schema.Struct({ origin: Location.Ref, tree: TaskIsolation.State, named: Schema.Boolean })
const running = new Map<SessionSchema.ID, TaskIsolation.Prepared>()
export const sourceLocation = (session: SessionSchema.Info) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(State)(session.metadata?.sessionWorktree))?.origin ??
  session.location

export const make = Effect.gen(function* () {
  const database = yield* Database.Service
  const events = yield* EventV2.Service
  const store = yield* SessionStore.Service
  const cwd = yield* SessionCwd.Service
  const git = yield* Git.Service
  const fs = yield* FSUtil.Service
  const isolation = yield* TaskIsolation.make
  const gate = yield* AgentViewWorktree.make
  const get = (sessionID: SessionSchema.ID) =>
    store
      .get(sessionID)
      .pipe(
        Effect.flatMap((session) =>
          !session || session.metadata?.staticWorkflow !== undefined || session.metadata?.dynamicWorkflow !== undefined
            ? new TaskExecutionError({ message: "Worktree switching requires an ordinary session" })
            : Effect.succeed(session),
        ),
      )
  const enter = (sessionID: SessionSchema.ID, input: SessionWorktree.Enter) =>
    gate
      .withMovement(
        sessionID,
        Effect.gen(function* () {
          const session = yield* get(sessionID)
          if (input.name && input.path)
            return yield* new TaskExecutionError({ message: "Choose a worktree name or an existing path" })
          const saved = Option.getOrUndefined(Schema.decodeUnknownOption(State)(session.metadata?.sessionWorktree))
          const pinned = Option.getOrUndefined(
            Schema.decodeUnknownOption(TaskIsolation.State)(session.metadata?.taskIsolation),
          )
          if ((saved || pinned?.phase === "active") && !input.path)
            return yield* new TaskExecutionError({
              message: "Already isolated; pass an existing worktree path to switch",
            })
          const origin = saved?.origin ?? pinned?.origin ?? session.location
          const repository = yield* git.repo.discover(origin.directory)
          const destination = input.path ? path.resolve(session.location.directory, input.path) : undefined
          if (destination && (saved || pinned?.phase === "active")) {
            const relative = path.relative(
              path.join(repository?.worktree ?? origin.directory, ".claude", "worktrees"),
              destination,
            )
            if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
              return yield* new TaskExecutionError({
                message: "An isolated session can only switch to a worktree under .claude/worktrees",
              })
          }
          const previous = running.get(sessionID)
          const tree = yield* isolation.prepare({
            parent: { ...session, location: origin },
            childID: sessionID,
            session: { ...input, ...(destination ? { path: destination } : {}) },
            commit: (tree) =>
              Effect.gen(function* () {
                if (previous && previous.state.directory !== tree.state.directory) yield* previous.release
                yield* cwd.set({ sessionID, path: tree.location.directory, relativeTo: tree.location.directory })
                yield* updateMetadata(database, events, sessionID, (metadata) => ({
                  ...metadata,
                  sessionWorktree: { origin, tree: tree.state, named: !!input.name || !!input.path },
                }))
                yield* gate.moveChildren(sessionID, session.location, tree.location, tree.state.subpath)
                running.set(sessionID, tree)
              }),
          })
          return {
            directory: tree.location.directory,
            worktree: tree.state.directory,
            retained: true,
            message: `Entered worktree ${tree.state.directory}. Subsequent tools run there.`,
          } satisfies SessionWorktree.Result
        }),
      )
      .pipe(Effect.mapError(failure))
  const exit = (sessionID: SessionSchema.ID, input: SessionWorktree.Exit = {}) =>
    gate
      .withMovement(
        sessionID,
        Effect.gen(function* () {
          const session = yield* get(sessionID)
          const saved = Option.getOrUndefined(Schema.decodeUnknownOption(State)(session.metadata?.sessionWorktree))
          if (!saved || (session.parentID && session.metadata?.taskIsolation))
            return yield* new TaskExecutionError({ message: "This session has no worktree it can exit" })
          const tree =
            running.get(sessionID) ??
            (yield* isolation.prepare({ parent: { ...session, location: saved.origin }, childID: sessionID }))
          // Shared children must reach their safe destination before a clean checkout is removed.
          yield* gate.moveChildren(sessionID, tree.location, saved.origin, tree.state.subpath)
          const result = input.keep ? { directory: tree.state.directory, retained: true } : yield* tree.finish
          yield* tree.release
          const current = (yield* store.get(sessionID))!
          const metadata = { ...current.metadata }
          delete metadata.sessionWorktree
          delete metadata.taskIsolation
          yield* events.publish(SessionEvent.Moved, {
            sessionID,
            location: saved.origin,
            subdirectory: tree.state.subpath,
            timestamp: yield* DateTime.now,
            metadata,
          })
          yield* cwd.set({ sessionID, path: saved.origin.directory, relativeTo: saved.origin.directory })
          running.delete(sessionID)
          return {
            directory: saved.origin.directory,
            worktree: tree.state.directory,
            retained: result.retained,
            message: `Returned to ${saved.origin.directory}. Worktree ${result.retained ? "preserved" : "removed"}: ${tree.state.directory}`,
          } satisfies SessionWorktree.Result
        }),
      )
      .pipe(Effect.mapError(failure))
  const close = (sessionID: SessionSchema.ID) =>
    gate
      .withMovement(
        sessionID,
        Effect.gen(function* () {
          const session = yield* store.get(sessionID)
          const saved = Option.getOrUndefined(Schema.decodeUnknownOption(State)(session?.metadata?.sessionWorktree))
          if (!saved) return
          // Named checkouts remain available on explicit resume. Changed trees are never discarded.
          const tree =
            running.get(sessionID) ??
            (yield* isolation.prepare({ parent: { ...session!, location: saved.origin }, childID: sessionID }))
          if (!saved.named) {
            const moved = yield* gate.moveChildren(sessionID, tree.location, saved.origin, tree.state.subpath)
            const result = yield* tree.finish
            if (result.retained)
              yield* gate.moveChildren(sessionID, saved.origin, tree.location, tree.state.subpath, moved)
            if (!result.retained)
              yield* updateMetadata(database, events, sessionID, (metadata) => {
                const next = { ...metadata }
                delete next.sessionWorktree
                delete next.taskIsolation
                return next
              })
          }
          yield* tree.release
          running.delete(sessionID)
        }),
      )
      .pipe(Effect.mapError(failure))
  const open = (sessionID: SessionSchema.ID) =>
    Effect.gen(function* () {
      const session = yield* get(sessionID)
      const saved = Option.getOrUndefined(Schema.decodeUnknownOption(State)(session.metadata?.sessionWorktree))
      if (!saved || running.has(sessionID)) return
      if (!(yield* fs.isDir(saved.tree.directory))) {
        const metadata = { ...session.metadata }
        delete metadata.sessionWorktree
        delete metadata.taskIsolation
        yield* events.publish(SessionEvent.Moved, {
          sessionID,
          location: saved.origin,
          subdirectory: saved.tree.subpath,
          metadata,
          timestamp: yield* DateTime.now,
        })
        yield* cwd.set({ sessionID, path: saved.origin.directory, relativeTo: saved.origin.directory })
        return
      }
      running.set(
        sessionID,
        yield* isolation.prepare({ parent: { ...session, location: saved.origin }, childID: sessionID }),
      )
      yield* cwd.set({ sessionID, path: session.location.directory, relativeTo: session.location.directory })
    }).pipe(Effect.mapError(failure))
  return { enter, exit, close, open }
})

function failure(error: unknown) {
  return error instanceof TaskExecutionError
    ? error
    : new TaskExecutionError({ message: error instanceof Error ? error.message : String(error) })
}
