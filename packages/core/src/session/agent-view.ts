import { webSessionPlacement } from "./web-host-placement"
export * as AgentView from "./agent-view"

import { Context, DateTime, Effect, Layer, RcMap, Schema } from "effect"
import { and, desc, eq, isNull, lt, sql } from "drizzle-orm"
import path from "node:path"
import { createHash } from "node:crypto"
import { SessionV1 } from "@stodex-ai/schema/v1/session"
import { PermissionModeRules } from "@stodex-ai/schema/permission-mode"
import { ClaudePermissionUpdate } from "../permission/claude-update"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { AgentView } from "@stodex-ai/schema/agent-view"
import { Database } from "../database/database"
import { EventV2 } from "../event"
import { Git } from "../git"
import { makeGlobalNode } from "../effect/app-node"
import { LayerNodePlatform } from "../effect/app-node-platform"
import { SessionV2 } from "../session"
import { AbsolutePath } from "../schema"
import { LocationServiceMap } from "../location-service-map"
import { QuestionV2 } from "../question"
import { PermissionV2 } from "../permission"
import { BackgroundJob } from "../background-job"
import { KeyedMutex } from "../effect/keyed-mutex"
import { SessionCopy } from "./copy"
import { AgentHost } from "./agent-host"
import { SessionSchema } from "./schema"
import { WebSessionHost } from "./web-host"
import { SessionMessage } from "./message"
import { SessionInput } from "./input"
import { SessionStore } from "./store"
import { SessionInputTable, SessionMessageTable, SessionTable } from "./sql"
import { fromRow, updateMetadata } from "./info"

export const Info = AgentView.Info
export type Info = AgentView.Info
export const Dispatch = AgentView.Dispatch
export type Dispatch = AgentView.Dispatch
export const Peek = AgentView.Peek
export type Peek = AgentView.Peek
export class Error extends Schema.TaggedErrorClass<Error>()("AgentView.Error", { message: Schema.String }) {}

// Hosts can observe additional execution systems without making Core depend on
// their registries or allowing a status read to schedule work.
export class Activity extends Context.Service<Activity, {
  readonly read: (input: {
    sessionID: SessionSchema.ID
    directory: string
    connected: boolean
    descendants?: ReadonlySet<string>
  }) => Effect.Effect<Pick<Info, "status" | "preview" | "error"> | undefined, Error>
}>()("@stodex/AgentViewActivity") {}

export const activityNode = makeGlobalNode({
  service: Activity,
  layer: Layer.succeed(Activity, { read: () => Effect.succeed(undefined) }),
  deps: [],
})

// Hosts adapt command admission without making Core depend on their command registry.
export class PromptTransport extends Context.Service<PromptTransport, {
  readonly request: (input: { sessionID: string; messageID: string; text: string }) => {
    path: string
    body: unknown
    headers?: Record<string, string>
  }
}>()("@stodex/AgentViewPromptTransport") {}

export const promptTransportNode = makeGlobalNode({
  service: PromptTransport,
  layer: Layer.succeed(PromptTransport, {
    request: input => ({
      path: `/api/session/${encodeURIComponent(input.sessionID)}/prompt`,
      body: { id: input.messageID, prompt: { text: input.text, execution: { interactive: true } } },
    }),
  }),
  deps: [],
})

const State = Schema.Struct({
  background: Schema.Literal(true),
  sourceDirectory: Schema.String,
  createdAt: Schema.Number,
  pinned: Schema.Boolean,
  stopped: Schema.Boolean.pipe(Schema.optional),
  removed: Schema.Boolean.pipe(Schema.optional),
})
const state = Schema.decodeUnknownOption(State)
const startupFailure = Schema.decodeUnknownOption(
  Schema.Struct({ messageID: SessionMessage.ID, message: Schema.String }),
)

