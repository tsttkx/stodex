export * as AutoDreamMaintenance from "./auto-dream-maintenance"

import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { and, eq, gt, isNull, ne } from "drizzle-orm"
import { Cause, DateTime, Effect, Option, Ref } from "effect"
import { AgentV2 } from "../../agent"
import { BackgroundJob } from "../../background-job"
import { Config } from "../../config"
import { Database } from "../../database/database"
import { EventV2 } from "../../event"
import type { FSUtil } from "../../fs-util"
import type { Global } from "../../global"
import { Hook } from "../../hook"
import { InstructionContext } from "../../instruction-context"
import { Location } from "../../location"
import { isReadOnlyBashCommand } from "../../tool/bash-read-only"
import { SessionEvent } from "../event"
import { SessionFork } from "../fork"
import { SessionMessage } from "../message"
import { Prompt } from "../prompt"
import { SessionSchema } from "../schema"
import { SessionTable } from "../sql"
import { SessionStore } from "../store"
import type { SessionTranscript } from "../transcript"
import { SessionV1 } from "../../v1/session"
import type { CacheSafeParams, QueryParams, RunError } from "./index"
import { AutoDreamPrompt } from "./auto-dream-prompt"

const SESSION_SCAN_INTERVAL_MS = 10 * 60 * 1_000
const HOLDER_STALE_MS = 60 * 60 * 1_000
const MIN_HOURS = 24
const MIN_SESSIONS = 5

type Runner = {
  readonly query: (input: QueryParams) => Effect.Effect<void, RunError>
  readonly releaseCacheSafeParams: (sessionID: SessionSchema.ID) => Effect.Effect<void>
}

