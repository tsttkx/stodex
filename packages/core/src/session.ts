import { liveCompactions } from "./session/compaction-status"
import { SessionGoal } from "./session/goal"
export * as SessionV2 from "./session"
export * from "./session/schema"

import { DateTime, Effect, Layer, Schema, Context, Stream } from "effect"
import { HttpClient } from "effect/unstable/http"
import { ListAnchor } from "@stodex-ai/schema/session"
import { SessionContext } from "@stodex-ai/schema/session-context"
import { Permission } from "@stodex-ai/schema/permission"
import type { QuerySource } from "@stodex-ai/llm"
import { and, asc, desc, eq, getTableColumns, gt, like, lt, or, sql, type SQL } from "drizzle-orm"
import { ProjectV2 } from "./project"
import { WorkspaceV2 } from "./workspace"
import { ModelV2 } from "./model"
import { Location } from "./location"
import { SessionMessage } from "./session/message"
import { TaskStore } from "./task-store"
import { TaskList } from "@stodex-ai/schema/task-list"
import { Prompt } from "./session/prompt"
import { PromptInput } from "@stodex-ai/schema/prompt-input"
import { EventV2 } from "./event"
import { Database } from "./database/database"
import { SessionProjector } from "./session/projector"
import { SessionMessageTable, SessionTable } from "./session/sql"
import { SessionSchema } from "./session/schema"
import { AbsolutePath, type DeepMutable, PositiveInt, RelativePath } from "./schema"
import { AgentV2 } from "./agent"
import { SessionV1 } from "./v1/session"
import { InstallationVersion } from "./installation/version"
import { Slug } from "./util/slug"
import { ProjectTable } from "./project/sql"
import path from "path"
import { fromRow, updateMetadata } from "./session/info"
import { WebSessionHost } from "./session/web-host"
import type { WebHostPlacementError } from "./session/web-host-placement"
import { SessionFork } from "./session/fork"
import { SessionRunner } from "./session/runner/index"
import { SessionStore } from "./session/store"
import { SessionLiveMessage } from "./session/live-message"
import { SessionExecution } from "./session/execution"
import { makeGlobalNode } from "./effect/app-node"
import { LayerNodePlatform } from "./effect/app-node-platform"
import { LocationServiceMap } from "./location-service-map"
import { MessageDecodeError } from "./session/error"
import { SessionEvent } from "./session/event"
import { SessionInput } from "./session/input"
import { Snapshot } from "./snapshot"
import { SessionRevert } from "./session/revert"
import { Revert } from "@stodex-ai/schema/revert"
import { FSUtil } from "./fs-util"
import { SessionDurable } from "@stodex-ai/schema/durable-event-manifest"
import { EventTable } from "./event/sql"
import { KeyedMutex } from "./effect/keyed-mutex"
import { PromptExpansion } from "./session/prompt-expansion"
import { SessionPlugin } from "./plugin/session"
import { BackgroundJob } from "./background-job"
import { TeamStore } from "./team-store"
import { SubagentPolicy } from "./session/subagent-policy"
import { CrossSession } from "./session/cross-session"
import { SessionWorktree } from "./session/worktree"
import { SessionCwd } from "./session/cwd"
import { Git } from "./git"
import { AppProcess } from "./process"
import { Global } from "./global"
import { ProjectDirectories } from "./project/directories"

export const RevertState = Revert.State
export type RevertState = Revert.State

// get project -> project.locations
//
// get all sessions
//

// - by project
//   - by subpath
// - by workspace (home is special)

export { ListAnchor }

const ListInputBase = {
  workspaceID: WorkspaceV2.ID.pipe(Schema.optional),
  search: Schema.String.pipe(Schema.optional),
  limit: PositiveInt.pipe(Schema.optional),
  order: Schema.Literals(["asc", "desc"]).pipe(Schema.optional),
  anchor: ListAnchor.pipe(Schema.optional),
}

const ListDirectoryInput = Schema.Struct({
  ...ListInputBase,
  directory: AbsolutePath,
})

const ListProjectInput = Schema.Struct({
  ...ListInputBase,
  project: ProjectV2.ID,
  subpath: RelativePath.pipe(Schema.optional),
})

const ListAllInput = Schema.Struct(ListInputBase)

export const ListInput = Schema.Union([ListDirectoryInput, ListProjectInput, ListAllInput])
export type ListInput = typeof ListInput.Type

type CreateInput = {
  id?: SessionSchema.ID
  parentID?: SessionSchema.ID
  title?: string
  agent?: AgentV2.ID
  model?: ModelV2.Ref
  permissions?: Permission.Ruleset
  metadata?: Readonly<Record<string, unknown>>
  location: Location.Ref
}

type ForkInput = {
  parentSessionID: SessionSchema.ID
  prompt: PromptInput.Prompt
  cacheSafeParams: SessionRunner.CacheSafeParams
  querySource: QuerySource
  forkLabel: string
  agent?: AgentV2.ID
  maxOutputTokensOverride?: number
  maxTurns?: number
  fallbackModel?: ModelV2.Ref
  skipCacheWrite?: boolean
  skipTranscript?: boolean
  canUseTool?: SessionRunner.CanUseTool
  onMessage?: SessionRunner.OnMessage
  useExactTools?: boolean
}

type ForkResult = {
  session: SessionSchema.Info
  messages: ReadonlyArray<SessionMessage.Message>
  totalUsage: Pick<SessionSchema.Info, "cost" | "tokens">
}

type CompactInput = {
  sessionID: SessionSchema.ID
  requestID?: string
  prompt?: Prompt
  model?: ModelV2.Ref
  reason?: "auto" | "manual"
}

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("Session.NotFoundError", {
  sessionID: SessionSchema.ID,
}) {}

export class OperationUnavailableError extends Schema.TaggedErrorClass<OperationUnavailableError>()(
  "Session.OperationUnavailableError",
  {
    operation: Schema.Literals([
      "move",
      "shell",
      "skill",
      "switchAgent",
      "compact",
      "wait",
      "closeRuntime",
      "openRuntime",
    ]),
  },
) {}

