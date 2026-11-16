export * as FileMutation from "./file-mutation"

import { makeLocationNode } from "./effect/app-node"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { dirname, join, relative, sep } from "path"
import { KeyedMutex } from "./effect/keyed-mutex"
import { FSUtil } from "./fs-util"
import { EventV2 } from "./event"
import { FileSystem } from "@stodex-ai/schema/filesystem"
import { FileSystemWatcher } from "@stodex-ai/schema/filesystem-watcher"
import { FileMutationHooks } from "./file-mutation-hooks"

export interface Target {
  readonly workspaceRoot?: string
  readonly canonical: string
  readonly resource: string
}

export interface WriteInput {
  readonly target: Target
  readonly content: string | Uint8Array
}

export interface TextWriteInput {
  readonly target: Target
  readonly content: string
}

export interface ConditionalTextWriteInput extends TextWriteInput {
  readonly expected: Uint8Array
}

export interface ConditionalWriteInput extends WriteInput {
  readonly expected: Uint8Array
}

export interface RemoveInput {
  readonly target: Target
}

export class StaleContentError extends Schema.TaggedErrorClass<StaleContentError>()("FileMutation.StaleContentError", {
  path: Schema.String,
}) {}

export class TargetExistsError extends Schema.TaggedErrorClass<TargetExistsError>()("FileMutation.TargetExistsError", {
  path: Schema.String,
}) {}

export interface WriteResult {
  readonly operation: "write"
  readonly target: string
  readonly resource: string
  readonly existed: boolean
  readonly diagnostics?: ReadonlyArray<FileMutationHooks.Diagnostic>
}

export interface RemoveResult {
  readonly operation: "remove"
  readonly target: string
  readonly resource: string
  readonly existed: boolean
}

export interface Interface {
  /** Create without replacing an existing target. */
  readonly create: (input: WriteInput) => Effect.Effect<WriteResult, TargetExistsError | FSUtil.Error>
  readonly write: (input: WriteInput) => Effect.Effect<WriteResult, FSUtil.Error>
  /** Write text while retaining an existing UTF-8 BOM and emitting at most one BOM. */
  readonly writeTextPreservingBom: (input: TextWriteInput) => Effect.Effect<WriteResult, FSUtil.Error>
  /** Commit text only if the existing bytes are unchanged, preserving one UTF-8 BOM. */
  readonly writeTextIfUnchanged: (
    input: ConditionalTextWriteInput,
  ) => Effect.Effect<WriteResult, StaleContentError | FSUtil.Error>
  /** Commit only if an existing target still has the expected bytes. */
  readonly writeIfUnchanged: (
    input: ConditionalWriteInput,
  ) => Effect.Effect<WriteResult, StaleContentError | FSUtil.Error>
  readonly remove: (input: RemoveInput) => Effect.Effect<RemoveResult, FSUtil.Error>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/v2/FileMutation") {}

/**
 * Serialize file changes by canonical target. Conditional writes compare and
 * write under the same process-local lock so cooperating Stodex mutations do
 * not overwrite changes made from the same stale content.
 */
const locks = KeyedMutex.makeUnsafe<string>()

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const events = Option.getOrUndefined(yield* Effect.serviceOption(EventV2.Service))
    const hooks = yield* FileMutationHooks.Service
    const withTargetLock =
      (target: Target) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        locks.withLock(target.canonical)(Effect.uninterruptible(effect))

    const writeWithParents = Effect.fnUntraced(function* (target: Target, content: string | Uint8Array, flag: "w" | "wx") {
      const write = typeof content === "string"
        ? fs.writeFileString(target.canonical, content, { flag })
        : fs.writeFile(target.canonical, content, { flag })
      yield* write.pipe(
        Effect.catchReason("PlatformError", "NotFound", () =>
          ensureParents(target).pipe(Effect.andThen(write)),
        ),
      )
    })

