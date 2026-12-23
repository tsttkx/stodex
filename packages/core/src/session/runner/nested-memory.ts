export * as NestedMemory from "./nested-memory"

import { Effect } from "effect"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { ClaudeInstructions } from "../../claude-instructions"
import { Config } from "../../config"
import { FSUtil } from "../../fs-util"
import { Flag } from "../../flag/flag"
import { Global } from "../../global"
import { Location } from "../../location"
import { SessionMessage } from "../message"

const instructionFiles = ["STODEX.md", "STODEX.local.md"] as const
const READ_FILE_STATE_CACHE_SIZE = 100

export type Attachment = {
  readonly path: string
  readonly content: string
  readonly triggerPath: string
}

export type Prepared = {
  readonly attachments: ReadonlyArray<Attachment>
  readonly processedTriggerIDs: ReadonlyArray<string>
}

export type ClaudeInstructionLoaded = {
  readonly file: ClaudeInstructions.File
  readonly triggerPath: string
  readonly loadReason: "nested_traversal" | "path_glob_match" | "include"
}

type Trigger = {
  readonly id: string
  readonly path: string
}

export const prepare = Effect.fn("NestedMemory.prepare")(function* (input: {
  readonly messages: ReadonlyArray<SessionMessage.Message>
  readonly root: string
  readonly fs: FSUtil.Interface
  readonly config: Config.Interface
  readonly global: Global.Interface
  readonly location: Location.Interface
  readonly onClaudeInstructionLoaded?: (input: ClaudeInstructionLoaded) => Effect.Effect<void>
}) {
  const processed = new Set<string>()
  const nestedPaths: string[] = []
  const readPaths: string[] = []
  const triggers: Trigger[] = []

  for (const message of input.messages) {
    const metadata = nestedMemoryMetadata(message.metadata)
    if (metadata?.path) nestedPaths.push(metadata.path)
    for (const id of metadata?.processedTriggerIDs ?? []) processed.add(id)

    const restored = compactFile(message)
    if (restored) {
      readPaths.push(restored.path)
      if (!restored.directory) triggers.push({ id: message.id, path: restored.path })
    }

    if (message.type !== "assistant") continue
    for (const part of message.content) {
      if (part.type !== "tool" || part.name !== "read" || part.state.status !== "completed") continue
      const filename = part.state.input.path
      if (typeof filename !== "string") continue
      readPaths.push(filename)
      if (!Array.isArray(part.state.structured.entries)) triggers.push({ id: part.id, path: filename })
    }
  }

  const pending = triggers.filter((trigger) => {
    if (processed.has(trigger.id)) return false
    processed.add(trigger.id)
    return true
  })
  if (pending.length === 0) return undefined

  const root = yield* input.fs.resolve(input.root)
  const recentReadPaths = new Set<string>()
  for (let i = readPaths.length - 1; i >= 0 && recentReadPaths.size < READ_FILE_STATE_CACHE_SIZE; i--)
    recentReadPaths.add(resolve(root, readPaths[i]!))
  const loaded = new Set(
    yield* Effect.forEach([...nestedPaths, ...recentReadPaths], (filename) => input.fs.resolve(resolve(root, filename)), {
      concurrency: "unbounded",
    }),
  )
  const attachments: Attachment[] = []
  const targets = new Set<string>()
  const checked = new Set<string>()
  // Keep negative lookups local to one preparation. A later turn may have added instructions.
  const emptyRules = new Set<string>()
  const missingFiles = new Set<string>()

  for (const trigger of pending) {
    const target = yield* input.fs.resolve(resolve(root, trigger.path))
    if (!contains(root, target) || targets.has(target)) continue
    targets.add(target)
    if (!Flag.STODEX_DISABLE_PROJECT_CONFIG) {
      const directories: string[] = []
      let current = dirname(target)
      while (current !== root && contains(root, current)) {
        directories.push(current)
        current = dirname(current)
      }

      for (const directory of directories.reverse()) {
        for (const filename of instructionFiles) {
          const path = join(directory, filename)
          if (checked.has(path)) continue
          const candidate = yield* input.fs.resolve(path)
          if (candidate === target) continue
          checked.add(path)
          if (loaded.has(candidate)) continue
          const content = yield* input.fs
            .readFileStringSafe(candidate)
            .pipe(Effect.catch(() => Effect.succeed(undefined)))
          if (!content?.trim()) continue
          loaded.add(candidate)
          attachments.push({ path: candidate, content, triggerPath: target })
        }
      }
    }

    const discovered = yield* ClaudeInstructions.discoverNested({
      fs: input.fs,
      config: input.config,
      global: input.global,
      location: input.location,
      target,
      resolvedLoaded: loaded,
      emptyRules,
      missingFiles,
    })
    if (!Array.isArray(discovered)) continue
    for (const file of discovered as ReadonlyArray<ClaudeInstructions.File>) {
      const canonical = yield* input.fs.resolve(file.path)
      if (loaded.has(canonical)) continue
      loaded.add(canonical)
      yield* input.onClaudeInstructionLoaded?.({
        file,
        triggerPath: target,
        loadReason: file.globs !== undefined ? "path_glob_match" : file.parent !== undefined ? "include" : "nested_traversal",
      }) ?? Effect.void
      attachments.push({ path: file.path, content: file.content, triggerPath: target })
    }
  }

  return {
    attachments,
    processedTriggerIDs: pending.map((trigger) => trigger.id),
  } satisfies Prepared
})

export const message = (attachment: Attachment) =>
  `<system-reminder>\nContents of ${attachment.path}:\n\n${attachment.content}\n</system-reminder>`

export const attachmentMetadata = (attachment: Attachment) => ({
  modelVisible: true,
  nestedMemory: {
    path: attachment.path,
    triggerPath: attachment.triggerPath,
  },
})

export const processedMetadata = (processedTriggerIDs: ReadonlyArray<string>) => ({
  modelVisible: false,
  nestedMemory: { processedTriggerIDs },
})

function nestedMemoryMetadata(metadata: Readonly<Record<string, unknown>> | undefined) {
  const nested = metadata?.nestedMemory
  if (typeof nested !== "object" || nested === null) return
  const path = "path" in nested && typeof nested.path === "string" ? nested.path : undefined
  const processedTriggerIDs =
    "processedTriggerIDs" in nested && Array.isArray(nested.processedTriggerIDs)
      ? nested.processedTriggerIDs.filter((id): id is string => typeof id === "string")
      : []
  return { path, processedTriggerIDs }
}

function compactFile(message: SessionMessage.Message) {
  if (message.type !== "synthetic") return
  const attachment = message.metadata?.compactionAttachment
  if (typeof attachment !== "object" || attachment === null || !("type" in attachment)) return
  if (attachment.type !== "file" && attachment.type !== "compact_file_reference") return
  if (!("filename" in attachment) || typeof attachment.filename !== "string") return
  const directory =
    attachment.type === "file" &&
    "result" in attachment &&
    typeof attachment.result === "object" &&
    attachment.result !== null &&
    "type" in attachment.result &&
    attachment.result.type === "json" &&
    "value" in attachment.result &&
    typeof attachment.result.value === "object" &&
    attachment.result.value !== null &&
    "entries" in attachment.result.value &&
    Array.isArray(attachment.result.value.entries)
  return { path: attachment.filename, directory }
}

function contains(parent: string, child: string) {
  const result = relative(parent, child)
  return result === "" || (!isAbsolute(result) && result !== ".." && !result.startsWith(`..${sep}`))
}