export { ContextSnapshotDecodeError, MessageDecodeError } from "./session/error"

export class PromptConflictError extends Schema.TaggedErrorClass<PromptConflictError>()("Session.PromptConflictError", {
  sessionID: SessionSchema.ID,
  messageID: SessionMessage.ID,
}) {}
export class ShellConflictError extends Schema.TaggedErrorClass<ShellConflictError>()("Session.ShellConflictError", {
  sessionID: SessionSchema.ID,
  eventID: EventV2.ID,
}) {}
export const MessageNotFoundError = SessionRevert.MessageNotFoundError
export type MessageNotFoundError = SessionRevert.MessageNotFoundError

export type Error =
  | NotFoundError
  | MessageDecodeError
  | OperationUnavailableError
  | PromptConflictError
  | ShellConflictError

export interface Interface {
  readonly list: (input?: ListInput) => Effect.Effect<SessionSchema.Info[]>
  readonly create: (input: CreateInput) => Effect.Effect<SessionSchema.Info>
  readonly fork: (
    input: ForkInput,
  ) => Effect.Effect<ForkResult, NotFoundError | PromptConflictError | SessionRunner.RunError>
  readonly sideQuestion: (input: {
    sessionID: SessionSchema.ID
    question: string
    maxOutputTokens?: number
  }) => Effect.Effect<string | null, NotFoundError | SessionRunner.RunError>
  readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<SessionSchema.Info, NotFoundError>
  readonly webHostPlacement: (sessionID: SessionSchema.ID) => Effect.Effect<SessionSchema.Info, NotFoundError | WebHostPlacementError>
  readonly messages: (input: {
    sessionID: SessionSchema.ID
    limit?: number
    order?: "asc" | "desc"
    assistantContent?: "text"
    boundary?: "prompt" | "previous-prompt"
    cursor?: {
      id: SessionMessage.ID
      direction: "previous" | "next"
    }
  }) => Effect.Effect<SessionMessage.Message[], NotFoundError | MessageDecodeError>
  readonly message: (input: {
    sessionID: SessionSchema.ID
    messageID: SessionMessage.ID
  }) => Effect.Effect<SessionMessage.Message | undefined>
  readonly context: (
    sessionID: SessionSchema.ID,
  ) => Effect.Effect<SessionMessage.Message[], NotFoundError | MessageDecodeError>
  readonly contextRequest: (
    sessionID: SessionSchema.ID,
  ) => Effect.Effect<SessionContext.Request | undefined, NotFoundError>
  readonly events: (input: {
    sessionID: SessionSchema.ID
    after?: number
  }) => Stream.Stream<SessionEvent.DurableEvent, NotFoundError>
  readonly history: (input: {
    sessionID: SessionSchema.ID
    after?: number
    inputIDs?: readonly SessionMessage.ID[]
    limit: number
  }) => Effect.Effect<{ events: ReadonlyArray<SessionEvent.DurableEvent>; hasMore: boolean }, NotFoundError>
  readonly switchAgent: (input: { sessionID: SessionSchema.ID; agent: string }) => Effect.Effect<void, NotFoundError>
  readonly switchModel: (input: {
    sessionID: SessionSchema.ID
    model: ModelV2.Ref
  }) => Effect.Effect<void, NotFoundError>
  readonly prompt: (input: {
    id?: SessionMessage.ID
    sessionID: SessionSchema.ID
    prompt: PromptInput.Prompt
    delivery?: SessionInput.Delivery
    resume?: boolean
  }) => Effect.Effect<SessionInput.Admitted, NotFoundError | PromptConflictError>
  /** Wake only an unpromoted, uncancelled durable input; never resume provider history. */
  readonly activateInput: (input: {
    sessionID: SessionSchema.ID
    id: SessionMessage.ID
  }) => Effect.Effect<void, NotFoundError | PromptConflictError | OperationUnavailableError>
  readonly shell: (input: {
    id?: EventV2.ID
    sessionID: SessionSchema.ID
    command: string
    resume?: boolean
  }) => Effect.Effect<void, NotFoundError | ShellConflictError | SessionRunner.RunError>
  readonly skill: (input: {
    id?: EventV2.ID
    sessionID: SessionSchema.ID
    skill: string
    resume?: boolean
  }) => Effect.Effect<void, OperationUnavailableError>
  readonly compact: (input: CompactInput) => Effect.Effect<void, NotFoundError | SessionRunner.RunError>
  readonly summarize: (sessionID: SessionSchema.ID) => Effect.Effect<void, NotFoundError | SessionRunner.RunError>
  readonly wait: (id: SessionSchema.ID) => Effect.Effect<void, NotFoundError>
  readonly tasks: (sessionID: SessionSchema.ID) => Effect.Effect<TaskList.Snapshot, NotFoundError>
  readonly clearCompletedTasks: (sessionID: SessionSchema.ID, listID: string) => Effect.Effect<boolean, NotFoundError>
  readonly active: Effect.Effect<ReadonlySet<SessionSchema.ID>>
  readonly resume: (sessionID: SessionSchema.ID) => Effect.Effect<void, NotFoundError | SessionRunner.RunError>
  readonly interrupt: (
    sessionID: SessionSchema.ID,
    inputIDs?: ReadonlyArray<SessionMessage.ID>,
  ) => Effect.Effect<ReadonlyArray<SessionMessage.ID>>
  /** Explicit interactive attachment; never executes saved input. */
  readonly openRuntime: (
    sessionID: SessionSchema.ID,
  ) => Effect.Effect<boolean, NotFoundError | OperationUnavailableError>
  readonly enterWorktree: (
    sessionID: SessionSchema.ID,
    input: SessionWorktree.Enter,
  ) => Effect.Effect<SessionWorktree.Result, NotFoundError | SessionRunner.TaskExecutionError>
  readonly exitWorktree: (
    sessionID: SessionSchema.ID,
    input: SessionWorktree.Exit,
  ) => Effect.Effect<SessionWorktree.Result, NotFoundError | SessionRunner.TaskExecutionError>
  /** Explicit interactive departure; preserves the Session and its tasks. */
  readonly closeRuntime: (
    sessionID: SessionSchema.ID,
    options?: { force?: boolean; ifIdle?: boolean },
  ) => Effect.Effect<boolean, NotFoundError | OperationUnavailableError>
  readonly revert: {
    readonly stage: (input: {
      sessionID: SessionSchema.ID
      messageID: SessionMessage.ID
      boundary?: "before" | "after"
      partID?: string
      files?: boolean
    }) => Effect.Effect<Revert.State, NotFoundError | MessageNotFoundError | Snapshot.Error>
    readonly clear: (sessionID: SessionSchema.ID) => Effect.Effect<void, NotFoundError | Snapshot.Error>
    readonly commit: (sessionID: SessionSchema.ID) => Effect.Effect<void, NotFoundError>
  }
}

