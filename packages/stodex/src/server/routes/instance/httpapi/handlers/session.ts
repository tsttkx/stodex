import { PermissionV1 } from "@stodex-ai/core/v1/permission"
import { SessionV1 } from "@stodex-ai/core/v1/session"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { SessionV2 } from "@stodex-ai/core/session"
import { ModelV2 } from "@stodex-ai/core/model"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { SessionExecution } from "@stodex-ai/core/session/execution"
import { SessionGoal } from "@stodex-ai/core/session/goal"
import { SkillV2 } from "@stodex-ai/core/skill"
import { Global } from "@stodex-ai/core/global"
import { Location } from "@stodex-ai/core/location"
import { formatSkills } from "@stodex-ai/schema/skill-command"
import { formatSessionCost } from "@stodex-ai/schema/session-cost"
import { parseWebLocalCommand } from "@stodex-ai/schema/web-local-command"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Command } from "@/command"
import { Permission } from "@/permission"
import { SessionShare } from "@/share/session"
import { Session } from "@/session/session"
import { MessageV2 } from "@/session/message-v2"
import { readPromptIndex } from "@/session/prompt-index"
import { SessionPrompt } from "@/session/prompt"
import { SessionCommandV2 } from "@/session/command-v2"
import { AgentViewCommand } from "@/session/agent-view-command"
import { SessionMessageCompat } from "@/session/message-compat"
import { LegacySessionHistory } from "@stodex-ai/core/session/legacy-history"
import { Database } from "@stodex-ai/core/database/database"
import { EventV2 } from "@stodex-ai/core/event"
import { Git } from "@stodex-ai/core/git"
import { SessionCopy } from "@stodex-ai/core/session/copy"
import { SessionStore } from "@stodex-ai/core/session/store"
import { updateMetadata } from "@stodex-ai/core/session/info"
import { SessionMessageTable } from "@stodex-ai/core/session/sql"
import { eq } from "drizzle-orm"
import { content } from "@/memory/session-memory"
import { SessionRevert } from "@/session/revert"
import { SessionRunState } from "@/session/run-state"
import { SessionStatus } from "@/session/status"
import { SessionSummary } from "@/session/summary"
import { Todo } from "@/session/todo"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { NamedError } from "@stodex-ai/core/util/error"
import { Cause, DateTime, Effect, Layer, Option, Schema, Scope } from "effect"
import * as Stream from "effect/Stream"
import { InstanceState } from "@/effect/instance-state"
import { InstanceStore } from "@/project/instance-store"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder, HttpApiError, HttpApiSchema } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../runtime-api"
import {
  ChildrenQuery,
  CommandPayload,
  DiffQuery,
  ForkPayload,
  InitPayload,
  ListQuery,
  MessagesQuery,
  PermissionResponsePayload,
  PromptPayload,
  RevertPayload,
  ShellPayload,
  SideQuestionPayload,
  SummarizePayload,
  UpdatePayload,
} from "../groups/session"
import { InvalidRequestError, PermissionNotFoundError, UnknownError, notFound } from "../errors"
import * as SessionError from "./session-errors"
import { runDoctor, reloadConfiguredPlugins } from "./config"

const tryParseJson = (text: string) =>
  Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: () => new HttpApiError.BadRequest({}),
  })

