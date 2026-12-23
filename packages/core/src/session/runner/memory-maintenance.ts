export * as MemoryMaintenance from "./memory-maintenance"

import { basename, dirname, join } from "node:path"
import { open, readdir, stat } from "node:fs/promises"
import { Cause, DateTime, Effect } from "effect"
import { AgentV2 } from "../../agent"
import type { Config } from "../../config"
import { Database } from "../../database/database"
import { EventV2 } from "../../event"
import type { FSUtil } from "../../fs-util"
import type { Global } from "../../global"
import { Hook } from "../../hook"
import { InstructionContext } from "../../instruction-context"
import { Location } from "../../location"
import { SessionEvent } from "../event"
import { SessionFork } from "../fork"
import { SessionMessage } from "../message"
import { Prompt } from "../prompt"
import type { CacheSafeParams, QueryParams, RunError } from "./index"
import type { SessionSchema } from "../schema"
import { SessionStore } from "../store"
import { MemoryExtractionPrompt } from "./memory-extraction-prompt"
import { ExperienceExtraction } from "./experience-extraction"
import { MemoryWrites } from "./memory-writes"
import { isReadOnlyBashCommand } from "../../tool/bash-read-only"

type Runner = {
  readonly query: (input: QueryParams) => Effect.Effect<void, RunError>
  readonly releaseCacheSafeParams: (sessionID: SessionSchema.ID) => Effect.Effect<void>
}

type State = {
  running: boolean
  cursor?: SessionMessage.ID
  pending?: Input
}

type Input = {
  readonly parent: SessionSchema.Info
  readonly messages: ReadonlyArray<SessionMessage.Message>
  readonly cacheSafeParams: CacheSafeParams
  readonly runner: Runner
}

export function make(input: {
  readonly experience: ExperienceExtraction.Interface
  readonly config: Config.Interface
  readonly events: EventV2.Interface
  readonly fs: FSUtil.Interface
  readonly global: Global.Interface
  readonly location: Location.Interface
  readonly agents: AgentV2.Interface
  readonly database: Database.Interface
  readonly hooks: Hook.Interface
  readonly store: SessionStore.Interface
}) {
  const states = new Map<SessionSchema.ID, State>()

  const process = Effect.fn("MemoryMaintenance.process")(function* (current: Input) {
    const state = states.get(current.parent.id)
    const index = state?.cursor ? current.messages.findIndex((message) => message.id === state.cursor) : -1
    const messages = current.messages.slice(index >= 0 ? index + 1 : 0)
    const memoryPath = yield* InstructionContext.resolveMemoryPath({
      fs: input.fs,
      config: input.config,
      global: input.global,
      location: input.location,
    })
    if (!memoryPath) {
      if (state) state.cursor = current.messages.at(-1)?.id
      return
    }
    const memoryDirectory = dirname(memoryPath)
    const experience = current.parent.parentID ? undefined : input.experience
    const direct = MemoryWrites.paths(messages, memoryDirectory, input.location.directory)
    if (direct.length > 0) {
      if (experience?.save)
        yield* ExperienceExtraction.extract(experience, {
          sessionID: current.parent.id,
          directory: memoryDirectory,
          paths: direct,
        })
      const cursor = current.messages.at(-1)?.id
      if (state && cursor) state.cursor = cursor
      return
    }
    const manifest = yield* Effect.promise(() => scan(memoryDirectory))
    const result = yield* SessionFork.run(
      {
        parent: current.parent,
        prompt: Prompt.make({
          text: MemoryExtractionPrompt.build(modelVisibleCount(messages), manifest) +
            (experience?.save ? ExperienceExtraction.prompt : ""),
        }),
        cacheSafeParams: current.cacheSafeParams,
        canUseTool: (tool, value) =>
          Effect.promise(() => canUseMemoryTool(tool.name, value, memoryDirectory, input.location.directory)).pipe(
            Effect.map((allowed) =>
              allowed
                ? { behavior: "allow" as const, updatedInput: value }
                : {
                    behavior: "deny" as const,
                    message: `only Read, Grep, Glob, and Edit/Write within ${memoryDirectory} are allowed`,
                  },
            ),
          ),
        permissions: [
          { action: "read", resource: "*", effect: "allow" },
          { action: "grep", resource: "*", effect: "allow" },
          { action: "glob", resource: "*", effect: "allow" },
          { action: "bash", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "allow" },
          { action: "write", resource: "*", effect: "allow" },
          { action: "external_directory", resource: "*", effect: "allow" },
        ],
        querySource: "extract_memories",
        forkLabel: "extract_memories",
        skipTranscript: true,
        maxTurns: 5,
        runStopHooks: false,
      },
      current.runner,
    ).pipe(
      Effect.provideService(AgentV2.Service, input.agents),
      Effect.provideService(Database.Service, input.database),
      Effect.provideService(EventV2.Service, input.events),
      Effect.provideService(Hook.Service, input.hooks),
      Effect.provideService(Location.Service, input.location),
      Effect.provideService(SessionStore.Service, input.store),
    )
    const paths = MemoryWrites.paths(result.messages, memoryDirectory, input.location.directory).filter((file) => basename(file) !== "MEMORY.md")
    if (paths.length > 0)
      yield* input.events.publish(SessionEvent.Synthetic, {
        sessionID: current.parent.id,
        messageID: SessionMessage.ID.create(),
        timestamp: yield* DateTime.now,
        text: `Saved ${paths.length} ${paths.length === 1 ? "memory" : "memories"}`,
        metadata: { modelVisible: false, memorySavedPaths: paths, memorySavedVerb: "Saved" },
      })
    const assistant = result.messages.findLast((message) => message.type === "assistant")
    if (experience?.save && assistant?.finish === "stop" && !assistant.error &&
      !assistant.content.some((part) => part.type === "tool")) {
      yield* ExperienceExtraction.extract(experience, {
        sessionID: current.parent.id,
        directory: memoryDirectory,
        paths,
        reply: assistant.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n"),
      })
    }
    const cursor = current.messages.at(-1)?.id
    if (state && cursor) state.cursor = cursor
  })

  const drain = (current: Input): Effect.Effect<void> =>
    process(current).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning("memory extraction failed", { sessionID: current.parent.id, cause }),
      ),
      Effect.andThen(
        Effect.suspend(() => {
          const state = states.get(current.parent.id)
          const next = state?.pending
          if (!next) {
            if (state) state.running = false
            return Effect.void
          }
          state.pending = undefined
          return drain(next)
        }),
      ),
    )

  return {
    extract: (current: Input) =>
      Effect.suspend(() => {
        const state = states.get(current.parent.id)
        if (state?.running) {
          state.pending = current
          return Effect.void
        }
        states.set(current.parent.id, { ...state, running: true, pending: undefined })
        return drain(current).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              const state = states.get(current.parent.id)
              if (state) { state.running = false
          state.pending = undefined
              }
            }),
          ),
        )
      }),
  }
}