export class Service extends Context.Service<Service, Interface>()("@stodex/v2/Session") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const db = database.db
    const events = yield* EventV2.Service
    const projects = yield* ProjectV2.Service
    const goals = yield* SessionGoal.Service
    const execution = yield* SessionExecution.Service
    const background = yield* BackgroundJob.Service
    const teams = yield* TeamStore.Service
    const crossSession = yield* CrossSession.Service
    const tasks = yield* TaskStore.Service
    const store = yield* SessionStore.Service
    const locations = yield* LocationServiceMap.Service
    const sessionPlugin = yield* SessionPlugin.Service
    const fs = yield* FSUtil.Service
    const worktreeGlobals = Context.make(Database.Service, database).pipe(
      Context.add(EventV2.Service, events),
      Context.add(SessionStore.Service, store),
      Context.add(BackgroundJob.Service, background),
      Context.add(FSUtil.Service, fs),
      Context.add(SessionExecution.Service, execution),
      Context.add(SessionCwd.Service, yield* SessionCwd.Service),
      Context.add(Git.Service, yield* Git.Service),
      Context.add(AppProcess.Service, yield* AppProcess.Service),
      Context.add(Global.Service, yield* Global.Service),
      Context.add(ProjectDirectories.Service, yield* ProjectDirectories.Service),
    )
    const http = yield* HttpClient.HttpClient
    const decodeMessage = Schema.decodeUnknownEffect(SessionMessage.Message)
    const isDurableSessionEvent = Schema.is(SessionEvent.Durable)
    const shellMutex = KeyedMutex.makeUnsafe<EventV2.ID>()
    const runtimeMutex = KeyedMutex.makeUnsafe<SessionSchema.ID>()
    const cancelBackgroundJobs = Effect.fn("V2Session.cancelBackgroundJobs")(function* (sessionID: SessionSchema.ID) {
      const jobs = yield* background.list()
      const descendants = new Set<string>([sessionID])
      const selected = new Set<string>()
      const collect = (): BackgroundJob.Info[] => {
        const batch = jobs.filter((job) => {
          if (job.status !== "running" || selected.has(job.id)) return false
          if (descendants.has(job.id)) return true
          if (typeof job.metadata?.sessionId === "string" && descendants.has(job.metadata.sessionId)) return true
          return typeof job.metadata?.parentSessionId === "string" && descendants.has(job.metadata.parentSessionId)
        })
        batch.forEach((job) => {
          selected.add(job.id)
          descendants.add(job.id)
          if (typeof job.metadata?.sessionId === "string") descendants.add(job.metadata.sessionId)
        })
        return batch.length === 0 ? [] : [...batch, ...collect()]
      }
      yield* Effect.forEach(collect(), (job) => background.cancel(job.id), {
        concurrency: "unbounded",
        discard: true,
      })
    })
    const decode = (row: typeof SessionMessageTable.$inferSelect) =>
      decodeMessage({ ...row.data, id: row.id, type: row.type }).pipe(
        Effect.mapError(
          () =>
            new MessageDecodeError({
              sessionID: SessionSchema.ID.make(row.session_id),
              messageID: SessionMessage.ID.make(row.id),
            }),
        ),
      )

    const liveMessage = Effect.fn("V2Session.liveMessage")(function* (
      sessionID: SessionSchema.ID,
      message: SessionMessage.Message,
    ) {
      if (message.type !== "assistant" || message.time.completed !== undefined) return message
      const live = yield* SessionLiveMessage.read(sessionID, message.id)
      if (live) return live
      // The provider may finish and unregister after the page's durable read.
      // Only refresh this unfinished row; never bootstrap a Location to read it.
      const latest = yield* store.message(message.id)
      return latest?.sessionID === sessionID ? latest.message : message
    })

    const result = Service.of({
      create: Effect.fn("V2Session.create")(function* (input) {
        const sessionID = input.id ?? SessionSchema.ID.create()
        const recorded = yield* store.get(sessionID)
        if (recorded) return recorded
        const project = yield* projects.resolve(input.location.directory)
        yield* db
          .insert(ProjectTable)
          .values({ id: project.id, worktree: project.directory, vcs: project.vcs?.type, sandboxes: [] })
          .onConflictDoNothing()
          .run()
          .pipe(Effect.orDie)
        const now = Date.now()
        const info = SessionV1.SessionInfo.make({
          id: sessionID,
          slug: Slug.create(),
          version: InstallationVersion,
          projectID: project.id,
          directory: input.location.directory,
          path: path.relative(project.directory, input.location.directory).replaceAll("\\", "/"),
          workspaceID: input.location.workspaceID ? WorkspaceV2.ID.make(input.location.workspaceID) : undefined,
          parentID: input.parentID,
          title: input.title ?? `New session - ${new Date(now).toISOString()}`,
          agent: input.agent,
          model: input.model
            ? {
                id: ModelV2.ID.make(input.model.id),
                providerID: input.model.providerID,
                variant: input.model.variant,
              }
            : undefined,
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          permission: input.permissions?.map((rule) => ({
            permission: rule.action,
            pattern: rule.resource,
            action: rule.effect,
            ...(rule.origin ? { origin: rule.origin } : {}),
          })),
          metadata: input.metadata,
          time: { created: now, updated: now },
        })
        const projected = yield* events
          .publish(SessionV1.Event.Created, { sessionID, info }, { location: input.location })
          .pipe(
            Effect.as({ type: "created" } as const),
            Effect.catchDefect((defect) => {
              if (!(defect instanceof SessionProjector.SessionAlreadyProjected)) {
                return Effect.die(defect)
              }
              // Concurrent creation lost the projection race. The existing Session identity wins.
              return store
                .get(sessionID)
                .pipe(
                  Effect.flatMap((session) =>
                    session ? Effect.succeed({ type: "existing", session } as const) : Effect.die(defect),
                  ),
                )
            }),
          )
        if (projected.type === "existing") return projected.session
        // TODO: Restore recorded sessions onto replacement synchronized workspaces in a future API slice.
        return yield* result.get(sessionID).pipe(Effect.orDie)
      }),
      fork: Effect.fn("V2Session.fork")(function* (input) {
        const parent = yield* result.get(input.parentSessionID)
        const permissions = yield* store.permissions(parent.id)
        return yield* Effect.gen(function* () {
          const runner = yield* SessionRunner.Service
          const prompt = yield* PromptExpansion.resolve(input.prompt, {
            permissions,
            filesystem: fs,
            http,
            agent: input.agent,
          }).pipe(Effect.orDie)
          return yield* SessionFork.run(
            {
              parent,
              prompt,
              cacheSafeParams: input.cacheSafeParams,
              querySource: input.querySource,
              forkLabel: input.forkLabel,
              agent: input.agent,
              maxOutputTokensOverride: input.maxOutputTokensOverride,
              maxTurns: input.maxTurns,
              fallbackModel: input.fallbackModel,
              skipCacheWrite: input.skipCacheWrite,
              skipTranscript: input.skipTranscript,
              canUseTool: input.canUseTool,
              onMessage: input.onMessage,
              useExactTools: input.useExactTools,
            },
            runner,
          ).pipe(
            Effect.provideService(Database.Service, database),
            Effect.provideService(EventV2.Service, events),
            Effect.provideService(SessionStore.Service, store),
          )
        }).pipe(Effect.provide(locations.get(parent.location).pipe(Layer.orDie)))
      }),
      sideQuestion: Effect.fn("V2Session.sideQuestion")(function* (input) {
        const parent = yield* result.get(input.sessionID)
        return yield* Effect.gen(function* () {
          const runner = yield* SessionRunner.Service
          const cacheSafeParams = yield* runner.cacheSafeParams(parent.id)
          const forked = yield* SessionFork.run(
            {
              parent,
              prompt: Prompt.make({
                text: `<system-reminder>This is a side question from the user. You must answer this question directly in a single response.

IMPORTANT CONTEXT:
- You are a separate, lightweight agent spawned to answer this one question
- The main agent is NOT interrupted - it continues working independently in the background
- You share the conversation context but are a completely separate instance
- Do NOT reference being interrupted or what you were "previously doing" - that framing is incorrect

CRITICAL CONSTRAINTS:
- You have NO tools available - you cannot read files, run commands, search, or take any actions
- This is a one-off response - there will be no follow-up turns
- You can ONLY provide information based on what you already know from the conversation context
- NEVER say things like "Let me try...", "I'll now...", "Let me check...", or promise to take any action
- If you don't know the answer, say so - do not offer to look it up or investigate

Simply answer the question with the information you have.</system-reminder>

${input.question}`,
              }),
              cacheSafeParams,
              querySource: "side_question",
              forkLabel: "side_question",
              maxOutputTokensOverride: input.maxOutputTokens,
              maxTurns: 1,
              skipCacheWrite: true,
              skipTranscript: true,
              canUseTool: () =>
                Effect.succeed({ behavior: "deny" as const, message: "Side questions cannot use tools" }),
            },
            runner,
          ).pipe(
            Effect.provideService(Database.Service, database),
            Effect.provideService(EventV2.Service, events),
            Effect.provideService(SessionStore.Service, store),
          )
          const content = forked.messages.flatMap((message) => (message.type === "assistant" ? message.content : []))
          const text = content
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("\n\n")
            .trim()
          if (text) return text
          const tool = content.find((part) => part.type === "tool")
          if (tool?.type === "tool") {
            return `(The model tried to call ${tool.name} instead of answering directly. Try rephrasing or ask in the main conversation.)`
          }
          return null
        }).pipe(Effect.provide(locations.get(parent.location).pipe(Layer.orDie)))
      }),
      get: Effect.fn("V2Session.get")(function* (sessionID) {
        const session = yield* store.get(sessionID)
        if (!session) return yield* new NotFoundError({ sessionID })
        return session
      }),
      webHostPlacement: Effect.fn("V2Session.webHostPlacement")(function* (sessionID) {
        const session = yield* result.get(sessionID)
        if (WebSessionHost.owner(session) === session.id) return session
        const { webSessionPlacement } = yield* Effect.promise(() => import("./session/web-host-placement"))
        return yield* webSessionPlacement(session, { store, database, events })
      }),
      list: Effect.fn("V2Session.list")(function* (input = {}) {
        const direction = input.anchor?.direction ?? "next"
        const requestedOrder = input.order ?? "desc"
        const order = direction === "previous" ? (requestedOrder === "asc" ? "desc" : "asc") : requestedOrder
        const sortColumn = SessionTable.time_created
        const conditions: SQL[] = []
        if ("directory" in input) conditions.push(eq(SessionTable.directory, input.directory))
        if (input.workspaceID) conditions.push(eq(SessionTable.workspace_id, input.workspaceID))
        if ("project" in input) conditions.push(eq(SessionTable.project_id, input.project))
        if ("subpath" in input && input.subpath !== undefined) conditions.push(eq(SessionTable.path, input.subpath))
        if (input.search) conditions.push(like(SessionTable.title, `%${input.search}%`))
        if (input.anchor) {
          conditions.push(
            order === "asc"
              ? or(
                  gt(sortColumn, input.anchor.time),
                  and(eq(sortColumn, input.anchor.time), gt(SessionTable.id, input.anchor.id)),
                )!
              : or(
                  lt(sortColumn, input.anchor.time),
                  and(eq(sortColumn, input.anchor.time), lt(SessionTable.id, input.anchor.id)),
                )!,
          )
        }
        const query = db
          .select()
          .from(SessionTable)
          .where(conditions.length > 0 ? and(...conditions) : undefined)
          .orderBy(
            order === "asc" ? asc(sortColumn) : desc(sortColumn),
            order === "asc" ? asc(SessionTable.id) : desc(SessionTable.id),
          )
        const rows = yield* (input.limit === undefined ? query.all() : query.limit(input.limit).all()).pipe(
          Effect.orDie,
        )
        return (direction === "previous" ? rows.toReversed() : rows).map((row) => fromRow(row))
      }),
      tasks: Effect.fn("V2Session.tasks")(function* (sessionID) {
        yield* result.get(sessionID)
        const scope = yield* tasks.forSession(sessionID)
        return { listID: scope.listID, tasks: yield* tasks.list(scope.listID) }
      }),
      clearCompletedTasks: Effect.fn("V2Session.clearCompletedTasks")(function* (sessionID, listID) {
        yield* result.get(sessionID)
        if ((yield* tasks.forSession(sessionID)).listID !== listID) return false
        return yield* tasks.clearCompleted(listID)
      }),
      messages: Effect.fn("V2Session.messages")(function* (input) {
        yield* result.get(input.sessionID)
        const direction = input.cursor?.direction ?? "next"
        const requestedOrder = input.order ?? "desc"
        const order = direction === "previous" ? (requestedOrder === "asc" ? "desc" : "asc") : requestedOrder
        const anchor = input.cursor
          ? yield* db
              .select({ seq: SessionMessageTable.seq })
              .from(SessionMessageTable)
              .where(
                and(eq(SessionMessageTable.session_id, input.sessionID), eq(SessionMessageTable.id, input.cursor.id)),
              )
              .get()
              .pipe(Effect.orDie)
          : undefined
        if (input.cursor && !anchor) return []
        const boundary = anchor
          ? order === "asc"
            ? gt(SessionMessageTable.seq, anchor.seq)
            : lt(SessionMessageTable.seq, anchor.seq)
          : undefined
        const where = boundary
          ? and(eq(SessionMessageTable.session_id, input.sessionID), boundary)
          : eq(SessionMessageTable.session_id, input.sessionID)
        const sort = order === "asc" ? asc(SessionMessageTable.seq) : desc(SessionMessageTable.seq)
        // Locate the prompt by sequence before reading payloads. A single tool
        // result in the preceding turn may hold several megabytes of images.
        const candidates =
          input.boundary === "prompt" ? db
            .select({
              seq: SessionMessageTable.seq,
              prompt: sql<number>`case ${SessionMessageTable.type}
            when 'user' then 1 when 'shell' then 1
            when 'synthetic' then json_extract(${SessionMessageTable.data}, '$.metadata.displayRole') = 'user'
            else 0 end`.as("is_prompt"),
            })
            .from(SessionMessageTable)
            .where(where)
            .orderBy(sort)
            .limit(input.limit ?? 200)
            .as("candidates") : undefined
        const end =
          candidates &&
          db
            .select({
              seq:
                order === "asc"
                  ? sql`coalesce(min(${candidates.seq}) filter (where ${candidates.prompt}), max(${candidates.seq}))`
                  : sql`coalesce(max(${candidates.seq}) filter (where ${candidates.prompt}), min(${candidates.seq}))`,
            })
            .from(candidates)
        const withinPrompt =
          end &&
          (order === "asc" ? sql`${SessionMessageTable.seq} <= (${end})` : sql`${SessionMessageTable.seq} >= (${end})`)
        // Prompt navigation reads text excerpts. Discard tool payloads before they
        // cross the database boundary or enter the schema decoder and HTTP encoder.
        const data = SessionMessageTable.data
        // Find the displayed turn owner by sequence without decoding intervening
        // tool results. A hidden workflow receipt cannot own a displayed turn.
        const previousPrompt = input.boundary === "previous-prompt" ? sql`case ${SessionMessageTable.type}
          when 'shell' then 1
          when 'synthetic' then json_extract(${data}, '$.metadata.displayRole') = 'user'
          when 'user' then not (
            ${SessionMessageTable.id} glob 'msg_workflow_notification_*'
            and coalesce(json_extract(${data}, '$.metadata.workflowInteractionNotification'), 0) = 1
            and coalesce(json_extract(${data}, '$.metadata.workflowNotification'), 0) = 1
            and coalesce(json_extract(${data}, '$.metadata.taskNotification'), 0) = 1
            and coalesce(json_extract(${data}, '$.metadata.origin.kind'), '') = 'task-notification'
          )
          else 0 end` : undefined
        const query = db.select({
          ...getTableColumns(SessionMessageTable),
          data: input.assistantContent === "text"
            ? sql`case when ${SessionMessageTable.type} = 'assistant' and json_type(${data}, '$.content') = 'array'
                then json_set(${data}, '$.content', (
                  select json_group_array(json(part.value)) from json_each(${data}, '$.content') as part
                  where json_extract(part.value, '$.type') = 'text'
                )) else ${data} end`.mapWith(data)
            : data,
        }).from(SessionMessageTable).where(and(where, withinPrompt, previousPrompt)).orderBy(sort)
        const rows = yield* (input.limit === undefined ? query.all() : query.limit(input.limit).all()).pipe(
          Effect.orDie,
        )
        return yield* Effect.forEach(direction === "previous" ? rows.toReversed() : rows, (row) =>
          Effect.gen(function* () {
            const stored = yield* decode(row)
            const current = yield* liveMessage(input.sessionID, stored)
            // A live or just-completed reply can supersede the projected database row.
            if (input.assistantContent === "text" && current !== stored && current.type === "assistant")
              return { ...current, content: current.content.filter((part) => part.type === "text") }
            return current
          }),
        )
      }),
      message: Effect.fn("V2Session.message")(function* (input) {
        const stored = yield* store.message(input.messageID)
        if (stored?.sessionID !== input.sessionID) return
        return yield* liveMessage(input.sessionID, stored.message)
      }),
      context: Effect.fn("V2Session.context")(function* (sessionID) {
        yield* result.get(sessionID)
        return yield* store.context(sessionID)
      }),
      contextRequest: Effect.fn("V2Session.contextRequest")(function* (sessionID) {
        const session = yield* result.get(sessionID)
        return yield* SessionRunner.Service.use((runner) => runner.contextRequest(sessionID)).pipe(
          Effect.provide(locations.get(session.location).pipe(Layer.orDie)),
        )
      }),
      events: (input) =>
        Stream.unwrap(
          result
            .get(input.sessionID)
            .pipe(Effect.as(events.durable({ aggregateID: input.sessionID, after: input.after }))),
        ).pipe(Stream.filter((event): event is SessionEvent.DurableEvent => isDurableSessionEvent(event))),
      history: Effect.fn("V2Session.history")(function* (input) {
        yield* result.get(input.sessionID)
        return yield* EventV2.readAggregate(db, {
          limit: input.limit,
          after: input.after,
          sequences: input.inputIDs && (yield* SessionInput.receiptSequences(db, input.sessionID, input.inputIDs)),
          aggregateID: input.sessionID,
          manifest: SessionDurable,
        })
      }),
      prompt: Effect.fn("V2Session.prompt")((input) =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            const session = yield* result.get(input.sessionID)
            const permissions = yield* store.permissions(input.sessionID)
            const messageID = input.id ?? SessionMessage.ID.create()
            const delivery = input.delivery ?? "steer"
            const expanded = PromptExpansion.needsNativeExpansion(input.prompt)
              ? yield* PromptExpansion.resolve(input.prompt, {
                  permissions,
                  filesystem: fs,
                  http,
                  agent: session.agent,
                }).pipe(Effect.provide(locations.get(session.location).pipe(Layer.orDie)))
              : PromptExpansion.resolveExplicit(input.prompt)
            const transformed = yield* sessionPlugin.at(session.location).runMessage({
              sessionID: input.sessionID,
              agent: session.agent,
              model: session.model,
              messageID,
              delivery,
              prompt: expanded as DeepMutable<typeof expanded>,
            })
            const prompt = yield* Schema.decodeUnknownEffect(Prompt)(transformed.prompt).pipe(Effect.orDie)
            const expected = { sessionID: input.sessionID, messageID, prompt, delivery }
            const admitted = yield* SessionInput.admit(db, events, {
              id: messageID,
              sessionID: input.sessionID,
              prompt,
              delivery,
              interactive: prompt.execution?.interactive === true,
              continueRevert: true,
            }).pipe(
              Effect.catchDefect((defect) =>
                defect instanceof SessionInput.LifecycleConflict
                  ? new PromptConflictError({ sessionID: input.sessionID, messageID })
                  : Effect.die(defect),
              ),
            )
            if (!SessionInput.equivalent(admitted, expected))
              return yield* new PromptConflictError({ sessionID: input.sessionID, messageID })
            if (input.resume !== false && admitted.cancelledSeq === undefined) {
              // Only an explicit, interactive steer may yield a live text stream.
              // Automated notifications also use the default steer delivery.
              if (
                input.delivery === "steer" && prompt.execution?.interactive === true &&
                admitted.promotedSeq === undefined && !admitted.held && !admitted.agentTaskID
              ) SessionLiveMessage.steer(admitted.sessionID, admitted.admittedSeq)
              yield* (execution.wakeUser ?? execution.wake)(admitted.sessionID)
            }
            return admitted
          }),
        ),
      ),
      activateInput: Effect.fn("V2Session.activateInput")(function* (input) {
        const session = yield* result.get(input.sessionID)
        const admitted = yield* SessionInput.find(db, input.id)
        if (!admitted || admitted.sessionID !== session.id)
          return yield* new PromptConflictError({ sessionID: session.id, messageID: input.id })
        if (admitted.promotedSeq !== undefined || admitted.cancelledSeq !== undefined || admitted.held) return
        // A handoff may retry after the HTTP response is lost. Its only authority
        // is this still-pending input, not a forced continuation of old history.
        const owner = process.env.STODEX_HOST_SESSION_ID
        if (owner) {
          const visited = new Set<string>()
          const ancestry = [session]
          while (ancestry.at(-1)!.parentID) {
            const current = ancestry.at(-1)!
            if (visited.has(current.id)) return yield* new OperationUnavailableError({ operation: "openRuntime" })
            visited.add(current.id)
            ancestry.push(yield* result.get(current.parentID!))
          }
          if (WebSessionHost.owner(ancestry.at(-1)!) !== owner)
            return yield* new OperationUnavailableError({ operation: "openRuntime" })
        }
        yield* result.openRuntime(session.id)
        // Cancellation can win while opening the runtime. The runner also checks
        // pending input eligibility before promoting anything.
        const current = yield* SessionInput.find(db, input.id)
        if (!current || current.promotedSeq !== undefined || current.cancelledSeq !== undefined || current.held) return
        yield* (execution.wakeUser ?? execution.wake)(session.id)
      }),
      shell: Effect.fn("V2Session.shell")((input) => {
        const eventID = input.id ?? EventV2.ID.create()
        const resume = input.resume === true
        return shellMutex
          .withLock(eventID)(
            Effect.gen(function* () {
              yield* result.get(input.sessionID)
              const existing = yield* db
                .select()
                .from(EventTable)
                .where(eq(EventTable.id, eventID))
                .get()
                .pipe(Effect.orDie)
              if (existing) {
                if (
                  existing.aggregate_id === input.sessionID &&
                  existing.type === EventV2.versionedType(SessionEvent.Shell.Started.type, 1) &&
                  existing.data.sessionID === input.sessionID &&
                  existing.data.callID === eventID &&
                  existing.data.command === input.command &&
                  (existing.data.resume ?? false) === resume
                )
                  return
                return yield* new ShellConflictError({ sessionID: input.sessionID, eventID })
              }
              yield* execution.shell({
                id: eventID,
                sessionID: input.sessionID,
                messageID: SessionMessage.ID.create(),
                callID: eventID,
                command: input.command,
                resume,
              })
            }),
          )
          .pipe(Effect.uninterruptible)
      }),
      skill: Effect.fn("V2Session.skill")(function* () {
        return yield* new OperationUnavailableError({ operation: "skill" })
      }),
      summarize: (sessionID) => result.get(sessionID).pipe(Effect.andThen(execution.summarize(sessionID))),
      switchAgent: Effect.fn("V2Session.switchAgent")(function* (input) {
        const session = yield* result.get(input.sessionID)
        yield* events.publish(
          SessionEvent.AgentSwitched,
          {
            sessionID: input.sessionID,
            messageID: SessionMessage.ID.create(),
            timestamp: yield* DateTime.now,
            agent: input.agent,
          },
          { metadata: { previousAgent: session.agent } },
        )
      }),
      switchModel: Effect.fn("V2Session.switchModel")(function* (input) {
        const session = yield* result.get(input.sessionID)
        if (
          session.model?.providerID === input.model.providerID &&
          session.model.id === input.model.id &&
          (session.model.variant ?? "default") === (input.model.variant ?? "default")
        )
          return
        yield* events.publish(SessionEvent.ModelSwitched, {
          sessionID: input.sessionID,
          messageID: SessionMessage.ID.create(),
          timestamp: yield* DateTime.now,
          model: input.model,
        })
      }),
      compact: Effect.fn("V2Session.compact")(function* (input) {
        yield* result.get(input.sessionID)
        yield* execution.compact({
          sessionID: input.sessionID,
          requestID: input.requestID,
          customInstructions: input.prompt?.text,
          model: input.model,
          reason: input.reason,
        })
      }),
      wait: Effect.fn("V2Session.wait")(function* (sessionID) {
        yield* result.get(sessionID)
        yield* execution.wait(sessionID)
      }),
      active: execution.active,
      enterWorktree: (sessionID, input) =>
        Effect.gen(function* () {
          const session = yield* result.get(sessionID)
          return yield* Effect.gen(function* () {
            const worktrees = yield* SessionWorktree.make
            return yield* worktrees.enter(sessionID, input)
          }).pipe(
            Effect.provide(locations.get(session.location).pipe(Layer.orDie)),
            Effect.provideContext(worktreeGlobals),
          )
        }),
      exitWorktree: (sessionID, input) =>
        Effect.gen(function* () {
          const session = yield* result.get(sessionID)
          return yield* Effect.gen(function* () {
            const worktrees = yield* SessionWorktree.make
            return yield* worktrees.exit(sessionID, input)
          }).pipe(
            Effect.provide(locations.get(session.location).pipe(Layer.orDie)),
            Effect.provideContext(worktreeGlobals),
          )
        }),
      openRuntime: (sessionID) =>
        runtimeMutex.withLock(sessionID)(
          Effect.gen(function* () {
            const session = yield* result.get(sessionID)
            const team = yield* teams.findBySession(sessionID)
            if (
              session.parentID ||
              session.metadata?.staticWorkflow !== undefined ||
              session.metadata?.dynamicWorkflow !== undefined ||
              (team && team.leadSessionID !== sessionID)
            )
              return false
            if (session.metadata?.sessionWorktree)
              yield* Effect.gen(function* () {
                const worktrees = yield* SessionWorktree.make
                yield* worktrees.open(sessionID)
              }).pipe(
                Effect.provide(locations.get(SessionWorktree.sourceLocation(session)).pipe(Layer.orDie)),
                Effect.provideContext(worktreeGlobals),
                Effect.mapError(() => new OperationUnavailableError({ operation: "openRuntime" })),
              )
            yield* updateMetadata(database, events, sessionID, (metadata) => ({ ...metadata, interactive: true }))
            yield* crossSession.open(sessionID)
            if (!SubagentPolicy.resolve(true).teamsEnabled) {
              yield* teams.activateSessionRuntime(sessionID)
              return false
            }
            return yield* teams
              .ensureSession({
                sessionID,
                agent: session.agent ?? "general",
                model: session.model ? `${session.model.providerID}/${session.model.id}` : undefined,
                cwd: session.location.directory,
                activate: true,
              })
              .pipe(
                Effect.as(true),
                Effect.catchTag("TeamStore.MembershipConflict", () => Effect.succeed(false)),
              )
          }),
        ),
      closeRuntime: (sessionID, options) =>
        runtimeMutex.withLock(sessionID)(
          Effect.gen(function* () {
            const session = yield* result.get(sessionID)
            if (
              session.parentID ||
              session.metadata?.staticWorkflow !== undefined ||
              session.metadata?.dynamicWorkflow !== undefined
            )
              return false
            // Detaching a retained Agent View session must not stop its live owner or Team.
            if (
              !options?.force &&
              session.metadata?.agentView &&
              typeof session.metadata.agentView === "object" &&
              "background" in session.metadata.agentView &&
              session.metadata.agentView.background === true
            )
              return false
            // A renderer lease can disappear while the host owns other sessions,
            // a manual summary, or a detached shell process.
            if (options?.ifIdle) {
              if ((yield* execution.active).size || liveCompactions.size) return false
              if ((yield* background.list()).some(job => job.status === "running")) return false
              // Admission is durable before the advisory wake appears in execution.active.
              if (yield* SessionInput.hasPending(db, sessionID)) return false
            }
            const team = yield* teams.findBySession(sessionID)
            if (team && team.leadSessionID !== sessionID) return false
            const members = yield* Effect.forEach(team?.members ?? [], (member) =>
              member.sessionID ? store.get(SessionSchema.ID.make(member.sessionID)) : Effect.succeed(undefined),
            )
            // Legacy Workflow members retain their coordinator's lifecycle.
            if (
              members.some(
                (member) =>
                  member?.metadata?.staticWorkflow !== undefined || member?.metadata?.dynamicWorkflow !== undefined,
              )
            )
              return false
            yield* updateMetadata(database, events, sessionID, (metadata) => ({
              ...metadata,
              interactive: false,
              agentViewCommandEpoch:
                typeof metadata.agentViewCommandEpoch === "number" ? metadata.agentViewCommandEpoch + 1 : 1,
            }))
            // Command expansion precedes the Session runner, but belongs to the
            // same runtime. Stop it even when the runtime has a Team owner.
            yield* Effect.forEach(
              (yield* background.list()).filter(
                (job) =>
                  job.status === "running" &&
                  job.metadata?.agentViewCommand === true &&
                  job.metadata.sessionID === sessionID,
              ),
              (job) => background.cancel(job.id, "user"),
              { concurrency: "unbounded", discard: true },
            )
            // Admission is atomic and can finish while command cancellation waits.
            yield* updateMetadata(database, events, sessionID, (metadata) => ({ ...metadata, interactive: false }))
            yield* SessionInput.cancelPendingInteractive(database.db, events, sessionID)
            yield* crossSession.close(sessionID)
            if (!team) {
              yield* result.interrupt(sessionID)
              yield* execution.wait(sessionID)
            }
            const cleared = yield* teams.clearSessionRuntime(sessionID, (current) =>
              Effect.uninterruptible(
                Effect.gen(function* () {
                  // Closing a Team owns its members, not independent Workflow jobs on the same host.
                  if ((yield* execution.active).has(sessionID)) yield* goals.command(sessionID, { arguments: "pause" })
                  yield* execution.interrupt(sessionID)
                  yield* execution.wait(sessionID)
                  const jobs = (yield* background.list()).filter(
                    (job) => job.metadata?.teamTask === true && job.metadata?.parentSessionId === sessionID,
                  )
                  const stopped = yield* Effect.forEach(
                    jobs,
                    (job) =>
                      Effect.gen(function* () {
                        if (job.status === "running") yield* background.cancel(job.id)
                        if ((yield* background.get(job.id))?.settlement) yield* background.retrySettlement(job.id)
                        const settled = yield* background.wait({ id: job.id })
                        return (
                          !settled.settlementError && !settled.info?.settlement && settled.info?.status !== "running"
                        )
                      }),
                    { concurrency: "unbounded" },
                  )
                  if (stopped.some((value) => !value)) return false
                  yield* Effect.forEach(
                    current.members.filter((member) => member.sessionID && member.sessionID !== sessionID),
                    (member) =>
                      Effect.gen(function* () {
                        const childID = SessionSchema.ID.make(member.sessionID!)
                        yield* execution.interrupt(childID)
                        yield* execution.wait(childID)
                        yield* teams.setMemberStatus({
                          teamName: current.name,
                          agentId: member.agentId,
                          status: "stopped",
                        })
                      }),
                    { concurrency: "unbounded", discard: true },
                  )
                  return true
                }),
              ),
            )
            if (team && !cleared) return yield* new OperationUnavailableError({ operation: "closeRuntime" })
            if (session.metadata?.sessionWorktree)
              yield* Effect.gen(function* () {
                const worktrees = yield* SessionWorktree.make
                yield* worktrees.close(sessionID)
              }).pipe(
                Effect.provide(locations.get(session.location).pipe(Layer.orDie)),
                Effect.provideContext(worktreeGlobals),
                Effect.mapError(() => new OperationUnavailableError({ operation: "closeRuntime" })),
              )
            // A standalone session has no Team to clear, but its idle runtime settled.
            return options?.ifIdle ? true : cleared
          }),
        ),
      resume: Effect.fn("V2Session.resume")(function* (sessionID) {
        yield* result.get(sessionID)
        yield* execution.resume(sessionID)
      }),
      interrupt: Effect.fn("V2Session.interrupt")(function* (sessionID, inputIDs = []) {
        if ((yield* execution.active).has(sessionID)) yield* goals.command(sessionID, { arguments: "pause" })
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const cancelled = yield* SessionInput.cancelPendingInteractive(database.db, events, sessionID, inputIDs)
            yield* execution.interrupt(sessionID)
            yield* cancelBackgroundJobs(sessionID)
            return cancelled
          }),
        )
      }),
      revert: {
        stage: Effect.fn("V2Session.revert.stage")(function* (input) {
          const session = yield* result.get(input.sessionID)
          if (execution.revert) {
            const staged = yield* execution.revert({ ...input, action: "stage" })
            if (!staged) return yield* Effect.die("Session revert did not return its staged boundary")
            return staged
          }
          return yield* SessionRevert.stage({ ...input, session }).pipe(
            Effect.provideService(Database.Service, database),
            Effect.provideService(EventV2.Service, events),
            Effect.provide(locations.get(session.location).pipe(Layer.orDie)),
          )
        }),
        clear: Effect.fn("V2Session.revert.clear")(function* (sessionID) {
          const session = yield* result.get(sessionID)
          if (execution.revert) {
            yield* execution
              .revert({ sessionID, action: "clear" })
              .pipe(Effect.catchTag("Session.MessageNotFoundError", Effect.die))
            return
          }
          yield* SessionRevert.clear(session).pipe(
            Effect.provideService(Database.Service, database),
            Effect.provideService(EventV2.Service, events),
            Effect.provide(locations.get(session.location).pipe(Layer.orDie)),
          )
        }),
        commit: Effect.fn("V2Session.revert.commit")(function* (sessionID) {
          const session = yield* result.get(sessionID)
          if (execution.revert) {
            yield* execution.revert({ sessionID, action: "commit" }).pipe(Effect.orDie)
            return
          }
          yield* SessionRevert.commit(session).pipe(Effect.provideService(EventV2.Service, events))
        }),
      },
    })

    return result
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer: layer.pipe(Layer.orDie),
  deps: [
    Database.node,
    EventV2.node,
    ProjectV2.node,
    SessionExecution.node,
    SessionPlugin.node,
    BackgroundJob.node,
    TeamStore.node,
    CrossSession.node,
    TaskStore.node,
    SessionStore.node,
    SessionGoal.node,
    LocationServiceMap.node,
    SessionProjector.node,
    FSUtil.node,
    SessionCwd.node,
    Git.node,
    AppProcess.node,
    Global.node,
    ProjectDirectories.node,
    LayerNodePlatform.httpClient,
  ],
})
