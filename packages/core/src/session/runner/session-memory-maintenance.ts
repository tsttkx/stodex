export * as SessionMemoryMaintenance from "./session-memory-maintenance"

import { dirname, join } from "node:path"
import { Deferred, Effect, Option } from "effect"
import { AgentV2 } from "../../agent"
import { Config } from "../../config"
import { Database } from "../../database/database"
import { EventV2 } from "../../event"
import type { FSUtil } from "../../fs-util"
import type { Global } from "../../global"
import { Hook } from "../../hook"
import { InstructionContext } from "../../instruction-context"
import { Location } from "../../location"
import { Token } from "../../util/token"
import { ReadState } from "../../tool/read-state"
import { SessionFork } from "../fork"
import { SessionMessage } from "../message"
import { Prompt } from "../prompt"
import type { SessionSchema } from "../schema"
import { SessionStore } from "../store"
import { SummaryFailedError, type CacheSafeParams, type QueryParams, type RunError } from "./index"
import { SessionMemoryPrompt } from "./session-memory-prompt"

const DEFAULT_CONFIG = {
  minimumMessageTokensToInit: 10_000,
  minimumTokensBetweenUpdate: 5_000,
  toolCallsBetweenUpdates: 3,
}

type Runner = {
  readonly query: (input: QueryParams) => Effect.Effect<void, RunError>
  readonly releaseCacheSafeParams: (sessionID: SessionSchema.ID) => Effect.Effect<void>
}

type Input = {
  readonly force?: boolean
  readonly parent: SessionSchema.Info
  readonly messages: ReadonlyArray<SessionMessage.Message>
  readonly cacheSafeParams: CacheSafeParams
  readonly runner: Runner
}

type State = {
  readonly queue: Input[]
  running: boolean
  initialized: boolean
  tokensAtLastExtraction: number
  lastMemoryMessageID?: SessionMessage.ID
  lastSummarizedMessageID?: SessionMessage.ID
  extractionStartedAt?: number
  settled?: Deferred.Deferred<void>
}