    const ensureParents = Effect.fnUntraced(function* (target: Target) {
      const parent = dirname(target.canonical)
      if (target.workspaceRoot === undefined) return yield* fs.ensureDir(parent)
      if (!FSUtil.contains(target.workspaceRoot, parent)) return
      // Permission can arrive after deletion. Only mkdir below the original root.
      let directory = target.workspaceRoot
      for (const segment of relative(directory, parent).split(sep).filter(Boolean)) {
        directory = join(directory, segment)
        yield* fs.makeDirectory(directory).pipe(
          Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void),
        )
      }
    })

    const writeResult = (
      target: Target,
      existed: boolean,
      diagnostics?: ReadonlyArray<FileMutationHooks.Diagnostic>,
    ): WriteResult => ({
      operation: "write",
      target: target.canonical,
      resource: target.resource,
      existed,
      ...(diagnostics && diagnostics.length > 0 ? { diagnostics } : {}),
    })

    const notifyTextWrite = (input: {
      readonly target: Target
      readonly content: string
      readonly operation: "add" | "change"
    }) =>
      hooks.afterWrite(input).pipe(Effect.catch(() => Effect.succeed<ReadonlyArray<FileMutationHooks.Diagnostic>>([])))

    const removeResult = (target: Target, existed: boolean): RemoveResult => ({
      operation: "remove",
      target: target.canonical,
      resource: target.resource,
      existed,
    })

    const publishUpdated = (target: Target, event: "add" | "change") => {
      if (!events) return Effect.void
      return events.publish(FileSystem.Event.Edited, { file: target.canonical }).pipe(
        Effect.andThen(events.publish(FileSystemWatcher.Event.Updated, { file: target.canonical, event })),
        Effect.asVoid,
      )
    }

    const write = Effect.fn("FileMutation.write")((input: WriteInput) =>
      withTargetLock(input.target)(
        Effect.gen(function* () {
          const existed = yield* fs.exists(input.target.canonical)
          yield* writeWithParents(input.target, input.content, "w")
          yield* publishUpdated(input.target, existed ? "change" : "add")
          const diagnostics = typeof input.content === "string"
            ? yield* notifyTextWrite({ target: input.target, content: input.content, operation: existed ? "change" : "add" })
            : []
          return writeResult(input.target, existed, diagnostics)
        }),
      ),
    )

    const writeTextPreservingBom = Effect.fn("FileMutation.writeTextPreservingBom")((input: TextWriteInput) =>
      withTargetLock(input.target)(
        Effect.gen(function* () {
          const next = splitBom(input.content)
          const current = yield* fs
            .readFile(input.target.canonical)
            .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)))
          const content = joinBom(next.text, Boolean(current && hasUtf8Bom(current)) || next.bom)
          yield* writeWithParents(input.target, content, "w")
          yield* publishUpdated(input.target, current !== undefined ? "change" : "add")
          const diagnostics = yield* notifyTextWrite({
            target: input.target,
            content,
            operation: current !== undefined ? "change" : "add",
          })
          return writeResult(input.target, current !== undefined, diagnostics)
        }),
      ),
    )

    const writeTextIfUnchanged = Effect.fn("FileMutation.writeTextIfUnchanged")((input: ConditionalTextWriteInput) =>
      withTargetLock(input.target)(
        Effect.gen(function* () {
          const current = yield* fs.readFile(input.target.canonical)
          if (!sameBytes(current, input.expected)) {
            return yield* new StaleContentError({ path: input.target.canonical })
          }
          const next = splitBom(input.content)
          const bom = Boolean(current && hasUtf8Bom(current)) || next.bom
          yield* fs.writeWithDirs(input.target.canonical, joinBom(next.text, bom))
          yield* publishUpdated(input.target, "change")
          const content = joinBom(next.text, Boolean(current && hasUtf8Bom(current)) || next.bom)
          const diagnostics = yield* notifyTextWrite({ target: input.target, content, operation: "change" })
          return writeResult(input.target, true, diagnostics)
        }),
      ),
    )

    const create = Effect.fn("FileMutation.create")((input: WriteInput) =>
      withTargetLock(input.target)(
        Effect.gen(function* () {
          yield* writeWithParents(input.target, input.content, "wx").pipe(
            Effect.catchReason("PlatformError", "AlreadyExists", () =>
              Effect.fail(new TargetExistsError({ path: input.target.canonical })),
            ),
          )
          yield* publishUpdated(input.target, "add")
          const diagnostics = typeof input.content === "string"
            ? yield* notifyTextWrite({ target: input.target, content: input.content, operation: "add" })
            : []
          return writeResult(input.target, false, diagnostics)
        }),
      ),
    )

    const writeIfUnchanged = Effect.fn("FileMutation.writeIfUnchanged")((input: ConditionalWriteInput) =>
      withTargetLock(input.target)(
        Effect.gen(function* () {
          const current = yield* fs.readFile(input.target.canonical)
          if (!sameBytes(current, input.expected)) {
            return yield* new StaleContentError({ path: input.target.canonical })
          }
          yield* typeof input.content === "string"
            ? fs.writeFileString(input.target.canonical, input.content)
            : fs.writeFile(input.target.canonical, input.content)
          yield* publishUpdated(input.target, "change")
          const diagnostics = typeof input.content === "string"
            ? yield* notifyTextWrite({ target: input.target, content: input.content, operation: "change" })
            : []
          return writeResult(input.target, true, diagnostics)
        }),
      ),
    )

    const remove = Effect.fn("FileMutation.remove")((input: RemoveInput) =>
      withTargetLock(input.target)(
        Effect.gen(function* () {
          const existed = yield* fs.remove(input.target.canonical).pipe(
            Effect.as(true),
            Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
          )
          if (existed && events)
            yield* events.publish(FileSystemWatcher.Event.Updated, { file: input.target.canonical, event: "unlink" })
          return removeResult(input.target, existed)
        }),
      ),
    )

    return Service.of({ create, write, writeTextPreservingBom, writeTextIfUnchanged, writeIfUnchanged, remove })
  }),
)

function splitBom(text: string) {
  const stripped = text.replace(/^\uFEFF+/, "")
  return { bom: stripped.length !== text.length, text: stripped }
}

function joinBom(text: string, bom: boolean) {
  const stripped = splitBom(text).text
  return bom ? `\uFEFF${stripped}` : stripped
}

function hasUtf8Bom(content: Uint8Array) {
  return content[0] === 0xef && content[1] === 0xbb && content[2] === 0xbf
}

function sameBytes(left: Uint8Array, right: Uint8Array) {
  if (left.length !== right.length) return false
  return left.every((byte, index) => byte === right[index])
}

export const locationLayer = layer

export const node = makeLocationNode({ service: Service, layer, deps: [FSUtil.node, FileMutationHooks.node] })

/**
 * Deferred until the corresponding V2 integrations exist.
 */
// TODO: Add formatter integration after V2 formatter runtime exists.
// TODO: Add snapshots / undo after V2 snapshot design exists.
// LSP notifications and diagnostics are supplied by the optional Location host adapter.
// TODO: Design multi-file transactions / rollback if apply_patch needs atomic edits.
// Until then, edits are sequential and report partial application.
// TODO: Define crash recovery and idempotency for side effects between Tool.Called and durable settlement.
