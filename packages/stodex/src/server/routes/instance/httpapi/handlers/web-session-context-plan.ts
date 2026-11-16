import path from "node:path"
import { realpath, stat, rename, unlink } from "node:fs/promises"
import { Effect, Layer } from "effect"
import { Database } from "@stodex-ai/core/database/database"
import { sql } from "drizzle-orm"
import { HttpServerRequest } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { InstanceState } from "@/effect/instance-state"
import { MCP } from "@/mcp"
import { Provider } from "@/provider/provider"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"
import { SessionMessageCompat } from "@/session/message-compat"
import { ToolRegistry } from "@/tool/registry"
import { ToolJsonSchema } from "@/tool/json-schema"
import { Global } from "@stodex-ai/core/global"
import { Location } from "@stodex-ai/core/location"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { SessionV2 } from "@stodex-ai/core/session"
import { SkillV2 } from "@stodex-ai/core/skill"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { ModelV2 } from "@stodex-ai/core/model"
import { KeyedMutex } from "@stodex-ai/core/effect/keyed-mutex"
import { analyzeContext } from "@stodex-ai/core/session/context-analysis"
import { buildMemoryPanelData } from "@stodex-ai/core/memory/panel-data"
import { ConflictError } from "@stodex-ai/protocol/errors"
import { InstanceHttpApi } from "../runtime-api"
import { ContextReportQuery, SessionPlanSave, UsageFact, WebSessionReadError } from "../groups/web-session-context-plan"

const saves = KeyedMutex.makeUnsafe<string>()
const failure = (error: unknown) =>
  new WebSessionReadError({ message: error instanceof Error ? error.message : String(error) })

