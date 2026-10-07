export * as SessionRevert from "./revert"

import path from "path"
import { DateTime, Effect, Option, Schema } from "effect"
import { Revert } from "@stodex-ai/schema/revert"
import { Database } from "../database/database"
import { EventV2 } from "../event"
import { Location } from "../location"
import { RelativePath } from "../schema"
import { Snapshot } from "../snapshot"
import { SessionEvent } from "./event"
import { SessionMessage } from "./message"
import { SessionSchema } from "./schema"
import { RevertHistory } from "./revert-history"

export class MessageNotFoundError extends Schema.TaggedErrorClass<MessageNotFoundError>()(
  "Session.MessageNotFoundError",
  { sessionID: SessionSchema.ID, messageID: SessionMessage.ID },
) {}

export interface StageInput {
  readonly messageID: SessionMessage.ID
  readonly boundary?: "before" | "after"
  readonly partID?: string
  readonly files?: boolean
}

export const stage = Effect.fn("SessionRevert.stage")(function* (
  input: StageInput & { readonly session: SessionSchema.Info },
) {
  const database = yield* Database.Service
  const events = yield* EventV2.Service
  const snapshot = yield* Snapshot.Service
  const location = yield* Location.Service
  yield* recover(input.session)
  const history = yield* RevertHistory.load(database.db, input.session.id)
  const index = history.ids.indexOf(input.messageID)
  if (index < 0) return yield* new MessageNotFoundError({ sessionID: input.session.id, messageID: input.messageID })
  const target = history.legacy.find((entry) => String(entry.info.id) === input.messageID)
  const partIndex = input.partID ? target?.parts.findIndex((part) => part.id === input.partID) : undefined
  if (input.partID && (partIndex === undefined || partIndex < 0))
    return yield* new MessageNotFoundError({ sessionID: input.session.id, messageID: input.messageID })
  const messageIDs = history.ids.slice(index + (input.partID || input.boundary !== "before" ? 1 : 0))
  const partIDs = input.partID ? target!.parts.slice(partIndex).map((part) => part.id) : undefined
  const selected = new Set<string>(messageIDs)
  const files = new Map<RelativePath, Snapshot.ID>()
  const capturePaths = new Set<RelativePath>()
  {
    for (const message of history.legacy) {
      for (const part of message.parts) {
        if (part.type !== "patch") continue
        const restorePart = input.files !== false && (selected.has(message.info.id) || partIDs?.includes(part.id))
        for (const file of part.files) {
          const relative = path.relative(location.project.directory, file).replaceAll("\\", "/")
          if (!relative || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) {
            if (restorePart)
              return yield* new Snapshot.Error({
                operation: "restore",
                message: "Snapshot path is outside this project",
              })
            continue
          }
          const key = RelativePath.make(relative)
          capturePaths.add(key)
          if (restorePart && !files.has(key)) files.set(key, Snapshot.ID.make(part.hash))
        }
      }
    }
    for (const row of history.native) {
      if (row.type !== "assistant") continue
      const message = yield* Schema.decodeUnknownEffect(SessionMessage.Message)({
        ...row.data,
        id: row.id,
        type: row.type,
      }).pipe(Effect.orDie)
      if (message.type !== "assistant" || !message.snapshot?.start) continue
      for (const file of message.snapshot.files ?? []) {
        capturePaths.add(file)
        if (input.files !== false && selected.has(row.id) && !files.has(file))
          files.set(file, Snapshot.ID.make(message.snapshot.start))
      }
    }
  }
  const original = input.session.revert?.snapshot
    ? Snapshot.ID.make(input.session.revert.snapshot)
    : yield* snapshot.capture([...capturePaths])
  if (files.size && !original)
    return yield* new Snapshot.Error({
      operation: "capture",
      message: "Snapshots are unavailable; files were not changed",
    })
  const previous = input.session.revert ? yield* previousFiles(input.session) : []
  const restore = new Map<RelativePath, Snapshot.ID>()
  if (input.files !== false && original && input.session.revert) {
    yield* validateOriginal(snapshot, original)
    for (const file of previous) restore.set(file, original)
  }
  for (const [file, tree] of files) restore.set(file, tree)
  const discarded = yield* RevertHistory.scopedSummaries(database.db, input.session.id)
  const result = yield* maintenance(
    input.session,
    restore,
    Effect.gen(function* () {
      const current = restore.size ? yield* snapshot.capture([...restore.keys()]) : original
      if (restore.size && !current)
        return yield* new Snapshot.Error({ operation: "capture", message: "Unable to verify restored files" })
      const diffs =
        input.files === false
          ? (input.session.revert?.files ?? [])
          : original && current && files.size
            ? yield* snapshot.diff({ from: original, to: current, paths: [...files.keys()] })
            : []
      const revert: Revert.State = {
        messageID: input.messageID,
        boundary: input.boundary ?? "after",
        revision: crypto.randomUUID(),
        messageIDs,
        partID: input.partID,
        partIDs,
        restoreFiles: input.files !== false,
        snapshot: original,
        files: diffs,
        restorePaths: input.files === false ? previous : diffs.map((file) => file.path),
        diff: diffs
          .map((file) => file.patch)
          .join("")
          .trim(),
      }
      yield* events.publish(SessionEvent.RevertEvent.Staged, {
        sessionID: input.session.id,
        timestamp: yield* DateTime.now,
        revert,
      })
      return revert
    }),
  )
  for (const message of discarded)
    yield* events.publish(SessionEvent.MessageRemoved, {
      sessionID: input.session.id,
      messageID: message.id,
      timestamp: yield* DateTime.now,
    })
  return result
})