export const sessionHandlers = HttpApiBuilder.group(InstanceHttpApi, "session", (handlers) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const instances = yield* InstanceStore.Service
    const sessionV2 = yield* SessionV2.Service
    const execution = yield* SessionExecution.Service
    const database = yield* Database.Service
    const durableEvents = yield* EventV2.Service
    const git = yield* Git.Service
    const store = yield* SessionStore.Service
    const locations = yield* LocationServiceMap.Service
    const goals = yield* SessionGoal.Service
    const shareSvc = yield* SessionShare.Service
    const promptSvc = yield* SessionPrompt.Service
    const revertSvc = yield* SessionRevert.Service
    const runState = yield* SessionRunState.Service
    const permissionSvc = yield* Permission.Service
    const statusSvc = yield* SessionStatus.Service
    const todoSvc = yield* Todo.Service
    const summary = yield* SessionSummary.Service
    const events = yield* EventV2Bridge.Service
    const scope = yield* Scope.Scope
    const backgroundCommand = yield* AgentViewCommand.Service

    const list = Effect.fn("SessionHttpApi.list")(function* (ctx: { query: typeof ListQuery.Type }) {
      const directory = ctx.query.directory ? yield* InstanceState.directory : undefined
      return yield* session.list({
        directory: ctx.query.scope === "project" ? undefined : directory,
        scope: ctx.query.scope,
        path: ctx.query.path,
        roots: ctx.query.roots,
        includeForkTranscript: ctx.query.includeForkTranscript,
        start: ctx.query.start,
        search: ctx.query.search,
        limit: ctx.query.limit,
      })
    })

    const status = Effect.fn("SessionHttpApi.status")(function* () {
      const statuses = yield* statusSvc.list()
      for (const sessionID of yield* sessionV2.active) statuses.set(sessionID, { type: "busy" })
      return Object.fromEntries(statuses)
    })

    const requireSession = Effect.fn("SessionHttpApi.requireSession")(function* (sessionID: SessionID) {
      return yield* SessionError.mapStorageNotFound(session.get(sessionID))
    })

    const requirePart = Effect.fn("SessionHttpApi.requirePart")(function* (input: {
      sessionID: SessionID
      messageID: MessageID
      partID: PartID
    }) {
      const part = yield* session.getPart(input)
      if (!part) return yield* notFound(`Part not found: ${input.partID}`)
      return part
    })

    const get = Effect.fn("SessionHttpApi.get")(function* (ctx: { params: { sessionID: SessionID } }) {
      return yield* requireSession(ctx.params.sessionID)
    })

    const children = Effect.fn("SessionHttpApi.children")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof ChildrenQuery.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* session.children(ctx.params.sessionID, { includeForkTranscript: ctx.query.includeForkTranscript })
    })

    const todo = Effect.fn("SessionHttpApi.todo")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* todoSvc.get(ctx.params.sessionID)
    })

    const diff = Effect.fn("SessionHttpApi.diff")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof DiffQuery.Type
    }) {
      return yield* summary.diff({ sessionID: ctx.params.sessionID, messageID: ctx.query.messageID })
    })

    const messages = Effect.fn("SessionHttpApi.messages")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof MessagesQuery.Type
    }) {
      if (ctx.query.before && ctx.query.limit === undefined) return yield* new HttpApiError.BadRequest({})
      if (ctx.query.before) {
        const before = ctx.query.before
        yield* Effect.try({
          try: () => MessageV2.cursor.decode(before),
          catch: () => new HttpApiError.BadRequest({}),
        })
      }
      yield* requireSession(ctx.params.sessionID)
      if (ctx.query.limit === undefined || ctx.query.limit === 0) {
        return yield* SessionError.mapStorageNotFound(session.messages({ sessionID: ctx.params.sessionID }))
      }

      const page = yield* SessionError.mapStorageNotFound(
        MessageV2.page({
          sessionID: ctx.params.sessionID,
          limit: ctx.query.limit,
          before: ctx.query.before,
        }),
      )
      if (!page.cursor) return page.items

      const request = yield* HttpServerRequest.HttpServerRequest
      // toURL() honors the Host + x-forwarded-proto headers, so the Link
      // header echoes the real origin instead of a hard-coded localhost.
      const url = Option.getOrElse(HttpServerRequest.toURL(request), () => new URL(request.url, "http://localhost"))
      url.searchParams.set("limit", ctx.query.limit.toString())
      url.searchParams.set("before", page.cursor)
      return HttpServerResponse.jsonUnsafe(page.items, {
        headers: {
          "Access-Control-Expose-Headers": "Link, X-Next-Cursor",
          Link: `<${url.toString()}>; rel="next"`,
          "X-Next-Cursor": page.cursor,
        },
      })
    })

    const message = Effect.fn("SessionHttpApi.message")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID }
    }) {
      return yield* SessionError.mapStorageNotFound(
        MessageV2.get({ sessionID: ctx.params.sessionID, messageID: ctx.params.messageID }),
      )
    })

    const create = Effect.fn("SessionHttpApi.create")(function* (ctx: { payload?: Session.CreateInput }) {
      const owner = process.env.STODEX_HOST_SESSION_ID
      const payload = ctx.payload
      const shared = payload?.metadata?.webSession === true && owner && !payload.parentID &&
        payload.metadata.staticWorkflow === undefined && payload.metadata.dynamicWorkflow === undefined
      if (shared) {
        const { SessionHost } = yield* Effect.promise(() => import("@/cli/session-host"))
        yield* Effect.promise(() => SessionHost.share(SessionV2.ID.make(owner)))
      }
      return yield* shareSvc.create(
        shared
          ? { ...payload, metadata: { ...payload.metadata, webHostSessionID: owner } }
          : payload,
      )
    })

    const createRaw = Effect.fn("SessionHttpApi.createRaw")(function* (ctx: {
      request: HttpServerRequest.HttpServerRequest
    }) {
      const body = yield* Effect.orDie(ctx.request.text)
      if (body.trim().length === 0) return yield* create({})

      const json = yield* tryParseJson(body)
      const decoded = yield* Schema.decodeUnknownEffect(Session.CreateInput)(json).pipe(
        Effect.mapError(() => new HttpApiError.BadRequest({})),
      )
      const payload = decoded
        ? {
            ...decoded,
            permission: decoded.permission ? [...decoded.permission] : undefined,
          }
        : decoded
      return yield* create({ payload })
    })

    const remove = Effect.fn("SessionHttpApi.remove")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* SessionError.mapStorageNotFound(session.remove(ctx.params.sessionID))
      return true
    })

    const update = Effect.fn("SessionHttpApi.update")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof UpdatePayload.Type
    }) {
      // Ordinary attachment confirms its effective mode and rules in the same
      // durable transaction. Other PATCH operations retain their full startup barrier.
      if ((ctx.payload.permissionMode === undefined && (!ctx.payload.turnRecap || ctx.payload.permission !== undefined)) || ctx.payload.title !== undefined ||
        ctx.payload.metadata !== undefined || ctx.payload.time !== undefined) {
        const directory = yield* InstanceState.directory
        yield* instances.load({ directory })
      }
      yield* requireSession(ctx.params.sessionID)
      const recap = ctx.payload.turnRecap
      if (recap) {
        yield* updateMetadata(database, durableEvents, ctx.params.sessionID, metadata => {
          const saved = metadata.turnRecaps
          return { ...metadata, turnRecaps: {
            ...(saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {}),
            [recap.messageID]: recap.text,
          } }
        })
      }
      if (ctx.payload.title !== undefined) {
        yield* session.setTitle({ sessionID: ctx.params.sessionID, title: ctx.payload.title })
      }
      if (ctx.payload.metadata !== undefined) {
        yield* session.setMetadata({ sessionID: ctx.params.sessionID, metadata: ctx.payload.metadata })
      }
      if (ctx.payload.permissionMode !== undefined) {
        // Mode changes must preserve metadata written concurrently by runtime
        // opening, Team initialization and fork preparation.
        yield* updateMetadata(
          database,
          durableEvents,
          ctx.params.sessionID,
          (metadata) => ({ ...metadata, permissionMode: ctx.payload.permissionMode }),
          { updated: Date.now() },
          ctx.payload.permission === undefined ? undefined : () => ctx.payload.permission!,
        )
      }
      if (ctx.payload.permissionMode === undefined && ctx.payload.permission !== undefined) {
        yield* session.setPermission({
          sessionID: ctx.params.sessionID,
          permission: ctx.payload.permission,
        })
      }
      if (ctx.payload.time?.archived !== undefined) {
        yield* session.setArchived({ sessionID: ctx.params.sessionID, time: ctx.payload.time.archived })
      }
      return yield* requireSession(ctx.params.sessionID)
    })

    const fork = Effect.fn("SessionHttpApi.fork")(function* (ctx: {
      params: { sessionID: SessionID }
      payload?: typeof ForkPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      // Foreground full-copy requests also serve native Web conversations. Their
      // durable messages do not live in the legacy message/part tables.
      const native = !ctx.payload?.messageID && (yield* database.db
        .select({ id: SessionMessageTable.id })
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, ctx.params.sessionID))
        .limit(1)
        .get()
        .pipe(Effect.orDie))
      if (native) {
        const source = yield* sessionV2.get(ctx.params.sessionID).pipe(
          Effect.catchTag("Session.NotFoundError", () => notFound(`Session not found: ${ctx.params.sessionID}`)),
        )
        const copied = yield* SessionCopy.copy({ source, id: ctx.payload?.id ?? SessionID.create() }, sessionV2).pipe(
          Effect.provideService(Database.Service, database),
          Effect.provideService(EventV2.Service, durableEvents),
          Effect.provideService(SessionStore.Service, store),
          Effect.provideService(Git.Service, git),
          Effect.catchTag("SessionCopy.Error", () => new HttpApiError.BadRequest({})),
          Effect.catchTag("Session.NotFoundError", (error) => notFound(`Session not found: ${error.sessionID}`)),
          Effect.catchTag("Session.MessageDecodeError", Effect.die),
        )
        return yield* requireSession(copied.id)
      }
      return yield* SessionError.mapStorageNotFound(
        session.fork({
          sessionID: ctx.params.sessionID,
          id: ctx.payload?.id,
          messageID: ctx.payload?.messageID,
        }),
      )
    })

    const forkRaw = Effect.fn("SessionHttpApi.forkRaw")(function* (ctx: {
      params: { sessionID: SessionID }
      request: HttpServerRequest.HttpServerRequest
    }) {
      const body = yield* Effect.orDie(ctx.request.text)
      if (body.trim().length === 0) return yield* fork({ params: ctx.params })

      const json = yield* tryParseJson(body)
      const payload = yield* Schema.decodeUnknownEffect(ForkPayload)(json).pipe(
        Effect.mapError(() => new HttpApiError.BadRequest({})),
      )
      return yield* fork({ params: ctx.params, payload })
    })

    const abort = Effect.fn("SessionHttpApi.abort")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* sessionV2.interrupt(ctx.params.sessionID)
      yield* promptSvc.cancel(ctx.params.sessionID)
      return true
    })

    const init = Effect.fn("SessionHttpApi.init")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof InitPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      yield* promptSvc
        .command({
          sessionID: ctx.params.sessionID,
          messageID: ctx.payload.messageID,
          model: `${ctx.payload.providerID}/${ctx.payload.modelID}`,
          command: Command.Default.INIT,
          arguments: "",
        })
        .pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
      return true
    })

    // share/unshare errors aren't all client-induced — storage and network
    // failures from SessionShare are real possibilities. Map to a typed 500
    // (matches the legacy route behavior which routed any failure through
    // ErrorMiddleware → NamedError.Unknown 500) instead of blanket-mapping
    // every failure to a 400 BadRequest.
    const share = Effect.fn("SessionHttpApi.share")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      yield* shareSvc.share(ctx.params.sessionID).pipe(Effect.mapError(() => new HttpApiError.InternalServerError({})))
      return yield* requireSession(ctx.params.sessionID)
    })

    const unshare = Effect.fn("SessionHttpApi.unshare")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      yield* shareSvc
        .unshare(ctx.params.sessionID)
        .pipe(Effect.mapError(() => new HttpApiError.InternalServerError({})))
      return yield* requireSession(ctx.params.sessionID)
    })

    const summarize = Effect.fn("SessionHttpApi.summarize")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof SummarizePayload.Type
    }) {
      yield* revertSvc
        .cleanup(yield* requireSession(ctx.params.sessionID))
        .pipe(Effect.provideService(SessionExecution.Service, execution))
      yield* sessionV2
        .compact({
          sessionID: SessionV2.ID.make(ctx.params.sessionID),
          model: {
            providerID: ctx.payload.providerID,
            id: ctx.payload.modelID,
          },
          reason: ctx.payload.auto ? "auto" : "manual",
        })
        .pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
      return true
    })

    const prompt = Effect.fn("SessionHttpApi.prompt")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof PromptPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      const message = yield* promptSvc
        .prompt({
          ...ctx.payload,
          sessionID: ctx.params.sessionID,
        })
        .pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
      return HttpServerResponse.stream(Stream.make(JSON.stringify(message)).pipe(Stream.encodeText), {
        contentType: "application/json",
      })
    })

    const promptAsync = Effect.fn("SessionHttpApi.promptAsync")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof PromptPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      yield* promptSvc.prompt({ ...ctx.payload, sessionID: ctx.params.sessionID }).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            yield* Effect.logError("prompt_async failed", { sessionID: ctx.params.sessionID, cause })
            yield* events.publish(Session.Event.Error, {
              sessionID: ctx.params.sessionID,
              error: new NamedError.Unknown({ message: Cause.pretty(cause) }).toObject(),
            })
          }),
        ),
        Effect.forkIn(scope, { startImmediately: true }),
      )
      return HttpApiSchema.NoContent.make()
    })

    const recordCommand = Effect.fn("SessionHttpApi.recordCommand")(function* (
      sessionID: SessionID,
      command: string,
      text: string,
      messageID?: MessageID,
    ) {
      const current = yield* sessionV2.get(SessionV2.ID.make(sessionID)).pipe(Effect.orDie)
      // Synthetic local output needs only the same compatibility fields as replay.
      // Resolving a provider here would make offline diagnostics depend on a model.
      const model = {
        providerID: current.model?.providerID ?? ProviderV2.ID.make("unknown"),
        modelID: current.model?.id ?? ModelV2.ID.make("unknown"),
      }
      return yield* SessionCommandV2.result(
        {
          sessionID,
          command,
          text,
          user: {
            id: messageID ?? MessageID.ascending(),
            sessionID,
            role: "user",
            agent: current.agent ?? "general",
            model,
            time: { created: Date.now() },
          },
        },
        { events, current: sessionV2 },
      ).pipe(Effect.tap(() => session.touch(sessionID)))
    })

    const command = Effect.fn("SessionHttpApi.command")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof CommandPayload.Type
    }) {
      const request = yield* HttpServerRequest.HttpServerRequest
      yield* requireSession(ctx.params.sessionID)
      const background = ctx.payload.runtime === "v2" && request.headers["x-stodex-background-dispatch"] === "true"
      const input = { ...ctx.payload, sessionID: ctx.params.sessionID }
      const local = parseWebLocalCommand(`/${ctx.payload.command} ${ctx.payload.arguments}`)
      if (ctx.payload.runtime === "v2" && local && local.name !== "goal") {
        const current = yield* sessionV2.get(SessionV2.ID.make(ctx.params.sessionID)).pipe(Effect.orDie)
        const output = yield* Effect.gen(function* () {
          if (local.name === "cost") {
            if (local.arguments) return "Usage: /cost"
            const legacy = yield* LegacySessionHistory.load(database.db, current.id).pipe(Effect.orDie)
            const native = yield* sessionV2.messages({ sessionID: current.id, order: "asc" }).pipe(Effect.orDie)
            return formatSessionCost([
              ...legacy.flatMap((message) => {
                if (message.info.role !== "assistant") return []
                if (message.parts.some((part) => part.type === "text" &&
                  (part.metadata?.localCommandOutput === true || part.metadata?.memoryCommandOutput === true))) return []
                return [{
                  providerID: message.info.providerID,
                  modelID: message.info.modelID,
                  cost: message.info.cost,
                  tokens: message.info.tokens,
                  time: message.info.time,
                }]
              }),
              ...native.flatMap((message) => message.type === "assistant" ? [{
                providerID: message.model.providerID,
                modelID: message.model.id,
                cost: message.cost,
                costKnown: message.costKnown,
                usageKnown: message.usageKnown,
                tokens: message.tokens,
                time: {
                  created: DateTime.toEpochMillis(message.time.created),
                  completed: message.time.completed ? DateTime.toEpochMillis(message.time.completed) : undefined,
                },
              }] : []),
            ], yield* session.get(ctx.params.sessionID).pipe(Effect.orDie))
          }
          if (local.name === "doctor") {
            const data = yield* runDoctor()
            const lines = [
              `Stodex ${data.version} (${data.installationType})`,
              `Installation: ${data.installationPath}`,
              `Invoked binary: ${data.invokedBinary}`,
              `Ripgrep: ${data.ripgrepStatus.working ? "working" : "unavailable"} (${data.ripgrepStatus.mode})`,
              ...data.multipleInstallations.map((item) => `${item.type}: ${item.path}`),
              ...data.warnings.map((item) => `${item.issue}\n${item.fix}`),
              ...data.environmentVariables.map((item) => `${item.name}: ${item.status}: ${item.message}`),
              ...data.pluginErrors.map((error) => `Plugin: ${error}`),
              ...data.agentParseErrors.map((item) => `Agent ${item.path}: ${item.error}`),
            ].join("\n")
            const fence = "`".repeat(Math.max(3, ...Array.from(lines.matchAll(/`+/g), (match) => match[0].length + 1)))
            return `${fence}text\n${lines}\n${fence}`
          }
          if (local.name === "reload-plugins") {
            yield* reloadConfiguredPlugins()
            return "Reloaded configured plugins and refreshed commands, skills, and agents"
          }
          if (local.name === "btw") {
            if (!local.arguments) return "Usage: /btw <your question>"
            return (
              (yield* sessionV2
                .sideQuestion({ sessionID: current.id, question: local.arguments })
                .pipe(Effect.orDie)) ?? "No response was returned for the side question."
            )
          }
          const skills = yield* SkillV2.Service
          const location = yield* Location.Service
          const paths = yield* Global.Service
          return formatSkills(yield* skills.list(), {
            home: paths.home,
            config: paths.config,
            worktree: location.project.directory,
          })
        }).pipe(Effect.provide(locations.get(current.location).pipe(Layer.orDie)))
        return yield* recordCommand(
          ctx.params.sessionID,
          [local.name, local.arguments].filter(Boolean).join(" "),
          output,
          ctx.payload.messageID,
        )
      }
      const execute = (commandEpoch?: number) =>
        promptSvc.command(
          { ...ctx.payload, sessionID: ctx.params.sessionID },
          ctx.payload.runtime === "v2"
            ? {
                model: (sessionID) => SessionCommandV2.model(sessionID, sessionV2, locations),
                prompt: (input) =>
                  SessionCommandV2.prompt(input, {
                    current: sessionV2,
                    interactive: request.headers["x-stodex-interactive"] === "true",
                    background: request.headers["x-stodex-background-dispatch"] === "true",
                    commandEpoch,
                  }),
                result: (input) =>
                  SessionCommandV2.result(input, { events, current: sessionV2 }).pipe(
                    Effect.tap(() => session.touch(input.sessionID)),
                  ),
                messages: (sessionID) =>
                  Effect.gen(function* () {
                    const id = SessionV2.ID.make(sessionID)
                    return [
                      ...(yield* LegacySessionHistory.load(database.db, id)),
                      ...SessionMessageCompat.messages(
                        yield* sessionV2.messages({ sessionID: id, order: "asc" }),
                        yield* sessionV2.get(id),
                      ),
                    ]
                  }).pipe(Effect.orDie),
                summary: (input) =>
                  Effect.gen(function* () {
                    yield* sessionV2.summarize(SessionV2.ID.make(input.sessionID))
                    const instance = yield* InstanceState.context
                    return {
                      success: true,
                      content: yield* Effect.promise(() => content({ instance, sessionID: input.sessionID })),
                    }
                  }).pipe(Effect.catch((error) => Effect.succeed({ success: false, error: String(error) }))),
              }
            : undefined,
        )
      if (background)
        return yield* backgroundCommand(input, request.headers["x-stodex-interactive"] === "true", execute).pipe(
          Effect.mapError((error) => new InvalidRequestError({ message: error.message })),
        )
      return yield* execute().pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
    })

    const sideQuestion = Effect.fn("SessionHttpApi.sideQuestion")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof SideQuestionPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* sessionV2
        .sideQuestion({
          sessionID: SessionV2.ID.make(ctx.params.sessionID),
          question: ctx.payload.question,
          maxOutputTokens: ctx.payload.maxOutputTokens,
        })
        .pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
    })

    const shell = Effect.fn("SessionHttpApi.shell")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof ShellPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* SessionError.mapBusy(promptSvc.shell({ ...ctx.payload, sessionID: ctx.params.sessionID }))
    })

    const revert = Effect.fn("SessionHttpApi.revert")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof RevertPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* revertSvc.revert({ sessionID: ctx.params.sessionID, ...ctx.payload }).pipe(
        Effect.provideService(SessionExecution.Service, execution),
        Effect.catchTag("SessionBusyError", (error) => SessionError.mapBusy(Effect.fail(error))),
        Effect.catchTag("Snapshot.RestoreError", (error) => Effect.fail(new UnknownError({ message: error.message }))),
      )
    })

    const unrevert = Effect.fn("SessionHttpApi.unrevert")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* revertSvc.unrevert({ sessionID: ctx.params.sessionID }).pipe(
        Effect.provideService(SessionExecution.Service, execution),
        Effect.catchTag("SessionBusyError", (error) => SessionError.mapBusy(Effect.fail(error))),
        Effect.catchTag("Snapshot.RestoreError", (error) => Effect.fail(new UnknownError({ message: error.message }))),
      )
    })

    const permissionRespond = Effect.fn("SessionHttpApi.permissionRespond")(function* (ctx: {
      params: { sessionID: SessionID; permissionID: PermissionV1.ID }
      payload: typeof PermissionResponsePayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      yield* permissionSvc
        .reply({ requestID: ctx.params.permissionID, reply: ctx.payload.response }, { sessionID: ctx.params.sessionID })
        .pipe(
          Effect.catchTag("Permission.NotFoundError", (error) =>
            Effect.fail(
              new PermissionNotFoundError({
                requestID: String(error.requestID),
                message: `Permission request not found: ${error.requestID}`,
              }),
            ),
          ),
        )
      return true
    })

    const deleteMessage = Effect.fn("SessionHttpApi.deleteMessage")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID }
    }) {
      yield* requireSession(ctx.params.sessionID)
      yield* SessionError.mapBusy(runState.assertNotBusy(ctx.params.sessionID))
      yield* session.removeMessage(ctx.params)
      return true
    })

    const deletePart = Effect.fn("SessionHttpApi.deletePart")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID; partID: PartID }
    }) {
      yield* requireSession(ctx.params.sessionID)
      yield* requirePart(ctx.params)
      yield* session.removePart(ctx.params)
      return true
    })

    const updatePart = Effect.fn("SessionHttpApi.updatePart")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID; partID: PartID }
      payload: typeof SessionV1.Part.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      const payload = ctx.payload as SessionV1.Part
      if (
        payload.id !== ctx.params.partID ||
        payload.messageID !== ctx.params.messageID ||
        payload.sessionID !== ctx.params.sessionID
      ) {
        return yield* new HttpApiError.BadRequest({})
      }
      yield* requirePart(ctx.params)
      return yield* session.updatePart(payload)
    })

    return handlers
      .handle("list", list)
      .handle("recentActivity", () => session.recentActivity())
      .handle("usage", (ctx) => session.usage(ctx.payload.sessionIDs, ctx.payload.mode))
      .handle("status", status)
      .handle("get", get)
      .handle("children", children)
      .handle("todo", todo)
      .handle("diff", diff)
      .handle("promptIndex", (ctx) => Effect.gen(function* () {
        const info = yield* requireSession(ctx.params.sessionID)
        return yield* readPromptIndex(database.db, info, ctx.query.messageID)
      }))
      .handle("messages", messages)
      .handle("message", message)
      .handleRaw("create", createRaw)
      .handle("remove", remove)
      .handle("update", update)
      .handleRaw("fork", forkRaw)
      .handle("abort", abort)
      .handle("init", init)
      .handle("share", share)
      .handle("unshare", unshare)
      .handle("summarize", summarize)
      .handle("prompt", prompt)
      .handle("promptAsync", promptAsync)
      .handle("command", command)
      .handle("goal", (ctx) =>
        requireSession(ctx.params.sessionID).pipe(Effect.andThen(goals.get(SessionV2.ID.make(ctx.params.sessionID)))),
      )
      .handle("goalCommand", (ctx) =>
        Effect.gen(function* () {
          yield* requireSession(ctx.params.sessionID)
          const result = yield* goals.command(SessionV2.ID.make(ctx.params.sessionID), ctx.payload)
          if (ctx.payload.recordCommand && !result.needsConfirmation)
            yield* recordCommand(
              ctx.params.sessionID,
              ["goal", ctx.payload.arguments.trim()].filter(Boolean).join(" "),
              result.message,
            )
          return result
        }),
      )
      .handle("sideQuestion", sideQuestion)
      .handle("shell", shell)
      .handle("revert", revert)
      .handle("unrevert", unrevert)
      .handle("permissionRespond", permissionRespond)
      .handle("deleteMessage", deleteMessage)
      .handle("deletePart", deletePart)
      .handle("updatePart", updatePart)
  }),
)
