/**
 * Model-facing V2 file-write leaf. Relative paths resolve within the active
 * Location. Absolute paths inside that Location are accepted, while explicit
 * absolute external paths retain mutation capability through a separate
 * external_directory approval before edit approval.
 */
export * as WriteTool from "./write"

import { ToolFailure } from "@stodex-ai/llm"
import { Effect, Layer, Option, Schema } from "effect"
import { makeLocationNode } from "../effect/app-node"
import { FileMutation } from "../file-mutation"
import { FileMutationHooks } from "../file-mutation-hooks"
import { FSUtil } from "../fs-util"
import { LocationMutation } from "../location-mutation"
import { PermissionV2 } from "../permission"
import { FilePresentation } from "./file-presentation"
import { truncatedHtmlHeader } from "./html-document"
import { ReadState } from "./read-state"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "write"

// TODO: Revisit whether model-facing mutation schemas should prefer absolute `filePath` naming for trained-in compatibility after evaluating model behavior.
export const Input = Schema.Struct({
  path: Schema.String.annotate({
    description:
      "File path to write. Relative paths resolve within the active Location. Absolute paths inside that Location are accepted; external absolute paths require external_directory approval.",
  }),
  content: Schema.String.annotate({ description: "Content to write to the file" }),
})

export const Output = Schema.Struct({
  operation: Schema.Literal("write"),
  target: Schema.String,
  resource: Schema.String,
  existed: Schema.Boolean,
  type: Schema.Literals(["create", "update"]),
  filePath: Schema.String,
  content: Schema.String,
  structuredPatch: Schema.Array(FilePresentation.Hunk),
  originalFile: Schema.NullOr(Schema.String),
  diagnostics: Schema.optional(Schema.Array(FileMutationHooks.Diagnostic)),
})
export type Output = typeof Output.Type

export const toModelOutput = (output: Output) =>
  `${output.existed ? "Wrote" : "Created"} file successfully: ${output.resource}${
    output.diagnostics?.length ? `\n\nLSP diagnostics:\n${output.diagnostics.map(formatDiagnostic).join("\n")}` : ""
  }`

/** Deferred V2 write UX integrations remain visible at the model-facing seam. */
// TODO: Add formatter integration after V2 formatter runtime exists.
// TODO: Publish watcher/file-edit events after V2 watcher integration exists. FileMutation now emits the boundary events.
// TODO: Add snapshots / undo after design exists.
// LSP notification and diagnostics are returned by FileMutation's Location host adapter.

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const mutation = yield* LocationMutation.Service
    const files = yield* FileMutation.Service
    const permission = yield* PermissionV2.Service
    const fs = yield* FSUtil.Service
    const readState = yield* ReadState.Service

    yield* tools
      .register({
        [name]: Tool.withPermission(
          Tool.make({
            description:
              "Write content to one file. Relative paths resolve within the active Location. Absolute paths inside the Location are accepted. Explicit external absolute paths require external_directory approval before edit approval.",
            input: Input,
            output: Output,
            toModelOutput: ({ output }) => [{ type: "text", text: toModelOutput(output) }],
            execute: (input, context) =>
              Effect.gen(function* () {
                const source = {
                  type: "tool" as const,
                  messageID: context.assistantMessageID,
                  callID: context.toolCallID,
                }
                const target = yield* mutation.resolve({ path: input.path, kind: "file" })
                const external = target.externalDirectory
                if (external)
                  yield* permission.assert({
                    ...LocationMutation.externalDirectoryPermission(external),
                    sessionID: context.sessionID,
                    agent: context.agent,
                    source,
                  })
                yield* permission.assert({
                  action: "edit",
                  resources: [target.resource],
                  save: ["*"],
                  sessionID: context.sessionID,
                  agent: context.agent,
                  source,
                })
                const current = yield* fs
                  .readFile(target.canonical)
                  .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)))
                if (!current) {
                  const failure = truncatedHtmlHeader(input.path, input.content)
                  if (failure) return yield* failure
                  const result = yield* files.create({ target, content: input.content.replace(/^\uFEFF+/, "\uFEFF") })
                  const createdInfo = yield* fs
                    .stat(target.canonical)
                    .pipe(Effect.catch(() => Effect.succeed(undefined)))
                  yield* readState.set({
                    sessionID: context.sessionID,
                    agent: context.agent,
                    path: target.canonical,
                    content: input.content.replace(/^\uFEFF+/, ""),
                    timestamp: createdInfo
                      ? Option.getOrElse(createdInfo.mtime, () => new Date(0)).getTime()
                      : Date.now(),
                    isPartialView: false,
                  })
                  return {
                    ...result,
                    type: "create" as const,
                    filePath: input.path,
                    content: input.content,
                    structuredPatch: [],
                    originalFile: null,
                  } satisfies Output
                }
                const read = yield* readState.get({
                  sessionID: context.sessionID,
                  agent: context.agent,
                  path: target.canonical,
                })
                if (!read || read.isPartialView)
                  return yield* new ToolFailure({
                    message: "File has not been read yet. Read it first before writing to it.",
                  })
                const currentText = new TextDecoder().decode(current)
                const fullRead = read.offset === undefined && read.limit === undefined
                if (!fullRead || currentText !== read.content)
                  return yield* new ToolFailure({
                    message: "File has been modified since read. Read it again before writing to it.",
                  })
                const result = yield* files.writeTextIfUnchanged({
                  target,
                  expected: current,
                  content: input.content,
                })
                const updatedInfo = yield* fs.stat(target.canonical).pipe(Effect.catch(() => Effect.succeed(undefined)))
                yield* readState.set({
                  sessionID: context.sessionID,
                  agent: context.agent,
                  path: target.canonical,
                  content: input.content.replace(/^\uFEFF+/, ""),
                  timestamp: updatedInfo
                    ? Option.getOrElse(updatedInfo.mtime, () => new Date(0)).getTime()
                    : Date.now(),
                  isPartialView: false,
                })
                return {
                  ...result,
                  type: currentText ? ("update" as const) : ("create" as const),
                  filePath: input.path,
                  content: input.content,
                  structuredPatch: currentText
                    ? FilePresentation.getPatchFromContents(input.path, currentText, input.content)
                    : [],
                  originalFile: currentText || null,
                } satisfies Output
              }).pipe(
                Effect.mapError((error) =>
                  error instanceof FileMutation.StaleContentError
                    ? new ToolFailure({
                        message: "File changed after permission approval. Read it again before writing.",
                      })
                    : Tool.executionFailure(error, `Unable to write ${input.path}`),
                ),
              ),
          }),
          "edit",
        ),
      })
      .pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({
  name: "tool/write",
  layer,
  deps: [ToolRegistry.node, LocationMutation.node, FileMutation.node, FSUtil.node, PermissionV2.node, ReadState.node],
})

function formatDiagnostic(input: FileMutationHooks.Diagnostic) {
  return `${input.severity.toUpperCase()} [${input.line}:${input.character}] ${input.message}`
}