export const clear = Effect.fn("SessionRevert.clear")(function* (session: SessionSchema.Info) {
  yield* recover(session)
  if (!session.revert) return
  const events = yield* EventV2.Service
  const snapshot = yield* Snapshot.Service
  const original = session.revert.snapshot ? Snapshot.ID.make(session.revert.snapshot) : undefined
  if ((session.revert.restorePaths?.length || session.revert.files?.length) && !original)
    return yield* new Snapshot.Error({ operation: "restore", message: "The original file snapshot is unavailable" })
  if (original) yield* validateOriginal(snapshot, original)
  const database = yield* Database.Service
  const discarded = yield* RevertHistory.scopedSummaries(database.db, session.id)
  yield* maintenance(
    session,
    new Map(original ? (yield* previousFiles(session)).map((file) => [file, original]) : []),
    events
      .publish(SessionEvent.RevertEvent.Cleared, { sessionID: session.id, timestamp: yield* DateTime.now })
      .pipe(Effect.asVoid),
  )
  for (const message of discarded)
    yield* events.publish(SessionEvent.MessageRemoved, {
      sessionID: session.id,
      messageID: message.id,
      timestamp: yield* DateTime.now,
    })
})

export const commit = Effect.fn("SessionRevert.commit")(function* (session: SessionSchema.Info) {
  if (!session.revert) return
  const events = yield* EventV2.Service
  yield* events.publish(SessionEvent.RevertEvent.Committed, {
    sessionID: session.id,
    messageID: session.revert.messageID,
    timestamp: yield* DateTime.now,
  })
})

