/**
 * Model-facing V2 exact-edit leaf. Relative paths resolve within the active
 * Location. Absolute paths inside that Location are accepted, while explicit
 * absolute external paths retain mutation capability through a separate
 * external_directory approval before edit approval.
 */
export * as EditTool from "./edit"

import { ToolFailure } from "@opencode-ai/llm"
import { FileDiff } from "@opencode-ai/schema/file-diff"
import { createTwoFilesPatch, diffLines } from "diff"
import { Effect, Layer, Option, Schema } from "effect"
import { makeLocationNode } from "../effect/app-node"
import { FileMutation } from "../file-mutation"
import { FileMutationHooks } from "../file-mutation-hooks"
import { FSUtil } from "../fs-util"
import { LocationMutation } from "../location-mutation"
import { PermissionV2 } from "../permission"
import { FilePresentation } from "./file-presentation"
import { ReadState } from "./read-state"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "edit"

export const Input = Schema.Struct({
  path: Schema.String.annotate({
    description:
      "File path to edit. Relative paths resolve within the active Location. Absolute paths inside that Location are accepted; external absolute paths require external_directory approval.",
  }),
  oldString: Schema.String.annotate({ description: "Exact text to replace" }),
  newString: Schema.String.annotate({ description: "Replacement text, which must differ from oldString" }),
  replaceAll: Schema.Boolean.pipe(Schema.optional).annotate({
    description: "Replace all exact occurrences of oldString (default false)",
  }),
})

export const Output = Schema.Struct({
  files: Schema.Array(FileDiff.Info),
  replacements: Schema.Number,
  filePath: Schema.String,
  oldString: Schema.String,
  newString: Schema.String,
  originalFile: Schema.String,
  structuredPatch: Schema.Array(FilePresentation.Hunk),
  userModified: Schema.Boolean,
  replaceAll: Schema.Boolean,
  diagnostics: Schema.optional(Schema.Array(FileMutationHooks.Diagnostic)),
})
export type Output = typeof Output.Type

const normalizeLineEndings = (text: string) => text.replaceAll("\r\n", "\n")
const detectLineEnding = (text: string): "\n" | "\r\n" => (text.includes("\r\n") ? "\r\n" : "\n")
const convertToLineEnding = (text: string, ending: "\n" | "\r\n") =>
  ending === "\n" ? normalizeLineEndings(text) : normalizeLineEndings(text).replaceAll("\n", "\r\n")

const splitBom = (text: string) =>
  text.startsWith("\uFEFF") ? { bom: true, text: text.slice(1) } : { bom: false, text }
const joinBom = (text: string, bom: boolean) => (bom ? `\uFEFF${text}` : text)
const decodeUtf8 = (content: Uint8Array) => {
  const bom = content[0] === 0xef && content[1] === 0xbb && content[2] === 0xbf
  return { bom, content, text: new TextDecoder().decode(bom ? content.slice(3) : content) }
}

const countOccurrences = (content: string, search: string) => {
  if (search === "") return content.length + 1
  let count = 0
  let offset = 0
  while ((offset = content.indexOf(search, offset)) !== -1) {
    count++
    offset += search.length
  }
  return count
}

/** Claude FileEditTool replacement semantics, including empty-replacement newline handling. */
export const applyEditToFile = (
  originalContent: string,
  oldString: string,
  newString: string,
  replaceAll = false,
) => {
  const search = newString === "" && !oldString.endsWith("\n") && originalContent.includes(`${oldString}\n`)
    ? `${oldString}\n`
    : oldString
  if (replaceAll) return originalContent.replaceAll(search, () => newString)
  return originalContent.replace(search, () => newString)
}

/** Claude strips line-end whitespace from replacement text except Markdown hard breaks. */
export const stripTrailingWhitespace = (text: string) =>
  text
    .split(/(\r\n|\n|\r)/)
    .map((part, index) => (index % 2 === 0 ? part.replace(/\s+$/, "") : part))
    .join("")

