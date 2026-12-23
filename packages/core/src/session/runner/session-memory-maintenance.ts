export * as SessionMemoryMaintenance from "./session-memory-maintenance"

import { dirname, join } from "node:path"
import { Deferred, Effect, Option, Schedule, Semaphore } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { RequestAdmission } from "@stodex-ai/llm/route"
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
  readonly extraction: Semaphore.Semaphore
  readonly publication: Semaphore.Semaphore
  pending?: Input
  generation: number
  memory?: string
  running?: symbol
  initialized: boolean
  tokensAtLastExtraction: number
  lastMemoryMessageID?: SessionMessage.ID
  lastSummarizedMessageID?: SessionMessage.ID
  extractionStartedAt?: number
  extractionGeneration?: number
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
      extraction: Semaphore.makeUnsafe(1),
      publication: Semaphore.makeUnsafe(1),
      generation: 0,
      initialized: false,
      tokensAtLastExtraction: 0,
    }
    states.set(sessionID, created)
    return created
  }

  const process = Effect.fn("SessionMemoryMaintenance.process")(function* (current: Input, generation: number) {
    const state = get(current.parent.id)
    if (generation !== state.generation) return
    const destination = yield* InstructionContext.resolveMemoryPath({
      fs: input.fs,
      config: input.config,
      global: input.global,
      location: input.location,
    })
    if (!current.force && !destination) return
    const entries = yield* input.config.entries()
    if (!current.force && Config.latest(entries, "compaction")?.auto === false) return
    if (generation !== state.generation) return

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
    const lastHasTools =
      lastAssistant?.type === "assistant" && lastAssistant.content.some((part) => part.type === "tool")
    if (!current.force && toolCalls < DEFAULT_CONFIG.toolCallsBetweenUpdates && lastHasTools) return
    const settled = Deferred.makeUnsafe<void>()
    state.settled = settled
    state.extractionStartedAt = Date.now()
    state.extractionGeneration = generation

    return yield* Effect.gen(function* () {
      const destination = memoryPath(current.parent.id)
      const path = join(dirname(destination), `summary-${SessionMessage.ID.create()}.md`)
      yield* input.fs.ensureDir(dirname(destination)).pipe(Effect.orDie)
      yield* input.fs.chmod(dirname(destination), 0o700).pipe(Effect.ignore)
      // A file on disk has no verified coverage cursor. Reuse only this generation's
      // published notes while their covered message still belongs to the current view.
      const currentMemory =
        state.memory &&
        state.lastMemoryMessageID &&
        current.messages.some((message) => message.id === state.lastMemoryMessageID)
          ? state.memory
          : yield* Effect.promise(() => SessionMemoryPrompt.template(input.global.config))
      // Tools edit a private draft. Compaction never reads a partially updated file.
      return yield* Effect.acquireUseRelease(
        input.fs.writeWithDirs(path, currentMemory, 0o600).pipe(Effect.orDie, Effect.as(path)),
        () =>
          Effect.gen(function* () {
            const prompt = yield* Effect.promise(() =>
              SessionMemoryPrompt.build({
                currentNotes: currentMemory,
                notesPath: path,
                configDirectory: input.global.config,
              }),
            )
            if (generation !== state.generation) return
            const draftEdits = SessionMemoryPrompt.draftEdits(currentMemory)
            let invalid = false
            const result = yield* SessionFork.run(
              {
                parent: current.parent,
                prompt: Prompt.make({ text: prompt }),
                cacheSafeParams: current.cacheSafeParams,
                canUseTool: (tool, value) =>
                  Effect.succeed(
                    tool.name === "edit" && toolPath(value) === path
                      ? { behavior: "allow" as const, updatedInput: draftEdits.prepare(value) }
                      : { behavior: "deny" as const, message: `only edit on ${path} is allowed` },
                  ),
                permissions: [
                  { action: "edit", resource: "*", effect: "allow" },
                  { action: "external_directory", resource: "*", effect: "allow" },
                ],
                querySource: "session_memory",
                forkLabel: "session_memory",
                runStopHooks: false,
                onMessage: (message) =>
                  Effect.sync(() => {
                    if (message.type !== "assistant") return
                    invalid ||=
                      Boolean(message.error) ||
                      message.content.some(
                        (part) => part.type === "tool" && (part.name !== "edit" || part.state.status !== "completed"),
                      )
                  }),
                // Let the current tool batch settle, even if its draft was superseded.
                shouldStop: () => invalid || generation !== state.generation,
                prepareChild: ({ session, agent }) =>
                  input.fs.stat(path).pipe(
                    Effect.orDie,
                    Effect.flatMap((info) =>
                      input.readState.set({
                        sessionID: session.id,
                        agent,
                        path,
                        content: currentMemory,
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
            if (generation !== state.generation) return
            const assistants = result.messages.filter((message) => message.type === "assistant")
            const edits = assistants.flatMap((message) => message.content.filter((part) => part.type === "tool"))
            const failure = assistants.find((message) => message.error)?.error
            if (failure) return yield* new SummaryFailedError({ message: failure.message })
            if (
              assistants.at(-1)?.finish !== "stop" ||
              edits.length === 0 ||
              edits.some((edit) => edit.name !== "edit" || edit.state.status !== "completed")
            )
              return yield* new SummaryFailedError({
                message: "Session memory update did not complete all edits; preserving conversation history",
              })
            const draft = yield* input.fs.readFileString(path).pipe(Effect.orDie)
            const memory = draftEdits.finish(draft)
            if (memory === undefined)
              return yield* new SummaryFailedError({ message: "Session memory template edit is ambiguous" })
            if (!memory.trim() || (yield* Effect.promise(() => SessionMemoryPrompt.empty(memory, input.global.config))))
              return yield* new SummaryFailedError({ message: "Session memory update produced no summary" })
            if (memory !== draft) yield* input.fs.writeFileString(path, memory).pipe(Effect.orDie)
            yield* state.publication
              .withPermit(
                Effect.gen(function* () {
                  if (generation !== state.generation) return
                  yield* input.fs.rename(path, destination)
                  state.memory = memory
                  state.tokensAtLastExtraction = tokens
                  state.lastMemoryMessageID = current.messages.at(-1)?.id
                  state.lastSummarizedMessageID = current.messages.at(-1)?.id
                }).pipe(Effect.uninterruptible),
              )
              .pipe(
                // Windows readers can block replacement briefly. Release the permit while
                // waiting so a reset can invalidate this draft before the next attempt.
                Effect.retry({ times: 5, schedule: Schedule.exponential("20 millis"), while: lockedSummary }),
                Effect.orDie,
              )
          }),
        () => input.fs.remove(path, { force: true }).pipe(Effect.ignore),
      )
    }).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          if (generation === state.generation) state.memory = undefined
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          state.extractionStartedAt = undefined
        }).pipe(Effect.andThen(Deferred.succeed(settled, undefined))),
      ),
    )
  })

  const drain = (sessionID: SessionSchema.ID): Effect.Effect<void> =>
    Effect.suspend(() => {
      const state = get(sessionID)
      if (!state.pending) {
        state.running = undefined
        return Effect.void
      }
      return state.extraction
        .withPermit(
          Effect.suspend(() => {
            const current = state.pending
            state.pending = undefined
            return current ? process(current, state.generation) : Effect.void
          }),
        )
        .pipe(
          Effect.catchCause((cause) => Effect.logWarning("session memory extraction failed", { sessionID, cause })),
          // Let a forced summary already waiting on the permit run before
          // reacquiring it for the trailing automatic snapshot.
          Effect.andThen(Effect.yieldNow),
          Effect.andThen(drain(sessionID)),
        )
    })

  return {
    summarize: (current: Input) => {
      const state = get(current.parent.id)
      const generation = state.generation
      return Effect.gen(function* () {
        if (generation !== state.generation) return
        const pending = state.pending
        yield* state.extraction.withPermit(
          Effect.gen(function* () {
            yield* process({ ...current, force: true }, generation).pipe(
              Effect.provideService(RequestAdmission.Priority, "foreground"),
            )
            // Only a completed forced update supersedes earlier pending work.
            // Cancellation while waiting for the permit must leave it runnable.
            if (generation === state.generation && state.pending === pending) state.pending = undefined
          }),
        )
      })
    },
    extract: (current: Input) => {
      const state = get(current.parent.id)
      const generation = state.generation
      return Effect.suspend(() => {
        if (generation !== state.generation) return Effect.void
        state.pending = current
        if (state.running) return Effect.void
        const running = Symbol()
        state.running = running
        return drain(current.parent.id).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (state.running === running) state.running = undefined
            }),
          ),
        )
      })
    },
    waitForExtraction: (sessionID: SessionSchema.ID) =>
      Effect.suspend(() => {
        const state = get(sessionID)
        if (
          state.extractionStartedAt === undefined ||
          state.extractionGeneration !== state.generation ||
          Date.now() - state.extractionStartedAt > 60_000 ||
          state.settled === undefined
        )
          return Effect.void
        return Deferred.await(state.settled).pipe(Effect.timeoutOption(15_000), Effect.asVoid)
      }),
    // A disk file alone carries no verified coverage cursor, including after resume.
    memory: (sessionID: SessionSchema.ID) => Effect.sync(() => get(sessionID).memory),
    empty: (content: string) => Effect.promise(() => SessionMemoryPrompt.empty(content, input.global.config)),
    memoryPath,
    lastSummarizedMessageID: (sessionID: SessionSchema.ID) => get(sessionID).lastSummarizedMessageID,
    resetLastSummarizedMessageID: (sessionID: SessionSchema.ID) =>
      Effect.suspend(() => {
        const state = states.get(sessionID)
        if (!state) return Effect.void
        return state.publication.withPermit(
          Effect.sync(() => {
            state.generation++
            state.pending = undefined
            state.memory = undefined
            state.initialized = false
            state.tokensAtLastExtraction = 0
            state.lastMemoryMessageID = undefined
            state.lastSummarizedMessageID = undefined
          }),
        )
      }),
  }
}

function lockedSummary(error: PlatformError) {
  const cause = error.reason.cause
  return (
    process.platform === "win32" &&
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    ["EPERM", "EACCES", "EBUSY"].includes(String(cause.code))
  )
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
