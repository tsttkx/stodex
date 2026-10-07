export * as SessionCopy from "./copy"

import { createHash } from "node:crypto"
import path from "node:path"
import { and, eq } from "drizzle-orm"
import { DateTime, Effect, Schema } from "effect"
import { Database } from "../database/database"
import { EventV2 } from "../event"
import { Git } from "../git"
import { Location } from "../location"
import { AbsolutePath } from "../schema"
import type { SessionV2 } from "../session"
import { updateMetadata } from "./info"
import { SessionEvent } from "./event"
import { SessionMessage } from "./message"
import { SessionSchema } from "./schema"
import { SessionStore } from "./store"
import { LegacySessionHistory } from "./legacy-history"
import { TaskIsolation } from "./task-isolation"
import { RevertHistory } from "./revert-history"
import { SessionMessageTable, SessionTable } from "./sql"

export class Error extends Schema.TaggedErrorClass<Error>()("SessionCopy.Error", { message: Schema.String }) {}

const Snapshot = Schema.Struct({
  source: SessionSchema.ID,
  complete: Schema.Boolean,
  messages: Schema.Array(SessionMessage.Message).pipe(Schema.optional),
})

/** Preserve the first snapshot across retries; a copy never adopts live child executions. */
export const copy = Effect.fn("SessionCopy.copy")(function* (
  input: {
    source: SessionSchema.Info
    id: SessionSchema.ID
    title?: string
    metadata?: Readonly<Record<string, unknown>>
  },
  sessions: SessionV2.Interface,
) {
  const database = yield* Database.Service
  const events = yield* EventV2.Service
  const store = yield* SessionStore.Service
  const existing = yield* store.get(input.id)
  const snapshot = existing
    ? Schema.decodeUnknownOption(Snapshot)(existing.metadata?.copiedSession).valueOrUndefined
    : undefined
  if (existing && snapshot?.source !== input.source.id)
    return yield* new Error({ message: "The target Session ID belongs to another conversation" })
  if (snapshot?.complete) return existing!
  const isolation = Schema.decodeUnknownOption(TaskIsolation.State)(
    input.source.metadata?.taskIsolation,
  ).valueOrUndefined
  if (input.source.metadata?.taskIsolation !== undefined && !isolation)
    return yield* new Error({ message: "The source session's worktree placement is invalid" })
  const managed =
    isolation?.phase === "active" &&
    path.resolve(input.source.location.directory) === path.resolve(isolation.directory, isolation.subpath)
  const git = yield* Git.Service
  const repository = managed ? undefined : yield* git.repo.discover(input.source.location.directory)
  const main =
    repository && repository.gitDirectory !== repository.commonDirectory
      ? (yield* git.worktree
          .list(repository)
          .pipe(Effect.mapError((error) => new Error({ message: error.message })))).find((tree) => tree.kind === "main")
      : undefined
  // A copied conversation must not retain a checkout owned and cleaned by its source.
  // Bare repository layouts have no main tree and deliberately keep their placement.
  const location = managed
    ? isolation.origin
    : main && repository
      ? Location.Ref.make({
          ...input.source.location,
          directory: AbsolutePath.make(
            path.join(main.directory, path.relative(repository.worktree, input.source.location.directory)),
          ),
        })
      : input.source.location
  const sourceDirectory = managed ? isolation.directory : main ? repository!.worktree : undefined
  const timestamp = yield* DateTime.now
  const visible = snapshot?.messages
    ? []
    : yield* database.db
        .transaction(() =>
          Effect.gen(function* () {
            const current = yield* database.db
              .select({ revert: SessionTable.revert })
              .from(SessionTable)
              .where(eq(SessionTable.id, input.source.id))
              .get()
              .pipe(Effect.orDie)
            const revert = yield* RevertHistory.project(database.db, input.source.id, current?.revert ?? null)
            const hidden = new Set<string>(revert?.messageIDs ?? [])
            const valid = new Set(
              (yield* database.db
                .select({ id: SessionMessageTable.id })
                .from(SessionMessageTable)
                .where(
                  and(
                    eq(SessionMessageTable.session_id, input.source.id),
                    RevertHistory.visibleSummary(input.source.id, current?.revert),
                  ),
                )
                .all()
                .pipe(Effect.orDie)).map((message) => String(message.id)),
            )
            return [
              ...(yield* LegacySessionHistory.messages(database.db, input.source.id, revert)),
              ...(yield* sessions.messages({ sessionID: input.source.id, order: "asc" })).filter(
                (message) => !hidden.has(message.id) && valid.has(message.id),
              ),
            ]
          }),
        )
        .pipe(Effect.catchTag("SqlError", Effect.die))
  const messages =
    snapshot?.messages ??
    visible.map((message) => {
      const id = SessionMessage.ID.make(
        "msg_" + createHash("sha256").update(`${input.id}:${message.id}`).digest("hex").slice(0, 32),
      )
      const metadata = { ...message.metadata, copiedFromSession: input.source.id }
      if (message.type === "synthetic") return { ...message, id, metadata, sessionID: input.id }
      if (message.type === "shell" && !message.time.completed)
        return { ...message, id, metadata, interrupted: true, time: { ...message.time, completed: timestamp } }
      if (message.type !== "assistant" || message.time.completed) return { ...message, id, metadata }
      return {
        ...message,
        id,
        metadata,
        finish: "cancelled",
        time: { ...message.time, completed: timestamp },
        content: message.content.map((part) =>
          part.type !== "tool" || part.state.status === "completed" || part.state.status === "error"
            ? part
            : {
                ...part,
                state: {
                  status: "error" as const,
                  input: part.state.status === "pending" ? { incompleteInput: part.state.input } : part.state.input,
                  content: [],
                  structured: {},
                  error: {
                    type: "unknown" as const,
                    message: "This call was still running in the original session when the conversation was copied.",
                  },
                },
                time: { ...part.time, completed: timestamp },
              },
        ),
      }
    })
  const target =
    existing ??
    (yield* sessions.create({
      id: input.id,
      title: input.title ?? `${input.source.title} (fork)`,
      location,
      agent: input.source.agent,
      model: input.source.model,
      permissions: yield* store.permissions(input.source.id),
      metadata: {
        ...input.metadata,
        ...(input.metadata?.agentView && typeof input.metadata.agentView === "object"
          ? { agentView: { ...input.metadata.agentView, sourceDirectory: location.directory } }
          : {}),
        ...(sourceDirectory ? { copiedWorktree: { sourceDirectory } } : {}),
        permissionMode: input.source.metadata?.permissionMode,
        copiedSession: Schema.encodeSync(Snapshot)({ source: input.source.id, complete: false, messages }),
      },
    }))
  const captured = Schema.decodeUnknownOption(Snapshot)(target.metadata?.copiedSession).valueOrUndefined
  if (!captured || captured.source !== input.source.id)
    return yield* new Error({ message: "The target Session ID belongs to another conversation" })
  if (captured.complete) return target
  for (const message of captured.messages ?? []) {
    // A retry only fills missing entries from the original captured snapshot.
    yield* events.publishComputed(
      SessionEvent.MessageCopied,
      Effect.gen(function* () {
        if (yield* store.message(message.id)) return
        return { sessionID: input.id, timestamp, message }
      }),
    )
  }
  yield* updateMetadata(database, events, input.id, (metadata) => ({
    ...metadata,
    copiedSession: { source: input.source.id, complete: true },
  }))
  return yield* sessions.get(input.id)
})