const DESANITIZATIONS = {
  "<fnr>": "<function_results>",
  "<n>": "<name>",
  "</n>": "</name>",
  "<o>": "<output>",
  "</o>": "</output>",
  "<e>": "<error>",
  "</e>": "</error>",
  "<s>": "<system>",
  "</s>": "</system>",
  "<r>": "<result>",
  "</r>": "</result>",
  "< META_START >": "<META_START>",
  "< META_END >": "<META_END>",
  "< EOT >": "<EOT>",
  "< META >": "<META>",
  "< SOS >": "<SOS>",
  "\n\nH:": "\n\nHuman:",
  "\n\nA:": "\n\nAssistant:",
} as const

const desanitizeMatchString = (text: string) => {
  let result = text
  const applied: Array<{ from: string; to: string }> = []
  for (const [from, to] of Object.entries(DESANITIZATIONS)) {
    const next = result.replaceAll(from, to)
    if (next !== result) applied.push({ from, to })
    result = next
  }
  return { result, applied }
}

const applyDesanitizations = (text: string, replacements: ReadonlyArray<{ from: string; to: string }>) =>
  replacements.reduce((value, replacement) => value.replaceAll(replacement.from, replacement.to), text)

// Claude's FileEditTool accepts straight/curly quote differences produced by
// model output, while preserving the typography already present in the file.
export const normalizeQuotes = (text: string) =>
  text
    .replaceAll("\u2018", "'")
    .replaceAll("\u2019", "'")
    .replaceAll("\u201C", '"')
    .replaceAll("\u201D", '"')

export const findActualString = (content: string, search: string) => {
  if (content.includes(search)) return search
  const normalized = normalizeQuotes(content)
  const index = normalized.indexOf(normalizeQuotes(search))
  return index < 0 ? undefined : content.slice(index, index + search.length)
}

export const preserveQuoteStyle = (oldString: string, actualOldString: string, newString: string) => {
  if (oldString === actualOldString) return newString
  const double = actualOldString.includes("\u201C") || actualOldString.includes("\u201D")
  const single = actualOldString.includes("\u2018") || actualOldString.includes("\u2019")
  let result = newString
  if (double) result = applyCurlyDoubleQuotes(result)
  if (single) result = applyCurlySingleQuotes(result)
  return result
}

function isOpeningQuoteContext(chars: string[], index: number) {
  if (index === 0) return true
  const previous = chars[index - 1]
  return previous === " " || previous === "\t" || previous === "\n" || previous === "\r" ||
    previous === "(" || previous === "[" || previous === "{" || previous === "\u2014" || previous === "\u2013"
}

function applyCurlyDoubleQuotes(value: string) {
  const chars = [...value]
  return chars.map((char, index) => char === '"' ? (isOpeningQuoteContext(chars, index) ? "\u201C" : "\u201D") : char).join("")
}

function applyCurlySingleQuotes(value: string) {
  const chars = [...value]
  return chars.map((char, index) => {
    if (char !== "'") return char
    const previous = index > 0 ? chars[index - 1] : undefined
    const next = index < chars.length - 1 ? chars[index + 1] : undefined
    if (previous !== undefined && next !== undefined && /\p{L}/u.test(previous) && /\p{L}/u.test(next)) return "\u2019"
    return isOpeningQuoteContext(chars, index) ? "\u2018" : "\u2019"
  }).join("")
}

const previewLines = (value: string, prefix: "+" | "-") => {
  const lines = normalizeLineEndings(value).split("\n")
  const shown = lines.slice(0, 6).map((line) => `${prefix}${line.length > 240 ? `${line.slice(0, 240)}...` : line}`)
  if (lines.length > shown.length) shown.push(`${prefix}...`)
  return shown
}

export const toModelOutput = (output: Output, oldString: string, newString: string) =>
  [
    `Edited file successfully: ${output.files[0]?.file}`,
    `Replacements: ${output.replacements}`,
    "```diff",
    ...previewLines(oldString, "-"),
    ...previewLines(newString, "+"),
    "```",
    ...(output.diagnostics?.length
      ? ["", "LSP diagnostics:", ...output.diagnostics.map(formatDiagnostic)]
      : []),
  ].join("\n")

function formatDiagnostic(input: FileMutationHooks.Diagnostic) {
  return `${input.severity.toUpperCase()} [${input.line}:${input.character}] ${input.message}`
}