export const webSessionContextPlanHandlers = HttpApiBuilder.group(InstanceHttpApi, "webSession", (handlers) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const native = yield* SessionV2.Service
    const config = yield* Config.Service
    const providers = yield* Provider.Service
    const agents = yield* Agent.Service
    const registry = yield* ToolRegistry.Service
    const mcp = yield* MCP.Service
    const locations = yield* LocationServiceMap.Service
    const global = yield* Global.Service
    const database = yield* Database.Service

    const requireSession = Effect.fn("WebSession.requireSession")(function* (sessionID: SessionID) {
      const instance = yield* InstanceState.context
      const session = yield* sessions.get(sessionID).pipe(Effect.mapError(failure))
      // Routing may already adopt the session's directory; keep the caller's
      // explicit directory as the ownership boundary.
      const request = yield* HttpServerRequest.HttpServerRequest
      const query = new URL(request.url, "http://localhost").searchParams.get("directory")
      const header = request.headers["x-stodex-directory"]
      const directory =
        query ||
        (header
          ? yield* Effect.try({ try: () => decodeURIComponent(header), catch: () => header }).pipe(
              Effect.orElseSucceed(() => header),
            )
          : instance.directory)
      const normalized = (value: string) =>
        process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value)
      if (normalized(session.directory) !== normalized(directory))
        return yield* new WebSessionReadError({ message: "Session does not belong to the selected working directory" })
      return session
    })

    const context = Effect.fn("WebSession.context")(function* (ctx: { query: typeof ContextReportQuery.Type }) {
      const instance = yield* InstanceState.context
      const current = ctx.query.sessionID ? yield* requireSession(ctx.query.sessionID) : undefined
      const all = yield* providers.list()
      const fallback =
        ctx.query.providerID && ctx.query.modelID
          ? { providerID: ctx.query.providerID, modelID: ctx.query.modelID }
          : yield* providers.defaultModel().pipe(Effect.catch(() => Effect.succeed(undefined)))
      const selected = current?.model ? { providerID: current.model.providerID, modelID: current.model.id } : fallback
      const model = selected
        ? all[ProviderV2.ID.make(selected.providerID)]?.models[ModelV2.ID.make(selected.modelID)]
        : undefined
      const [projectConfig, globalConfig, agentList] = yield* Effect.all(
        [config.get(), config.getGlobal(), agents.list()],
        { concurrency: "unbounded" },
      )
      const memory = yield* Effect.tryPromise({
        try: () =>
          buildMemoryPanelData({
            paths: {
              home: global.home,
              config: global.config,
              directory: instance.directory,
              worktree: instance.worktree,
            },
            canonicalProjectRoot: instance.project.worktree,
            projectConfig,
            globalConfig,
            agents: agentList,
          }),
        catch: failure,
      })
      const skills = yield* Effect.gen(function* () {
        const service = yield* SkillV2.Service
        return yield* service.list()
      }).pipe(
        Effect.provide(
          locations.get(Location.Ref.make({ directory: AbsolutePath.make(instance.directory) })).pipe(Layer.orDie),
        ),
      )
      const request = current
        ? yield* native.contextRequest(SessionV2.ID.make(current.id)).pipe(Effect.mapError(failure))
        : undefined
      const info = current ? yield* native.get(SessionV2.ID.make(current.id)).pipe(Effect.mapError(failure)) : undefined
      const messages = info
        ? SessionMessageCompat.messages(yield* native.context(info.id).pipe(Effect.mapError(failure)), info, {
            display: true,
          })
        : []
      const effective =
        model ??
        (request
          ? all[ProviderV2.ID.make(request.model.providerID)]?.models[ModelV2.ID.make(request.model.modelID)]
          : undefined)
      const tools =
        model && selected
          ? yield* Effect.gen(function* () {
              const agent = yield* agents.defaultInfo()
              const [list, remote] = yield* Effect.all(
                [
                  registry.tools({
                    providerID: ProviderV2.ID.make(selected.providerID),
                    modelID: ModelV2.ID.make(selected.modelID),
                    agent,
                  }),
                  mcp.tools(),
                ],
                { concurrency: "unbounded" },
              )
              return [
                ...list.map((item) => ({
                  id: item.id,
                  description: item.description,
                  parameters: ToolJsonSchema.fromTool(item),
                })),
                ...Object.entries(remote).map(([id, item]) => ({
                  id,
                  description: item.def.description ?? "",
                  parameters: {
                    ...item.def.inputSchema,
                    type: "object",
                    properties: item.def.inputSchema.properties ?? {},
                    additionalProperties: false,
                  },
                  server: item.server,
                })),
              ]
            })
          : []
      return yield* Effect.tryPromise({
        try: () =>
          analyzeContext({
            messages,
            request,
            model: effective,
            modelName: effective?.name ?? request?.model.modelID ?? "No model",
            modelID: effective?.id ?? request?.model.modelID,
            agents: agentList,
            memoryFiles: memory.files,
            skills,
            tools,
            paths: memory.paths,
            compaction: projectConfig.compaction,
            terminalWidth: 80,
          }),
        catch: failure,
      })
    }, Effect.mapError(failure))

    const planPath = Effect.fn("WebSession.planPath")(function* (sessionID: SessionID) {
      const session = yield* requireSession(sessionID)
      if (!session.slug || /[/\\\0]/.test(session.slug) || !Number.isFinite(session.time.created))
        return yield* new WebSessionReadError({ message: "Session has an invalid plan identity" })
      return path.join(global.plans, `${session.time.created}-${session.slug}.md`)
    })
    const readPlan = (file: string) =>
      Effect.tryPromise({
        try: async () => {
          if (!(await Bun.file(file).exists())) return { path: file, exists: false, content: "" }
          const [root, resolved] = await Promise.all([realpath(global.plans), realpath(file)])
          const normalized = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value)
          if (
            normalized(path.dirname(resolved)) !== normalized(root) ||
            normalized(path.basename(resolved)) !== normalized(path.basename(file))
          )
            throw new Error("Plan path resolves outside this session's plan file")
          const bytes = new Uint8Array(await Bun.file(resolved).arrayBuffer())
          if (bytes.includes(0)) throw new Error("The plan is not a text file")
          return {
            path: file,
            exists: true,
            content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
          }
        },
        catch: failure,
      })
    const plan = Effect.fn("WebSession.plan")(function* (ctx: { params: { sessionID: SessionID } }) {
      return yield* readPlan(yield* planPath(ctx.params.sessionID))
    })
    const savePlan = Effect.fn("WebSession.savePlan")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof SessionPlanSave.Type
    }) {
      const file = yield* planPath(ctx.params.sessionID)
      return yield* saves.withLock(process.platform === "win32" ? file.toLowerCase() : file)(
        Effect.gen(function* () {
          const current = yield* readPlan(file)
          if (!current.exists) return yield* new WebSessionReadError({ message: "No plan written yet" })
          if (current.content !== ctx.payload.expectedContent)
            return yield* new ConflictError({ message: "Plan changed on disk. Your edits have not been saved." })
          if (ctx.payload.content.includes("\0") || !ctx.payload.content.isWellFormed())
            return yield* new WebSessionReadError({ message: "The plan must contain UTF-8 text" })
          const temporary = `${file}.stodex-save-${crypto.randomUUID()}`
          yield* Effect.tryPromise({
            try: async () => {
              const permissions = await stat(file)
              await Bun.write(temporary, ctx.payload.content, { mode: permissions.mode & 0o777 })
              await rename(temporary, file)
            },
            catch: failure,
          }).pipe(Effect.ensuring(Effect.promise(() => unlink(temporary).catch(() => undefined))))
          return { path: file, exists: true, content: ctx.payload.content }
        }),
      )
    })
    return handlers
      .handle("context", context)
      .handle("plan", plan)
      .handle("savePlan", savePlan)
      .handle("usageFacts", () =>
        database.db
          .all<typeof UsageFact.Type>(
            sql`
        with facts as (
          select m.session_id as sessionID, coalesce(json_extract(m.data,'$.time.created'),m.time_created) as created,
            case when m.type in ('user','shell') or (m.type='synthetic' and json_extract(m.data,'$.metadata.displayRole')='user') then 'user' else 'assistant' end as role,
            coalesce(json_extract(m.data,'$.model.id'),json_extract(s.model,'$.id'),'unknown') as model,
            case when m.type='assistant' and json_extract(m.data,'$.usageKnown') is not 0 then json_extract(m.data,'$.tokens') end as tokens,
            case when m.type='assistant' and json_extract(m.data,'$.costKnown') is not 0 then json_extract(m.data,'$.cost') end as cost,
            case when m.type='assistant' then (select count(*) from json_each(m.data,'$.content') p where json_extract(p.value,'$.type')='tool') else 0 end as tools
          from session_message m join session s on s.id=m.session_id
          where s.parent_id is null and m.type in ('assistant','user','shell','synthetic','compaction')
            and not (m.type='user' and instr(m.id,'msg_workflow_notification_')=1
              and json_extract(m.data,'$.metadata.workflowNotification') is 1
              and json_extract(m.data,'$.metadata.taskNotification') is 1
              and json_extract(m.data,'$.metadata.workflowInteractionNotification') is 1
              and json_extract(m.data,'$.metadata.origin.kind') is 'task-notification')
          union all
          select m.session_id,coalesce(json_extract(m.data,'$.time.created'),m.time_created),
            json_extract(m.data,'$.role'),coalesce(json_extract(m.data,'$.modelID'),'unknown'),
            case when json_extract(m.data,'$.usageKnown') is not 0 then json_extract(m.data,'$.tokens') end,
            case when json_extract(m.data,'$.costKnown') is not 0 then json_extract(m.data,'$.cost') end,
            (select count(*) from part p where p.message_id=m.id and json_extract(p.data,'$.type')='tool')
          from message m join session s on s.id=m.session_id where s.parent_id is null
            and not exists (select 1 from session_message native where native.id=m.id and native.session_id=m.session_id)
        )
        select sessionID,created,role,model,tools,coalesce(cost,0) as cost,
          coalesce(json_extract(tokens,'$.input'),0) as input, coalesce(json_extract(tokens,'$.output'),0) as output,
          coalesce(json_extract(tokens,'$.cache.read'),0) as cacheRead, coalesce(json_extract(tokens,'$.cache.write'),0) as cacheWrite from facts
      `,
          )
          .pipe(Effect.mapError(failure)),
      )
  }),
)