function modelVisibleCount(messages: ReadonlyArray<SessionMessage.Message>) {
  return messages.filter((message) => message.type === "user" || message.type === "assistant").length
}

async function canUseMemoryTool(name: string, value: unknown, memoryDirectory: string, cwd: string) {
  if (name === "read" || name === "grep" || name === "glob") return true
  if (name === "bash") return isReadOnlyBashCommand(toolCommand(value) ?? "", cwd)
  if (name !== "edit" && name !== "write") return false
  return MemoryWrites.canWrite(memoryDirectory, toolPath(value), cwd)
}

function toolPath(input: unknown) {
  if (typeof input !== "object" || input === null) return
  if ("path" in input && typeof input.path === "string") return input.path
  if ("file_path" in input && typeof input.file_path === "string") return input.file_path
  if ("filePath" in input && typeof input.filePath === "string") return input.filePath
}

function toolCommand(input: unknown) {
  if (typeof input !== "object" || input === null) return
  if ("command" in input && typeof input.command === "string") return input.command
}

async function scan(memoryDirectory: string) {
  const files = await readdir(memoryDirectory, { recursive: true }).catch(() => [])
  const headers = await Promise.allSettled(
    files
      .filter((file) => file.endsWith(".md") && basename(file) !== "MEMORY.md")
      .map(async (file) => {
        const { default: matter } = await import("gray-matter")
        const target = join(memoryDirectory, file)
        const info = await stat(target)
        const descriptor = await open(target, "r")
        const buffer = Buffer.alloc(Math.min(info.size, 64 * 1_024))
        const output = await descriptor.read(buffer, 0, buffer.length, 0).finally(() => descriptor.close())
        const metadata = matter(buffer.subarray(0, output.bytesRead).toString("utf8").split("\n").slice(0, 30).join("\n")).data
        return {
          file,
          mtime: info.mtimeMs,
          description: typeof metadata.description === "string" ? metadata.description : undefined,
          type: typeof metadata.type === "string" ? metadata.type : undefined,
        }
      }),
  )
  return headers
    .flatMap((header) => (header.status === "fulfilled" ? [header.value] : []))
    .toSorted((left, right) => right.mtime - left.mtime)
    .slice(0, 200)
    .map(
      (header) =>
        `- ${header.type ? `[${header.type}] ` : ""}${header.file} (${new Date(header.mtime).toISOString()})${header.description ? `: ${header.description}` : ""}`,
    )
    .join("\n")
}