/** Deferred V2 edit behavior and UX integrations remain visible at the model-facing seam. */
// Claude's current FileEditTool has no additional fuzzy correction strategy;
// exact matching, quote normalization, desanitization, and replacement
// whitespace semantics are implemented above.
// TODO: Add formatter integration after V2 formatter runtime exists.
// TODO: Publish watcher/file-edit events after V2 watcher integration exists. FileMutation now emits the boundary events.
// TODO: Add snapshots / undo after design exists.
// LSP notification and diagnostics are returned by FileMutation's Location host adapter.

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const mutation = yield* LocationMutation.Service
    const files = yield* FileMutation.Service
    const fs = yield* FSUtil.Service
    const permission = yield* PermissionV2.Service
    const readState = yield* ReadState.Service

    yield* tools
      .register({
        [name]: Tool.withPermission(
          Tool.make({
            description:
              "Replace exact text in one file. Relative paths resolve within the active Location. Absolute paths inside the Location are accepted. Explicit external absolute paths require external_directory approval before edit approval.",
            input: Input,
            output: Output,
            toModelOutput: ({ input, output }) => [
              { type: "text", text: toModelOutput(output, input.oldString, input.newString) },
            ],
            execute: (input, context) => {
              const unableToEdit = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                effect.pipe(
                  Effect.mapError((error) =>
                    error instanceof FileMutation.StaleContentError
                      ? new ToolFailure({
                          message: "File changed after permission approval. Read it again before editing.",
                        })
                      : new ToolFailure({ message: `Unable to edit ${input.path}` }),
                  ),
                )

              return Effect.gen(function* () {
                const permissionSource = {
                  type: "tool" as const,
                  messageID: context.assistantMessageID,
                  callID: context.toolCallID,
                }
                if (input.oldString === input.newString) {
                  return yield* new ToolFailure({
                    message: "No changes to apply: oldString and newString are identical.",
                  })
                }

                const target = yield* unableToEdit(mutation.resolve({ path: input.path, kind: "file" }))
                const external = target.externalDirectory
                if (external) {
                  yield* unableToEdit(
                    permission.assert({
                      ...LocationMutation.externalDirectoryPermission(external),
                      sessionID: context.sessionID,
                      agent: context.agent,
                      source: permissionSource,
                    }),
                  )
                }

                yield* unableToEdit(
                  permission.assert({
                    action: "edit",
                    resources: [target.resource],
                    save: ["*"],
                    sessionID: context.sessionID,
                    agent: context.agent,
                    source: permissionSource,
                  }),
                )
                const sourceBytes = yield* unableToEdit(
                  fs.readFile(target.canonical).pipe(
                    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
                  ),
                )
                if (!sourceBytes) {
                  if (input.oldString !== "") {
                    return yield* new ToolFailure({
                      message: `File does not exist: ${input.path}`,
                    })
                  }
                  const replacementText = /\.(md|mdx)$/i.test(input.path)
                    ? input.newString
                    : stripTrailingWhitespace(input.newString)
                  const result = yield* unableToEdit(
                    files.create({ target, content: replacementText }),
                  )
                  const createdInfo = yield* fs.stat(target.canonical).pipe(Effect.catch(() => Effect.succeed(undefined)))
                  yield* readState.set({
                    sessionID: context.sessionID,
                    agent: context.agent,
                    path: target.canonical,
                    content: replacementText,
                    timestamp: createdInfo ? Option.getOrElse(createdInfo.mtime, () => new Date(0)).getTime() : Date.now(),
                    isPartialView: false,
                  })
                  return {
                    files: [
                      {
                        file: result.resource,
                        patch: createTwoFilesPatch(result.resource, result.resource, "", replacementText),
                        status: "added" as const,
                        additions: replacementText.split("\n").length,
                        deletions: 0,
                      },
                    ],
                    replacements: 1,
                    filePath: input.path,
                    oldString: "",
                    newString: input.newString,
                    originalFile: "",
                    structuredPatch: FilePresentation.getPatchFromContents(input.path, "", replacementText),
                    userModified: false,
                    replaceAll: input.replaceAll ?? false,
                    ...(result.diagnostics ? { diagnostics: result.diagnostics } : {}),
                  } satisfies Output
                }

                const source = decodeUtf8(sourceBytes)
                if (input.oldString === "" && source.text.trim() !== "") {
                  return yield* new ToolFailure({
                    message: "Cannot create new file - file already exists.",
                  })
                }
                const read = yield* readState.get({
                  sessionID: context.sessionID,
                  agent: context.agent,
                  path: target.canonical,
                })
                if (!read || read.isPartialView) {
                  return yield* new ToolFailure({
                    message: "File has not been read yet. Read it first before editing it.",
                  })
                }
                const info = yield* unableToEdit(fs.stat(target.canonical))
                const timestamp = Option.getOrElse(info.mtime, () => new Date(0)).getTime()
                const fullRead = read.offset === undefined && read.limit === undefined
                if (timestamp > read.timestamp && (!fullRead || source.text !== read.content)) {
                  return yield* new ToolFailure({
                    message: "File has been modified since read. Read it again before editing it.",
                  })
                }
                const ending = detectLineEnding(source.text)
                const requestedOldString = convertToLineEnding(input.oldString, ending)
                const replacementText = /\.(md|mdx)$/i.test(input.path)
                  ? input.newString
                  : stripTrailingWhitespace(input.newString)
                const requestedNewString = convertToLineEnding(replacementText, ending)
                let actualOldString = findActualString(source.text, requestedOldString)
                let oldString = actualOldString ?? requestedOldString
                let newString = actualOldString
                  ? preserveQuoteStyle(requestedOldString, actualOldString, requestedNewString)
                  : requestedNewString
                if (!actualOldString) {
                  const desanitized = desanitizeMatchString(requestedOldString)
                  const desanitizedOldString = findActualString(source.text, desanitized.result)
                  if (desanitizedOldString) {
                    actualOldString = desanitizedOldString
                    oldString = desanitizedOldString
                    newString = applyDesanitizations(requestedNewString, desanitized.applied)
                  }
                }
                const replacements = countOccurrences(source.text, oldString)
                if (replacements === 0) {
                  return yield* new ToolFailure({
                    message:
                      "Could not find oldString in the file. It must match exactly, including whitespace and indentation.",
                  })
                }
                if (replacements > 1 && input.replaceAll !== true) {
                  return yield* new ToolFailure({
                    message:
                      "Found multiple exact matches for oldString. Provide more surrounding context or set replaceAll to true.",
                  })
                }

                const replaced = applyEditToFile(source.text, oldString, newString, input.replaceAll === true)
                const counts = diffLines(source.text, replaced).reduce(
                  (result, item) => ({
                    additions: result.additions + (item.added ? (item.count ?? 0) : 0),
                    deletions: result.deletions + (item.removed ? (item.count ?? 0) : 0),
                  }),
                  { additions: 0, deletions: 0 },
                )
                const next = splitBom(replaced)
                const result = yield* unableToEdit(
                  files.writeIfUnchanged({
                    target,
                    expected: source.content,
                    content: joinBom(next.text, source.bom || next.bom),
                  }),
                )
                const updatedInfo = yield* fs.stat(target.canonical).pipe(Effect.catch(() => Effect.succeed(undefined)))
                yield* readState.set({
                  sessionID: context.sessionID,
                  agent: context.agent,
                  path: target.canonical,
                  content: replaced,
                  timestamp: updatedInfo ? Option.getOrElse(updatedInfo.mtime, () => new Date(0)).getTime() : Date.now(),
                  isPartialView: false,
                })
                return {
                  files: [
                    {
                      file: result.resource,
                      patch: createTwoFilesPatch(result.resource, result.resource, source.text, replaced),
                      status: "modified" as const,
                      ...counts,
                    },
                  ],
                  replacements,
                  filePath: input.path,
                  oldString,
                  newString: input.newString,
                  originalFile: source.text,
                  structuredPatch: FilePresentation.getPatchFromContents(input.path, source.text, replaced),
                  userModified: false,
                  replaceAll: input.replaceAll ?? false,
                  ...(result.diagnostics ? { diagnostics: result.diagnostics } : {}),
                } satisfies Output
              })
            },
          }),
          "edit",
        ),
      })
      .pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({
  name: "tool/edit",
  layer,
  deps: [ToolRegistry.node, LocationMutation.node, FileMutation.node, FSUtil.node, PermissionV2.node, ReadState.node],
})