export function make(input: {
  readonly config: Config.Interface
  readonly events: EventV2.Interface
  readonly fs: FSUtil.Interface
  readonly global: Global.Interface
  readonly location: Location.Interface
  readonly agents: AgentV2.Interface
  readonly database: Database.Interface
  readonly hooks: Hook.Interface
  readonly readState: ReadState.Interface
  readonly store: SessionStore.Interface
}) {
  const states = new Map<SessionSchema.ID, State>()
  const memoryPath = (sessionID: SessionSchema.ID) =>
    join(
      input.global.config,
      "projects",
      input.location.directory.replace(/[^a-zA-Z0-9]/g, "-"),
      sessionID,
      "session-memory",
      "summary.md",
    )
  const get = (sessionID: SessionSchema.ID) => {
    const existing = states.get(sessionID)
    if (existing) return existing
    const created: State = {
      queue: [],
      running: false,
      initialized: false,
      tokensAtLastExtraction: 0,
    }
    states.set(sessionID, created)
    return created
  }

  const process = Effect.fn("SessionMemoryMaintenance.process")(function* (current: Input) {
    const resolved = yield* InstructionContext.resolvePaths({
      fs: input.fs,
      config: input.config,
      global: input.global,
      location: input.location,
    })
    if (!current.force && !resolved.resolvedAutoMemoryPath) return
    const entries = yield* input.config.entries()
    if (!current.force && Config.latest(entries, "compaction")?.auto === false) return

    const state = get(current.parent.id)
    const tokens = tokenCount(current.messages)
    if (!state.initialized) {
      if (!current.force && tokens < DEFAULT_CONFIG.minimumMessageTokensToInit) return
      state.initialized = true
    }
    const hasTokenThreshold = tokens - state.tokensAtLastExtraction >= DEFAULT_CONFIG.minimumTokensBetweenUpdate
    if (!current.force && !hasTokenThreshold) return
    const start = state.lastMemoryMessageID
      ? current.messages.findIndex((message) => message.id === state.lastMemoryMessageID) + 1
      : 0
    const toolCalls = current.messages
      .slice(Math.max(0, start))
      .reduce(
        (total, message) =>
          total + (message.type === "assistant" ? message.content.filter((part) => part.type === "tool").length : 0),
        0,
      )
    const lastAssistant = current.messages.findLast((message) => message.type === "assistant")
    const lastHasTools = lastAssistant?.type === "assistant" && lastAssistant.content.some((part) => part.type === "tool")
    if (!current.force && toolCalls < DEFAULT_CONFIG.toolCallsBetweenUpdates && lastHasTools) return
    state.lastMemoryMessageID = current.messages.at(-1)?.id
    state.extractionStartedAt = Date.now()

    const path = memoryPath(current.parent.id)
    yield* input.fs.ensureDir(dirname(path)).pipe(Effect.orDie)
    yield* input.fs.chmod(dirname(path), 0o700).pipe(Effect.ignore)
    const existing = yield* input.fs.readFileStringSafe(path).pipe(Effect.orDie)
    if (existing === undefined) {
      yield* input.fs
        .writeWithDirs(path, yield* Effect.promise(() => SessionMemoryPrompt.template(input.global.config)), 0o600)
        .pipe(Effect.orDie)
    }
    const currentMemory = yield* input.fs.readFileStringSafe(path).pipe(Effect.orDie)
    const prompt = yield* Effect.promise(() =>
      SessionMemoryPrompt.build({
        currentNotes: currentMemory ?? "",
        notesPath: path,
        configDirectory: input.global.config,
      }),
    )
    const result = yield* SessionFork.run(
      {
        parent: current.parent,
        prompt: Prompt.make({ text: prompt }),
        cacheSafeParams: current.cacheSafeParams,
        canUseTool: (tool, value) =>
          Effect.succeed(
            tool.name === "edit" && toolPath(value) === path
              ? { behavior: "allow" as const, updatedInput: value }
              : { behavior: "deny" as const, message: `only edit on ${path} is allowed` },
          ),
        permissions: [
          { action: "edit", resource: "*", effect: "allow" },
          { action: "external_directory", resource: "*", effect: "allow" },
        ],
        querySource: "session_memory",
        forkLabel: "session_memory",
        runStopHooks: false,
        prepareChild: ({ session, agent }) =>
          input.fs.stat(path).pipe(
            Effect.orDie,
            Effect.flatMap((info) =>
              input.readState.set({
                sessionID: session.id,
                agent,
                path,
                content: currentMemory ?? "",
                timestamp: Option.getOrElse(info.mtime, () => new Date(0)).getTime(),
                isPartialView: false,
              }),
            ),
          ),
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
    const last = result.messages.findLast((message) => message.type === "assistant")
    if (current.force && last?.type === "assistant" && last.error)
      return yield* new SummaryFailedError({ message: last.error.message })
    state.tokensAtLastExtraction = tokens
    if (!lastHasTools) state.lastSummarizedMessageID = current.messages.at(-1)?.id
    state.extractionStartedAt = undefined
  })

  const drain = (sessionID: SessionSchema.ID): Effect.Effect<void> =>
    Effect.suspend(() => {
      const state = get(sessionID)
      const current = state.queue.shift()
      if (!current) {
        state.running = false
        state.extractionStartedAt = undefined
        return state.settled ? Deferred.succeed(state.settled, undefined).pipe(Effect.asVoid) : Effect.void
      }
      return process(current).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            state.extractionStartedAt = undefined
          }).pipe(Effect.andThen(Effect.logWarning("session memory extraction failed", { sessionID, cause }))),
        ),
        Effect.andThen(drain(sessionID)),
      )
    })

  return {
    summarize: (current: Input) => Effect.gen(function* () {
      const state = get(current.parent.id)
      if (state.running && state.settled) yield* Deferred.await(state.settled)
      yield* process({ ...current, force: true }).pipe(Effect.ensuring(Effect.sync(() => { state.extractionStartedAt = undefined })))
    }),
    extract: (current: Input) =>
      Effect.suspend(() => {
        const state = get(current.parent.id)
        state.queue.push(current)
        if (state.running) return Effect.void
        state.running = true
        state.settled = Deferred.makeUnsafe<void>()
        return drain(current.parent.id)
      }),
    waitForExtraction: (sessionID: SessionSchema.ID) =>
      Effect.suspend(() => {
        const state = get(sessionID)
        if (
          state.extractionStartedAt === undefined ||
          Date.now() - state.extractionStartedAt > 60_000 ||
          state.settled === undefined
        )
          return Effect.void
        return Deferred.await(state.settled).pipe(Effect.timeoutOption(15_000), Effect.asVoid)
      }),
    memory: (sessionID: SessionSchema.ID) => input.fs.readFileStringSafe(memoryPath(sessionID)).pipe(Effect.orDie),
    empty: (content: string) => Effect.promise(() => SessionMemoryPrompt.empty(content, input.global.config)),
    memoryPath,
    lastSummarizedMessageID: (sessionID: SessionSchema.ID) => get(sessionID).lastSummarizedMessageID,
    resetLastSummarizedMessageID: (sessionID: SessionSchema.ID) =>
      Effect.sync(() => {
        get(sessionID).lastSummarizedMessageID = undefined
      }),
  }
}

function toolPath(input: unknown) {
  if (typeof input !== "object" || input === null) return
  if ("path" in input && typeof input.path === "string") return input.path
  if ("file_path" in input && typeof input.file_path === "string") return input.file_path
}

function tokenCount(messages: ReadonlyArray<SessionMessage.Message>) {
  const index = messages.findLastIndex((message) => message.type === "assistant" && message.tokens !== undefined)
  if (index < 0) return Token.estimate(JSON.stringify(messages))
  const assistant = messages[index]
  if (assistant?.type !== "assistant" || assistant.tokens === undefined) return Token.estimate(JSON.stringify(messages))
  return (
    assistant.tokens.input +
    assistant.tokens.output +
    assistant.tokens.reasoning +
    assistant.tokens.cache.read +
    assistant.tokens.cache.write +
    Token.estimate(JSON.stringify(messages.slice(index + 1)))
  )
}