export interface Interface {
  readonly list: () => Effect.Effect<ReadonlyArray<Info>, Error>
  readonly dispatch: (input: Dispatch) => Effect.Effect<Info, Error>
  readonly background: (sessionID: SessionSchema.ID) => Effect.Effect<Info, Error>
  readonly fork: (input: AgentView.Fork & { sessionID: SessionSchema.ID }) => Effect.Effect<Info, Error>
  readonly status: (sessionID: SessionSchema.ID) => Effect.Effect<Info, Error>
  readonly peek: (sessionID: SessionSchema.ID) => Effect.Effect<Peek, Error>
  readonly requests: (sessionID: SessionSchema.ID) => Effect.Effect<AgentView.Requests, Error>
  readonly answer: (sessionID: SessionSchema.ID, answer: AgentView.Answer) => Effect.Effect<void, Error>
  readonly reply: (input: {
    sessionID: SessionSchema.ID
    messageID: SessionMessage.ID
    text: string
  }) => Effect.Effect<void, Error>
  readonly stop: (sessionID: SessionSchema.ID) => Effect.Effect<void, Error>
  readonly update: (input: {
    sessionID: SessionSchema.ID
    title?: string
    pinned?: boolean
    removed?: boolean
  }) => Effect.Effect<void, Error>
}
export class Service extends Context.Service<Service, Interface>()("@stodex/AgentView") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const events = yield* EventV2.Service
    const git = yield* Git.Service
    const sessions = yield* SessionV2.Service
    const store = yield* SessionStore.Service
    const hosts = yield* AgentHost.Service
    const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient)
    const locations = yield* LocationServiceMap.Service
    const jobs = yield* BackgroundJob.Service
    const activity = yield* Activity
    const promptTransport = yield* PromptTransport
    const copies = KeyedMutex.makeUnsafe<SessionSchema.ID>()
    const failure = (error: { message: string }) => new Error({ message: error.message })
    const get = Effect.fn("AgentView.get")(function* (sessionID: SessionSchema.ID, registered = false) {
      const session = yield* store.get(sessionID)
      if (
        !session ||
        session.parentID ||
        session.metadata?.staticWorkflow !== undefined ||
        session.metadata?.dynamicWorkflow !== undefined
      )
        return yield* new Error({ message: "Agent View accepts independent local sessions only" })
      if (registered && !state(session.metadata?.agentView).valueOrUndefined)
        return yield* new Error({ message: "This session is not in Agent View" })
      return session
    })
    const request = (host: AgentHost.Connection, path: string, body?: unknown) =>
      (body === undefined
        ? Effect.succeed(HttpClientRequest.get(host.url + path))
        : HttpClientRequest.post(host.url + path).pipe(HttpClientRequest.bodyJson(body))
      ).pipe(
        Effect.map((request) => request.pipe(HttpClientRequest.setHeaders(host.headers))),
        Effect.flatMap(http.execute),
        Effect.timeout("15 seconds"),
        Effect.mapError((error) => new Error({ message: `Background session is unavailable: ${String(error)}` })),
      )
    const connection = (session: SessionSchema.Info) => Effect.gen(function* () {
      const placement = yield* webSessionPlacement(session, { store, database, events }).pipe(Effect.mapError(failure))
      return yield* hosts.ensure({ sessionID: placement.id, directory: placement.location.directory }).pipe(Effect.mapError(failure))
    })
    const admit = (host: AgentHost.Connection, sessionID: string, messageID: string, text: string) => {
      const target = promptTransport.request({ sessionID, messageID, text })
      return request({ ...host, headers: { ...host.headers, ...target.headers } }, target.path, target.body)
    }
    const latestOutput = Effect.fn("AgentView.latestOutput")(function* (sessionID: SessionSchema.ID) {
      let before: number | undefined
      while (true) {
        const latest = yield* database.db
          .select({ id: SessionMessageTable.id, seq: SessionMessageTable.seq })
          .from(SessionMessageTable)
          .where(and(
            eq(SessionMessageTable.session_id, sessionID),
            eq(SessionMessageTable.type, "assistant"),
            before === undefined ? undefined : lt(SessionMessageTable.seq, before),
            sql`EXISTS (
              SELECT 1 FROM json_each(${SessionMessageTable.data}, '$.content') AS part
              WHERE json_extract(part.value, '$.type') = 'text'
                AND json_extract(part.value, '$.text') <> ''
            )`,
          ))
          .orderBy(desc(SessionMessageTable.seq))
          .limit(1)
          .get()
          .pipe(Effect.orDie)
        if (!latest) return ""
        const message = yield* sessions.message({ sessionID, messageID: latest.id })
        const text = message?.type === "assistant"
          ? message.content.filter(part => part.type === "text").map(part => part.text).join("\n\n")
          : ""
        if (text.trim()) return text
        before = latest.seq
      }
    })
    const row = (session: SessionSchema.Info, status: AgentView.Status, connected: boolean, error?: string): Info => {
      const saved = state(session.metadata?.agentView).valueOrUndefined
      return {
        sessionID: session.id,
        title: session.title,
        directory: session.location.directory,
        sourceDirectory: saved?.sourceDirectory ?? session.location.directory,
        pinned: saved?.pinned ?? false,
        createdAt: saved?.createdAt ?? DateTime.toEpochMillis(session.time.created),
        updatedAt: DateTime.toEpochMillis(session.time.updated),
        status,
        connected,
        ...(error ? { error } : {}),
      }
    }
    const settled = Effect.fn("AgentView.settled")(function* (session: SessionSchema.Info, connected: boolean, descendants?: ReadonlySet<string>) {
      if (state(session.metadata?.agentView).valueOrUndefined?.stopped) return row(session, "stopped", connected)
      const observed = yield* activity.read({ sessionID: session.id, directory: session.location.directory, connected, descendants }).pipe(
        // A storage outage means unknown activity, never evidence of completion. Keep
        // this row actionable without making one workspace break the entire list.
        Effect.catch((error) => Effect.succeed({
          status: "idle" as const,
          preview: "Workflow status unavailable; retrying",
          error: error.message,
        })),
      )
      if (observed) return { ...row(session, observed.status, connected), ...observed }
      const latest = yield* database.db
        .select({ id: SessionMessageTable.id, type: SessionMessageTable.type })
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, session.id),
            sql`${SessionMessageTable.type} IN ('assistant', 'user')`,
          ),
        )
        .orderBy(desc(SessionMessageTable.seq))
        .limit(1)
        .get()
        .pipe(Effect.orDie)
      const pending = yield* database.db
        .select({ id: SessionInputTable.id })
        .from(SessionInputTable)
        .where(
          and(
            eq(SessionInputTable.session_id, session.id),
            isNull(SessionInputTable.promoted_seq),
            isNull(SessionInputTable.cancelled_seq),
          ),
        )
        .limit(1)
        .get()
        .pipe(Effect.orDie)
      if (pending) return row(session, connected ? "idle" : "stopped", connected)
      const failure = startupFailure(session.metadata?.agentViewStartupFailure).valueOrUndefined
      if (failure && latest?.id === failure.messageID) return row(session, "failed", connected, failure.message)
      if (latest?.type === "user") return row(session, connected ? "idle" : "stopped", connected)
      const message = latest ? yield* sessions.message({ sessionID: session.id, messageID: latest.id }) : undefined
      const assistant = message?.type === "assistant" ? message : undefined
      if (assistant?.metadata?.copiedFromSession) return row(session, "idle", connected)
      if (assistant?.error) return row(session, "failed", connected, assistant.error.message)
      if (assistant && (!assistant.time.completed || assistant.finish === "tool-calls"))
        return row(session, connected ? "idle" : "stopped", connected)
      return row(session, assistant ? "completed" : "idle", connected)
    })
    const pending = Effect.fn("AgentView.pending")(function* (sessionID: SessionSchema.ID) {
      const session = yield* get(sessionID)
      if (process.env.STODEX_HOST_SESSION_ID && process.env.STODEX_HOST_SESSION_ID !== WebSessionHost.owner(session))
        return yield* new Error({ message: "This host does not own the requested session" })
      const related = yield* database.db
        .select({ id: SessionTable.id, directory: SessionTable.directory, workspaceID: SessionTable.workspace_id })
        .from(SessionTable)
        .where(
          sql`${SessionTable.id} IN (
      WITH RECURSIVE children(id) AS (
        SELECT ${sessionID} UNION SELECT s.id FROM session s JOIN children c ON s.parent_id = c.id
      ) SELECT id FROM children
    )`,
        )
        .all()
        .pipe(Effect.orDie)
      const descendants = new Set<string>(related.map((child) => child.id))
      const known = new Set(
        related.map((child) => JSON.stringify([path.resolve(child.directory), child.workspaceID ?? undefined])),
      )
      // Reading the table must not boot Locations for completed children or removed worktrees.
      const placements = Array.from(yield* RcMap.keys(locations.rcMap)).filter((placement) =>
        known.has(JSON.stringify([path.resolve(placement.directory), placement.workspaceID])),
      )
      // Isolated children own their permission/question queues in a different Location.
      const pending = yield* Effect.forEach(
        placements,
        (placement) =>
          Effect.gen(function* () {
            const permission = yield* PermissionV2.Service
            const question = yield* QuestionV2.Service
            return {
              permissions: (yield* permission.list()).filter((item) => descendants.has(item.sessionID)),
              questions: (yield* question.list()).filter((item) => descendants.has(item.sessionID)),
            }
          }).pipe(Effect.provide(locations.get(placement).pipe(Layer.orDie))),
        { concurrency: 4 },
      )
      return {
        descendants,
        requests: {
          questions: pending.flatMap((item) => item.questions),
          permissions: pending.flatMap((item) => item.permissions),
        },
      }
    })
    const status = Effect.fn("AgentView.status")(function* (sessionID: SessionSchema.ID) {
      const session = yield* get(sessionID)
      const current = yield* pending(sessionID)
      const descendants = current.descendants
      if (current.requests.questions.length || current.requests.permissions.length)
        return {
          ...row(session, "needs_input", true),
          preview: current.requests.questions[0]?.questions[0]?.question ?? current.requests.permissions[0]?.action,
        }
      const active = yield* sessions.active
      if (
        [...active].some((id) => descendants.has(id)) ||
        (yield* jobs.list()).some(
          (job) =>
            job.status === "running" &&
            (descendants.has(String(job.metadata?.sessionID ?? "")) ||
              descendants.has(String(job.metadata?.sessionId ?? "")) ||
              descendants.has(String(job.metadata?.parentSessionId ?? ""))),
        )
      )
        return row(session, "working", true)
      return yield* settled(session, true, descendants)
    })
    const background = Effect.fn("AgentView.background")(function* (sessionID: SessionSchema.ID) {
      const session = yield* get(sessionID)
      const placement = yield* webSessionPlacement(session, { store, database, events }).pipe(Effect.mapError(failure))
      if (placement.id !== session.id)
        return yield* new Error({ message: "A shared Web conversation cannot detach its host process" })
      if (process.env.STODEX_HOST_SESSION_ID && process.env.STODEX_HOST_SESSION_ID !== sessionID) {
        // The board can restore an existing root without opening its runtime or
        // replaying a prompt. Registration still belongs to the target's owner.
        const target = yield* connection(session)
        const response = yield* request(target, `/api/agent-view/${encodeURIComponent(sessionID)}/background`, {})
        return yield* HttpClientResponse.schemaBodyJson(Schema.Struct({ data: Info }))(response).pipe(
          Effect.map(value => value.data),
          Effect.mapError(failure),
        )
      }
      const host = (yield* hosts.list().pipe(Effect.mapError(failure))).find(
        (item) => item.sessionID === sessionID && item.pid === process.pid,
      )
      if (!host)
        return yield* new Error({
          message:
            "This session is running in a shared host that cannot detach. Start Stodex normally to use local background sessions.",
        })
      // Retain the existing owner; backgrounding never interrupts or restarts a provider request.
      yield* hosts.retain(sessionID, true).pipe(Effect.mapError(failure))
      yield* updateMetadata(database, events, sessionID, (metadata) => ({
        ...metadata,
        agentView: {
          ...(state(metadata.agentView).valueOrUndefined ?? {
            background: true,
            sourceDirectory: session.location.directory,
            createdAt: Date.now(),
            pinned: false,
          }),
          removed: false,
          // Explicit restoration makes the row actionable again, without
          // resuming interrupted execution or admitting another prompt.
          stopped: false,
        },
      }))
      const response = yield* request(host, `/api/agent-view/${encodeURIComponent(sessionID)}/status`)
      return yield* HttpClientResponse.schemaBodyJson(Schema.Struct({ data: Info }))(response).pipe(
        Effect.map((value) => value.data),
        Effect.mapError(failure),
      )
    })
    // Initialization can fail before an assistant step exists. Preserve that failure
    // for reconnects, scoped to its user message so later input cannot inherit it.
    const isSessionError = Schema.is(SessionV1.Event.Error)
    const unsubscribe = yield* events.listen((event) => {
      if (!isSessionError(event) || !event.data.sessionID || !event.data.error) return Effect.void
      const sessionID = event.data.sessionID
      const error = event.data.error
      return Effect.gen(function* () {
        const session = yield* store.get(sessionID)
        if (!session || session.parentID || !state(session.metadata?.agentView).valueOrUndefined) return
        const latest = yield* database.db
          .select({ id: SessionMessageTable.id, type: SessionMessageTable.type })
          .from(SessionMessageTable)
          .where(
            and(
              eq(SessionMessageTable.session_id, sessionID),
              sql`${SessionMessageTable.type} IN ('assistant', 'user')`,
            ),
          )
          .orderBy(desc(SessionMessageTable.seq))
          .limit(1)
          .get()
          .pipe(Effect.orDie)
        if (latest?.type !== "user") return
        const message =
          "message" in error.data && typeof error.data.message === "string" ? error.data.message : error.name
        yield* updateMetadata(database, events, sessionID, (metadata) => ({
          ...metadata,
          agentViewStartupFailure: { messageID: latest.id, message },
        }))
      })
    })
    yield* Effect.addFinalizer(() => unsubscribe)
    return Service.of({
      status,
      background,
      requests: (sessionID) => pending(sessionID).pipe(Effect.map((value) => value.requests)),
      answer: Effect.fn("AgentView.answer")(function* (sessionID, answer) {
        yield* get(sessionID, true)
        const host = (yield* hosts.list().pipe(Effect.mapError(failure))).find((item) => item.sessionID === sessionID)
        if (host && host.pid !== process.pid) {
          yield* request(host, `/api/agent-view/${encodeURIComponent(sessionID)}/answer`, { answer })
          return
        }
        const current = (yield* pending(sessionID)).requests
        const target = (answer.kind === "question" ? current.questions : current.permissions).find(
          (item) => item.id === answer.requestID,
        )
        if (!target) return yield* new Error({ message: "This request is no longer pending in the selected session" })
        const child = yield* store.get(target.sessionID)
        if (!child) return yield* new Error({ message: "The requesting session is unavailable" })
        yield* Effect.gen(function* () {
          if (answer.kind === "question") {
            const questions = yield* QuestionV2.Service
            yield* questions
              .reply({ requestID: answer.requestID, answers: answer.answers })
              .pipe(Effect.mapError(() => new Error({ message: "This question is no longer pending" })))
            return
          }
          const permissions = yield* PermissionV2.Service
          yield* permissions
            .reply({ requestID: answer.requestID, reply: answer.reply })
            .pipe(Effect.mapError(() => new Error({ message: "This permission request is no longer pending" })))
        }).pipe(Effect.provide(locations.get(child.location).pipe(Layer.orDie)))
      }),
      fork: (input) => {
        const id = input.id ?? SessionSchema.ID.create()
        return copies.withLock(id)(
          Effect.gen(function* () {
            const source = yield* get(input.sessionID)
            const existing = yield* store.get(id)
            const provenance = existing?.metadata?.copiedSession
            if (
              existing &&
              (!provenance ||
                typeof provenance !== "object" ||
                !("source" in provenance) ||
                provenance.source !== source.id)
            )
              return yield* new Error({ message: "The target Session ID already belongs to another conversation" })
            const session = yield* SessionCopy.copy(
              {
                source,
                id,
                title: input.title,
                metadata: {
                  interactive: true,
                  agentView: {
                    background: true,
                    sourceDirectory: source.location.directory,
                    createdAt: Date.now(),
                    pinned: false,
                  },
                },
              },
              sessions,
            ).pipe(
              Effect.provideService(Database.Service, database),
              Effect.provideService(EventV2.Service, events),
              Effect.provideService(SessionStore.Service, store),
              Effect.provideService(Git.Service, git),
              Effect.mapError(failure),
            )
            const host = yield* connection(session)
            yield* hosts.retain(id, true).pipe(Effect.mapError(failure))
            yield* request(host, `/api/session/${encodeURIComponent(id)}/runtime/open`, {})
            if (input.prompt?.trim())
              yield* admit(host, id, input.messageID ?? SessionMessage.ID.make(`msg_fork_${id.slice(4)}`), input.prompt)
            return row(session, input.prompt?.trim() ? "working" : "idle", true)
          }),
        )
      },
      list: Effect.fn("AgentView.list")(function* () {
        const connections = yield* hosts.list().pipe(Effect.mapError(failure))
        const rows = yield* database.db
          .select()
          .from(SessionTable)
          .where(
            and(
              isNull(SessionTable.parent_id),
              sql`json_extract(${SessionTable.metadata}, '$.agentView.background') = 1`,
              sql`coalesce(json_extract(${SessionTable.metadata}, '$.agentView.removed'), 0) = 0`,
            ),
          )
          .orderBy(desc(SessionTable.time_updated))
          .all()
          .pipe(Effect.orDie)
        const values = yield* Effect.forEach(
          rows,
          (item) =>
            Effect.gen(function* () {
              const session = fromRow(item)
              const host = connections.find((connection) => connection.sessionID === session.id)
              const info = host ? yield* request(host, `/api/agent-view/${encodeURIComponent(session.id)}/status`).pipe(
                Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ data: Info }))),
                Effect.map((value) => value.data),
                Effect.catch(() => settled(session, false)),
              ) : yield* settled(session, false)
              // Read persisted output here: other hosts' transcripts are not in the TUI cache.
              return { ...info, preview: (info.preview ?? (yield* latestOutput(session.id))).replace(/\s+/g, " ").trim().slice(0, 1000) }
            }),
          { concurrency: 8 },
        )
        return values.toSorted((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)
      }),
      dispatch: Effect.fn("AgentView.dispatch")(function* (input) {
        if (!input.prompt.trim()) return yield* new Error({ message: "Enter a task to start a background session" })
        if (!path.isAbsolute(input.directory))
          return yield* new Error({ message: "Background sessions require an absolute working directory" })
        const id = input.sessionID ?? SessionSchema.ID.create()
        const messageID = input.messageID ?? SessionMessage.ID.make(`msg_dispatch_${id.slice(4)}`)
        const launch = createHash("sha256")
          .update(JSON.stringify(Schema.encodeSync(Dispatch)({ ...input, sessionID: id, messageID })))
          .digest("hex")
        const existing = yield* store.get(id)
        if (existing?.metadata?.agentViewLaunch !== undefined && existing.metadata.agentViewLaunch !== launch)
          return yield* new Error({ message: "This background dispatch ID already belongs to a different request" })
        if (existing && existing.metadata?.agentViewLaunch === undefined)
          return yield* new Error({
            message: "This session is not the original background dispatch; use reply to continue it",
          })
        const admitted = existing ? yield* SessionInput.find(database.db, messageID) : undefined
        if (existing && admitted) {
          if (admitted.sessionID !== id)
            return yield* new Error({ message: "This background message ID already belongs to another session" })
          // The launch hash above verifies the original request. Its durable admission
          // is the acknowledgement even if the first HTTP response was lost; do not
          // expand a shell template or execute command hooks for that request again.
          const host = (yield* hosts.list().pipe(Effect.mapError(failure))).find(item => item.sessionID === id)
          return host ? yield* request(host, `/api/agent-view/${encodeURIComponent(id)}/status`).pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ data: Info }))),
            Effect.map(value => value.data),
            Effect.catch(() => settled(existing, false)),
          ) : yield* settled(existing, false)
        }
        const mode = input.permissionMode ?? "default"
        const generated =
          mode === "auto" || mode === "default" || mode === "acceptEdits"
            ? PermissionModeRules.autoRules.map((rule) =>
                mode === "default" && rule.action === "edit" ? { ...rule, effect: "ask" as const } : rule,
              )
            : ClaudePermissionUpdate.modeRules(mode).map((rule) => ({
                action: rule.permission,
                resource: rule.pattern,
                effect: rule.action,
                origin: "mode" as const,
              }))
        const explicit = input.permissions?.filter((rule) => rule.origin !== "mode") ?? []
        const session = yield* sessions.create({
          id,
          title: input.title ?? input.prompt.slice(0, 80),
          location: { directory: AbsolutePath.make(input.directory) },
          agent: input.agent,
          model: input.model,
          permissions: mode === "plan" ? [...explicit, ...generated] : [...generated, ...explicit],
          metadata: {
            interactive: true,
            permissionMode: mode,
            agentViewLaunch: launch,
            agentView: { background: true, sourceDirectory: input.directory, createdAt: Date.now(), pinned: false },
          },
        })
        if (session.metadata?.agentViewLaunch !== launch)
          return yield* new Error({ message: "This background dispatch ID already belongs to a different request" })
        const host = yield* connection(session)
        yield* hosts.retain(id, true).pipe(Effect.mapError(failure))
        yield* request(host, `/api/session/${encodeURIComponent(id)}/runtime/open`, {})
        yield* admit(host, id, messageID, input.prompt)
        return row(session, "working", true)
      }),
      peek: Effect.fn("AgentView.peek")(function* (sessionID) {
        const session = yield* get(sessionID)
        const text = (yield* latestOutput(sessionID)).slice(0, 12000)
        const host = (yield* hosts.list().pipe(Effect.mapError(failure))).find((item) => item.sessionID === sessionID)
        const info = host
          ? yield* request(host, `/api/agent-view/${encodeURIComponent(sessionID)}/status`).pipe(
              Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ data: Info }))),
              Effect.map((value) => value.data),
              Effect.catch(() => settled(session, false)),
            )
          : yield* settled(session, false)
        const requests = host
          ? yield* request(host, `/api/agent-view/${encodeURIComponent(sessionID)}/requests`).pipe(
              Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ data: AgentView.Requests }))),
              Effect.map((value) => value.data),
              Effect.catch(() => Effect.succeed(undefined)),
            )
          : undefined
        return { info, text, requests }
      }),
      reply: Effect.fn("AgentView.reply")(function* (input) {
        if (!input.text.trim()) return yield* new Error({ message: "Enter a reply" })
        const session = yield* get(input.sessionID, true)
        if (state(session.metadata?.agentView).valueOrUndefined?.removed)
          return yield* new Error({
            message: "This session was removed from Agent View. Resume it explicitly before replying.",
          })
        const host = yield* connection(session)
        yield* hosts.retain(session.id, true).pipe(Effect.mapError(failure))
        yield* updateMetadata(database, events, session.id, (metadata) => ({
          ...metadata,
          agentView: { ...state(metadata.agentView).valueOrUndefined, stopped: false },
        }))
        yield* request(host, `/api/session/${encodeURIComponent(session.id)}/runtime/open`, {})
        yield* admit(host, session.id, input.messageID, input.text)
      }),
      stop: Effect.fn("AgentView.stop")(function* (sessionID) {
        yield* get(sessionID, true)
        const host = (yield* hosts.list().pipe(Effect.mapError(failure))).find((item) => item.sessionID === sessionID)
        if (host && host.pid !== process.pid)
          yield* request(host, `/api/session/${encodeURIComponent(sessionID)}/runtime/close?force=true`, {})
        if (!host || host.pid === process.pid)
          yield* sessions.closeRuntime(sessionID, { force: true }).pipe(Effect.mapError(failure))
        yield* updateMetadata(database, events, sessionID, (metadata) => ({
          ...metadata,
          agentView: { ...state(metadata.agentView).valueOrUndefined, stopped: true },
        }))
      }),
      update: Effect.fn("AgentView.update")(function* (input) {
        yield* get(input.sessionID, true)
        const title = input.title?.trim()
        if (title === "") return yield* new Error({ message: "A session name cannot be empty" })
        if (input.removed) {
          const host = (yield* hosts.list().pipe(Effect.mapError(failure))).find(
            (item) => item.sessionID === input.sessionID,
          )
          if (host && host.pid !== process.pid) yield* hosts.stop(input.sessionID).pipe(Effect.mapError(failure))
          // The board still uses this process as its control API. Settle execution now;
          // the attached TUI retires this non-background host on its actual exit.
          if (!host || host.pid === process.pid)
            yield* sessions.closeRuntime(input.sessionID, { force: true }).pipe(Effect.mapError(failure))
          if (host?.pid === process.pid) yield* hosts.retain(input.sessionID, false).pipe(Effect.mapError(failure))
        }
        yield* updateMetadata(
          database,
          events,
          input.sessionID,
          (metadata) => ({
            ...metadata,
            agentView: {
              ...state(metadata.agentView).valueOrUndefined,
              ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
              ...(input.removed === undefined ? {} : { removed: input.removed }),
            },
          }),
          { title },
        )
      }),
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [
    Database.node,
    EventV2.node,
    SessionV2.node,
    SessionStore.node,
    AgentHost.node,
    LocationServiceMap.node,
    BackgroundJob.node,
    activityNode,
    promptTransportNode,
    Git.node,
    LayerNodePlatform.httpClient,
  ],
})