/** Git writes stay outside SQLite transactions; preparation blocks promotion after a crash. */
const maintenance = Effect.fn("SessionRevert.maintenance")(function* <A>(
  session: SessionSchema.Info,
  files: ReadonlyMap<RelativePath, Snapshot.ID>,
  finish: Effect.Effect<A, Snapshot.Error>,
) {
  const snapshot = yield* Snapshot.Service
  const events = yield* EventV2.Service
  const original = files.size ? yield* snapshot.capture([...files.keys()]) : undefined
  if (files.size && !original)
    return yield* new Snapshot.Error({
      operation: "capture",
      message: "Snapshots are unavailable; files were not changed",
    })
  yield* events
    .publish(SessionEvent.RevertEvent.Prepared, {
      sessionID: session.id,
      timestamp: yield* DateTime.now,
      preparation: { snapshot: original, paths: [...files.keys()] },
    })
    .pipe(
      Effect.catchDefect((cause) =>
        cause instanceof RevertHistory.Conflict
          ? new Snapshot.Error({ operation: "restore", message: cause.message })
          : Effect.die(cause),
      ),
    )
  return yield* (files.size ? snapshot.restore({ files }) : Effect.void).pipe(
    Effect.andThen(finish),
    Effect.onError(() =>
      Effect.gen(function* () {
        if (original)
          yield* snapshot
            .restore({ files: new Map([...files.keys()].map((file) => [file, original])) })
            .pipe(Effect.orDie)
        yield* events.publish(SessionEvent.RevertEvent.Recovered, {
          sessionID: session.id,
          timestamp: yield* DateTime.now,
        })
      }),
    ),
    Effect.uninterruptible,
  )
})

const recover = Effect.fn("SessionRevert.recover")(function* (session: SessionSchema.Info) {
  const pending = RevertHistory.preparation(session.metadata?.revertPreparation)
  if (Option.isNone(pending)) return
  const snapshot = yield* Snapshot.Service
  const events = yield* EventV2.Service
  if (pending.value.snapshot)
    yield* snapshot.restore({
      files: new Map(pending.value.paths.map((file) => [file, Snapshot.ID.make(pending.value.snapshot!)])),
    })
  yield* events.publish(SessionEvent.RevertEvent.Recovered, { sessionID: session.id, timestamp: yield* DateTime.now })
})

const validateOriginal = (snapshot: Snapshot.Interface, original: Snapshot.ID) =>
  snapshot.files({ from: original, to: original }).pipe(
    Effect.mapError(
      (cause) =>
        new Snapshot.Error({
          operation: "restore",
          message: `Failed to read snapshot tree: ${original}: ${cause.message}`,
          cause,
        }),
    ),
  )

/** Upgraded legacy state has no structured file list. Only restore paths its recorded tools changed. */
const previousFiles = Effect.fn("SessionRevert.previousFiles")(function* (session: SessionSchema.Info) {
  if (session.revert?.restorePaths) return [...session.revert.restorePaths]
  if (session.revert?.files) return session.revert.files.map((file) => file.path)
  if (!session.revert) return []
  const database = yield* Database.Service
  const location = yield* Location.Service
  const history = yield* RevertHistory.load(database.db, session.id)
  const index = history.ids.indexOf(session.revert.messageID)
  if (index < 0)
    return yield* new Snapshot.Error({ operation: "restore", message: "The historical file boundary is missing" })
  const selected = new Set<string>(
    session.revert.messageIDs ?? history.ids.slice(index + (session.revert.boundary === "after" ? 1 : 0)),
  )
  if (session.revert.partID) selected.add(session.revert.messageID)
  const files = new Set<RelativePath>()
  for (const message of history.legacy) {
    if (!selected.has(message.info.id)) continue
    for (const part of message.parts) {
      if (
        part.type !== "patch" ||
        (String(message.info.id) === session.revert.messageID &&
          session.revert.partID &&
          part.id < session.revert.partID)
      )
        continue
      for (const file of part.files) {
        const relative = path.relative(location.project.directory, file).replaceAll("\\", "/")
        if (!relative || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative))
          return yield* new Snapshot.Error({ operation: "restore", message: "Snapshot path is outside this project" })
        files.add(RelativePath.make(relative))
      }
    }
  }
  for (const row of history.native) {
    if (!selected.has(row.id)) continue
    const message = yield* Schema.decodeUnknownEffect(SessionMessage.Message)({
      ...row.data,
      id: row.id,
      type: row.type,
    }).pipe(Effect.orDie)
    if (message.type === "assistant") for (const file of message.snapshot?.files ?? []) files.add(file)
  }
  return [...files]
})