type Input = {
  readonly parent: SessionSchema.Info
  readonly cacheSafeParams: CacheSafeParams
  readonly runner: Runner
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
  readonly store: SessionStore.Interface
  readonly transcripts: SessionTranscript.Interface
  readonly backgroundJobs: BackgroundJob.Interface
}) {
  const scans = new Map<string, number>()

  const run = Effect.fn("AutoDreamMaintenance.run")(function* (current: Input) {
    const entries = yield* input.config.entries()
    if (Config.latest(entries, "autoDreamEnabled") === false) return
    const resolved = yield* InstructionContext.resolvePaths({
      fs: input.fs,
      config: input.config,
      global: input.global,
      location: input.location,
    })
    if (!resolved.resolvedAutoMemoryPath) return
    const memoryRoot = dirname(resolved.resolvedAutoMemoryPath)
    const lockPath = join(memoryRoot, ".consolidate-lock")
    const lockInfo = yield* input.fs.stat(lockPath).pipe(Effect.catch(() => Effect.succeed(undefined)))
    const lastAt = lockInfo ? Option.getOrElse(lockInfo.mtime, () => new Date(0)).getTime() : 0
    if ((Date.now() - lastAt) / 3_600_000 < MIN_HOURS) return
    if (Date.now() - (scans.get(memoryRoot) ?? 0) < SESSION_SCAN_INTERVAL_MS) return
    scans.set(memoryRoot, Date.now())

    const rows = yield* input.database.db
      .select({ id: SessionTable.id })
      .from(SessionTable)
      .where(
        and(
          eq(SessionTable.project_id, current.parent.projectID),
          eq(SessionTable.directory, current.parent.location.directory),
          isNull(SessionTable.parent_id),
          ne(SessionTable.id, current.parent.id),
          gt(SessionTable.time_updated, lastAt),
        ),
      )
      .all()
      .pipe(Effect.orDie)
    if (rows.length < MIN_SESSIONS) return

    const rawHolder = yield* input.fs.readFileStringSafe(lockPath).pipe(Effect.orDie)
    const holder = rawHolder === undefined ? undefined : Number.parseInt(rawHolder.trim(), 10)
    if (
      lockInfo &&
      Date.now() - lastAt < HOLDER_STALE_MS &&
      holder !== undefined &&
      Number.isFinite(holder) &&
      processRunning(holder)
    )
      return
    yield* input.fs.ensureDir(memoryRoot).pipe(Effect.orDie)
    yield* input.fs.writeWithDirs(lockPath, String(process.pid)).pipe(Effect.orDie)
    if (Number.parseInt((yield* input.fs.readFileString(lockPath)).trim(), 10) !== process.pid) return

    const rollback = lastAt === 0
      ? input.fs.remove(lockPath, { force: true }).pipe(Effect.ignore)
      : input.fs
          .writeFileString(lockPath, "")
          .pipe(
            Effect.andThen(input.fs.utimes(lockPath, new Date(lastAt), new Date(lastAt))),
            Effect.ignore,
          )
    const childID = SessionSchema.ID.create()
    const startedAt = Date.now()
    const legacySession = yield* Ref.make<SessionV1.SessionInfo | undefined>(undefined)
    const state = (status: "running" | "completed" | "failed" | "killed", error?: string) => ({
      memoryInternal: "dream",
      memoryDream: {
        status,
        sessionsReviewing: rows.length,
        priorMtime: lastAt,
        startTime: startedAt,
        ...(status === "running" ? {} : { endTime: Date.now() }),
        ...(error === undefined ? {} : { error }),
      },
    })
    const publishState = Effect.fn("AutoDreamMaintenance.publishState")(function* (
      status: "completed" | "failed" | "killed",
      error?: string,
    ) {
      const session = yield* Ref.get(legacySession)
      if (!session) return
      const info = SessionV1.SessionInfo.make({
        ...session,
        metadata: { ...session.metadata, ...state(status, error) },
        time: { ...session.time, updated: Date.now() },
      })
      yield* input.events.publish(SessionV1.Event.Updated, { sessionID: childID, info }, { location: current.parent.location })
    })
    const transcriptDirectory = dirname(yield* input.transcripts.path(current.parent.id))
    const execute = SessionFork.run(
      {
        id: childID,
        parent: current.parent,
        prompt: Prompt.make({
          text: AutoDreamPrompt.build(
            memoryRoot,
            transcriptDirectory,
            rows.map((row) => row.id),
          ),
        }),
        cacheSafeParams: current.cacheSafeParams,
        canUseTool: (tool, value) =>
          Effect.succeed(
            canUseTool(tool.name, value, memoryRoot, input.location.directory)
              ? { behavior: "allow" as const, updatedInput: value }
              : {
                  behavior: "deny" as const,
                  message: `only read, grep, glob, read-only bash, and edit/write within ${memoryRoot} are allowed`,
                },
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
        querySource: "auto_dream",
        forkLabel: "auto_dream",
        skipTranscript: true,
        runStopHooks: false,
        metadata: state("running"),
        prepareChild: ({ legacySession: session }) => Ref.set(legacySession, session),
      },
      current.runner,
    ).pipe(
      Effect.provideService(AgentV2.Service, input.agents),
      Effect.provideService(Database.Service, input.database),
      Effect.provideService(EventV2.Service, input.events),
      Effect.provideService(Hook.Service, input.hooks),
      Effect.provideService(Location.Service, input.location),
      Effect.provideService(SessionStore.Service, input.store),
      Effect.tap((result) =>
        Effect.gen(function* () {
          yield* publishState("completed")
          const paths = writtenPaths(result.messages).filter((file) => basename(file) !== "MEMORY.md")
          if (paths.length === 0) return
          yield* input.events.publish(SessionEvent.Synthetic, {
            sessionID: current.parent.id,
            messageID: SessionMessage.ID.create(),
            timestamp: yield* DateTime.now,
            text: `Improved ${paths.length} ${paths.length === 1 ? "memory" : "memories"}`,
            metadata: { modelVisible: false, memorySavedPaths: paths, memorySavedVerb: "Improved" },
          })
        }),
      ),
      Effect.as("Memory consolidation completed"),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) =>
          publishState("failed", String(Cause.squash(cause))).pipe(
            Effect.andThen(rollback),
            Effect.andThen(Effect.logWarning("auto-dream fork failed", { sessionID: current.parent.id, cause })),
            Effect.as("Memory consolidation failed"),
          ),
      ),
    )
    yield* input.backgroundJobs
      .start({
        id: childID,
        type: "dream",
        title: "dreaming",
        metadata: { parentSessionId: current.parent.id, sessionId: childID, background: true },
        onCancel: Effect.uninterruptible(publishState("killed").pipe(Effect.andThen(rollback))),
        run: execute,
      })
      .pipe(Effect.catchCause((cause) => rollback.pipe(Effect.andThen(Effect.failCause(cause)))))
  })

  return {
    run: (current: Input) =>
      run(current).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("auto-dream failed", { sessionID: current.parent.id, cause }),
        ),
      ),
  }
}

function canUseTool(name: string, input: unknown, memoryRoot: string, cwd: string) {
  if (name === "read" || name === "grep" || name === "glob") return true
  if (name === "bash") return isReadOnlyBashCommand(command(input) ?? "", cwd)
  if (name !== "edit" && name !== "write") return false
  const file = toolPath(input)
  if (!file) return false
  const value = relative(memoryRoot, resolve(cwd, file))
  return value === "" || (!value.startsWith("..") && !isAbsolute(value))
}

function command(input: unknown) {
  if (typeof input !== "object" || input === null) return
  if ("command" in input && typeof input.command === "string") return input.command
}

function toolPath(input: unknown) {
  if (typeof input !== "object" || input === null) return
  if ("path" in input && typeof input.path === "string") return input.path
  if ("file_path" in input && typeof input.file_path === "string") return input.file_path
}

function writtenPaths(messages: ReadonlyArray<SessionMessage.Message>) {
  return Array.from(
    new Set(
      messages.flatMap((message) =>
        message.type === "assistant"
          ? message.content.flatMap((part) => {
              if (part.type !== "tool" || (part.name !== "write" && part.name !== "edit")) return []
              const file = toolPath(part.state.input)
              return file ? [file] : []
            })
          : [],
      ),
    ),
  )
}

function processRunning(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
