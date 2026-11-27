import { Config as EffectConfig, Context, Deferred, Effect, Layer, Option } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { HttpMiddleware, HttpRouter, HttpServer } from "effect/unstable/http"
import * as Socket from "effect/unstable/socket/Socket"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { EffectFlock } from "@stodex-ai/core/util/effect-flock"
import { Global } from "@stodex-ai/core/global"
import { LayerNodeFileSystem } from "@stodex-ai/core/effect/app-node-filesystem"
import * as Observability from "@stodex-ai/core/observability"
import { Account } from "@/account/account"
import { Agent } from "@/agent/agent"
import { Auth } from "@/auth"
import { BackgroundJob } from "@/background/job"
import { Command } from "@/command"
import { Config } from "@/config/config"
import { Workspace } from "@/control-plane/workspace"
import { Env } from "@/env"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Format } from "@/format"
import { Git } from "@/git"
import { node } from "@stodex-ai/core/git"
import { Installation } from "@/installation"
import { LSP } from "@/lsp/lsp"
import { MCP } from "@/mcp"
import { MCPInstructionsAdapter } from "@/mcp/instructions-adapter"
import { McpAuth } from "@/mcp/auth"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { PluginPtyEnvironment } from "@/plugin/pty-environment"
import { InstanceStore } from "@/project/instance-store"
import { Project } from "@/project/project"
import { Vcs } from "@/project/vcs"
import { ProviderAuth } from "@/provider/auth"
import { Provider } from "@/provider/provider"
import { Question } from "@/question"
import { SessionCompaction } from "@/session/compaction"
import { Instruction } from "@/session/instruction"
import { LLM } from "@/session/llm"
import { SessionProcessor } from "@/session/processor"
import { SessionPrompt } from "@/session/prompt"
import { SessionRevert } from "@/session/revert"
import { SessionRunState } from "@/session/run-state"
import { Session } from "@/session/session"
import { AgentViewActivity } from "@/session/agent-view-activity"
import { AgentViewCommand } from "@/session/agent-view-command"
import { SessionStatus } from "@/session/status"
import { SessionSummary } from "@/session/summary"
import { Todo } from "@/session/todo"
import { SessionShare } from "@/share/session"
import { ShareNext } from "@/share/share-next"
import { Skill } from "@/skill"
import { Discovery } from "@/skill/discovery"
import { Snapshot } from "@/snapshot"
import { Storage } from "@/storage/storage"
import { ToolRegistry } from "@/tool/registry"
import { workflowDefinition } from "@/tool/workflow"
import { CoordinatorReactor } from "@/tool/coordinator-reactor"
import { Truncate } from "@/tool/truncate"
import { Worktree } from "@/worktree"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { MoveSession } from "@stodex-ai/core/control-plane/move-session"
import { Database } from "@stodex-ai/core/database/database"
import { SessionStore } from "@stodex-ai/core/session/store"
import type { SessionID } from "@stodex-ai/schema/session-id"
import { Location } from "@stodex-ai/core/location"
import { SessionRunner } from "@stodex-ai/core/session/runner"
import { Flag } from "@stodex-ai/core/flag/flag"
import { AppNodeBuilderV1 } from "@/effect/app-node-builder-v1"
import { SessionGoal } from "@stodex-ai/core/session/goal"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { makeGlobalNode } from "@stodex-ai/core/effect/app-node"
import { httpClient } from "@stodex-ai/core/effect/app-node-platform"
import { EventV2 } from "@stodex-ai/core/event"
import { Npm } from "@stodex-ai/core/npm"
import { ModelsDev } from "@stodex-ai/core/models-dev"
import { ModelDiscovery } from "@stodex-ai/core/model-discovery"
import { AppProcess } from "@stodex-ai/core/process"
import { PermissionSaved } from "@stodex-ai/core/permission/saved"
import { ProjectV2 } from "@stodex-ai/core/project"
import { ProjectCopy } from "@stodex-ai/core/project/copy"
import { TeamStore } from "@stodex-ai/core/team-store"
import { PtyTicket } from "@stodex-ai/core/pty/ticket"
import { Ripgrep } from "@stodex-ai/core/ripgrep"
import { SessionProjector } from "@stodex-ai/core/session/projector"
import { SessionV2 } from "@stodex-ai/core/session"
import { AgentView } from "@stodex-ai/core/session/agent-view"
import { AgentHost } from "@stodex-ai/core/session/agent-host"
import { CrossSession } from "@stodex-ai/core/session/cross-session"
import { SessionHost } from "@/cli/session-host"
import { SessionHostTransport } from "@/cli/session-host-transport"
import { SessionExecution } from "@stodex-ai/core/session/execution"
import * as SessionExecutionLocal from "@stodex-ai/core/session/execution/local"
import { lazy } from "@/util/lazy"
import { CorsConfig, isAllowedCorsOrigin, type CorsOptions } from "@stodex-ai/server/cors"
import { serveUIEffect } from "@/server/shared/ui"
import { ServerAuth } from "@/server/auth"
import { InstanceHttpApi, RootHttpApi } from "./runtime-api"
import { Api } from "@stodex-ai/server/api"
import {
  authorizationLayer,
  authorizationRouterMiddleware,
  uiAuthorizationRouterMiddleware,
  ptyConnectAuthorizationLayer,
  serverAuthorizationLayer,
} from "./middleware/authorization"
import { EventApi } from "./groups/event"
import { PtyConnectApi } from "./groups/pty"
import { eventHandlers } from "./handlers/event"
import { configHandlers } from "./handlers/config"
import { coordinatorHandlers } from "./handlers/coordinator"
import { dynamicWorkflowHandlers } from "./handlers/dynamic-workflow"
import { controlHandlers } from "./handlers/control"
import { controlPlaneHandlers } from "./handlers/control-plane"
import { experimentalHandlers } from "./handlers/experimental"
import { fileHandlers } from "./handlers/file"
import { globalHandlers } from "./handlers/global"
import { nativeHandlers } from "./handlers/native"
import { webConnectionHandlers } from "./handlers/web-connection"
import { NativeDirectoryPicker } from "@/server/native-directory-picker"
import { NativeFileActions } from "@/server/native-file-actions"
import { instanceHandlers } from "./handlers/instance"
import { mcpHandlers } from "./handlers/mcp"
import { pluginHandlers } from "./handlers/plugins"
import { permissionHandlers } from "./handlers/permission"
import { projectHandlers } from "./handlers/project"
import { projectCopyHandlers } from "./handlers/project-copy"
import { providerHandlers } from "./handlers/provider"
import { ptyConnectHandlers, ptyHandlers } from "./handlers/pty"
import { questionHandlers } from "./handlers/question"
import { sessionHandlers } from "./handlers/session"
import { syncHandlers } from "./handlers/sync"
import { tuiHandlers } from "./handlers/tui"
import { teamHandlers } from "./handlers/team"
import { handlers } from "@stodex-ai/server/handlers"
import { LocationServiceMap, buildLocationServiceMap, type HostServices } from "@stodex-ai/core/location-service-layer"
import { layer as locationLayer } from "@stodex-ai/server/location"
import { sessionLocationLayer } from "@stodex-ai/server/middleware/session-location"
import { PtyEnvironment } from "@stodex-ai/server/pty-environment"
import { schemaErrorLayer as v2SchemaErrorLayer } from "@stodex-ai/server/middleware/schema-error"
import { workspaceHandlers } from "./handlers/workspace"
import { webInsightsHandlers } from "./handlers/web-insights"
import { webSessionContextPlanHandlers } from "./handlers/web-session-context-plan"
import { webMemoryHandlers } from "./handlers/web-memory"
import { workbenchHandlers, workbenchPreviewHandlers } from "./handlers/workbench"
import { webHooksHandlers } from "./handlers/web-hooks"
import { instanceContextLayer } from "./middleware/instance-context"
import { workspaceRoutingLayer } from "./middleware/workspace-routing"
import { disposeMiddleware } from "./lifecycle"
import { memoMap } from "@stodex-ai/core/effect/memo-map"
import { registerDisposer } from "@/effect/instance-registry"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { compressionLayer } from "./middleware/compression"
import { corsVaryFix } from "./middleware/cors-vary"
import { errorLayer } from "./middleware/error"
import { fenceLayer } from "./middleware/fence"
import { schemaErrorLayer } from "./middleware/schema-error"

export const context = Context.makeUnsafe<unknown>(new Map())

const cors = (corsOptions?: CorsOptions) =>
  HttpRouter.middleware(
    HttpMiddleware.cors({
      allowedOrigins: (origin) => isAllowedCorsOrigin(origin, corsOptions),
      maxAge: 86_400,
    }),
    { global: true },
  )

// Route tree:
// - rootApiRoutes: typed /global/* and control routes; auth is declared by RootHttpApi.
// - eventApiRoutes: typed SSE route with instance routing context and its existing API contract.
// - ptyConnectApiRoutes: typed WebSocket upgrade route with ticket-aware auth.
// - instanceApiRoutes: remaining typed instance routes.
// - uiRoute: raw catch-all fallback; auth is router middleware so public static assets can bypass it.
const authOnlyRouterLayer = authorizationRouterMiddleware.layer.pipe(Layer.provide(ServerAuth.Config.layer))
const httpApiAuthLayer = authorizationLayer.pipe(Layer.provide(ServerAuth.Config.layer))
const ptyConnectHttpApiAuthLayer = ptyConnectAuthorizationLayer.pipe(Layer.provide(ServerAuth.Config.layer))
const serverHttpApiAuthLayer = serverAuthorizationLayer.pipe(Layer.provide(ServerAuth.Config.layer))
const workspaceRoutingLive = workspaceRoutingLayer.pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))
const rootApiRoutes = HttpApiBuilder.layer(RootHttpApi).pipe(
  Layer.provide([controlHandlers, controlPlaneHandlers, globalHandlers, nativeHandlers, webConnectionHandlers]),
  Layer.provide(NativeDirectoryPicker.layer),
  Layer.provide(NativeFileActions.layer),
  Layer.provide(schemaErrorLayer),
  Layer.provide(httpApiAuthLayer),
)
const eventApiRoutes = HttpApiBuilder.layer(EventApi).pipe(
  Layer.provide(eventHandlers),
  Layer.provide([httpApiAuthLayer, workspaceRoutingLive, instanceContextLayer]),
)
const ptyConnectApiRoutes = HttpApiBuilder.layer(PtyConnectApi).pipe(
  Layer.provide(ptyConnectHandlers),
  Layer.provide([ptyConnectHttpApiAuthLayer, workspaceRoutingLive, instanceContextLayer]),
)
const instanceApiRoutes = HttpApiBuilder.layer(InstanceHttpApi).pipe(
  Layer.provide([
    configHandlers,
    coordinatorHandlers,
    dynamicWorkflowHandlers,
    // HttpServer.layerServices supplies a no-op filesystem; transcript metadata needs real file stats.
    experimentalHandlers.pipe(Layer.provide(LayerNode.compile(LayerNodeFileSystem.filesystem))),
    fileHandlers,
    instanceHandlers,
    mcpHandlers,
    pluginHandlers,
    webInsightsHandlers,
    webSessionContextPlanHandlers,
    webMemoryHandlers,
    workbenchHandlers,
    workbenchPreviewHandlers,
    webHooksHandlers,
    projectHandlers,
    projectCopyHandlers,
    ptyHandlers,
    questionHandlers,
    permissionHandlers,
    providerHandlers,
    sessionHandlers,
    syncHandlers,
    tuiHandlers,
    teamHandlers,
    workspaceHandlers,
  ]),
)

const instanceRoutes = instanceApiRoutes.pipe(
  Layer.provide([httpApiAuthLayer, workspaceRoutingLive, instanceContextLayer, schemaErrorLayer]),
)
const serverRoutes = HttpApiBuilder.layer(Api).pipe(
  Layer.provide(handlers),
  Layer.provide(PluginPtyEnvironment.layer),
  Layer.provide([serverHttpApiAuthLayer, v2SchemaErrorLayer]),
)

const docRoute = HttpRouter.use((router) =>
  router.add("GET", "/doc", () => Effect.promise(async () => {
    const { docResponse } = await import("./public")
    return docResponse()
  })),
).pipe(Layer.provide(authOnlyRouterLayer))

const uiRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const flags = yield* RuntimeFlags.Service
    yield* router.add("*", "/*", (request) =>
      serveUIEffect(request, { fs, disableEmbeddedWebUi: flags.disableEmbeddedWebUi }),
    )
  }),
).pipe(Layer.provide(uiAuthorizationRouterMiddleware.layer.pipe(Layer.provide(ServerAuth.Config.layer))))

type RouteRequirements =
  | HttpRouter.HttpRouter
  | HttpRouter.Request<"Error", unknown>
  | HttpRouter.Request<"GlobalError", unknown>
  | HttpRouter.Request<"Requires", unknown>
  | HttpRouter.Request<"GlobalRequires", never>

const app = LayerNode.group([
  LocationServiceMap.node,
  Npm.node,
  ModelsDev.node,
  ModelDiscovery.node,
  AppProcess.node,
  FSUtil.node,
  EffectFlock.node,
  Global.node,
  Database.node,
  SessionStore.node,
  Auth.node,
  Account.node,
  Config.node,
  Env.node,
  Git.node,
  // The native full-copy adapter uses Core Git, alongside the legacy Git facade.
  node,
  Ripgrep.node,
  Storage.node,
  Snapshot.node,
  Plugin.node,
  Provider.node,
  ProviderAuth.node,
  Agent.node,
  Skill.node,
  Discovery.node,
  Question.node,
  Permission.node,
  PermissionSaved.node,
  Todo.node,
  Session.node,
  SessionProjector.node,
  SessionStatus.node,
  BackgroundJob.node,
  BackgroundJob.existingNode,
  RuntimeFlags.node,
  EventV2Bridge.node,
  SessionRunState.node,
  SessionProcessor.node,
  SessionCompaction.node,
  SessionRevert.node,
  SessionSummary.node,
  SessionPrompt.node,
  Instruction.node,
  LLM.node,
  LSP.node,
  MCP.node,
  McpAuth.node,
  Command.node,
  Truncate.node,
  ToolRegistry.node,
  CoordinatorReactor.node,
  Format.node,
  Project.node,
  Vcs.node,
  Workspace.node,
  Worktree.node,
  Installation.node,
  ShareNext.node,
  SessionShare.node,
  InstanceStore.node,
  httpClient,
  EventV2.node,
  ProjectV2.node,
  ProjectCopy.node,
  TeamStore.node,
  PtyTicket.node,
])

export type SessionStartup = {
  sessionID: SessionID
  directory: string
  // Resolve only after this listener is serving. Explicit workspaces still need
  // the normal authenticated routing path, including any remote adapter.
  listening: Promise<(signal: AbortSignal) => Promise<boolean | undefined>>
}

export function createRoutes(
  corsOptions?: CorsOptions,
  sessionStartup?: SessionStartup,
): Layer.Layer<never, EffectConfig.ConfigError, RouteRequirements> {
  return Layer.unwrap(
    Effect.gen(function* () {
      const owners = yield* Deferred.make<Context.Context<SessionExecution.Service | CrossSession.Service>>()
      const hostServices = yield* Deferred.make<HostServices>()
      // Legacy adapters and V2 routes must resolve the same Location owner. The
      // adapters are bound once their process-global services have been built.
      const locationServiceMapV2 = buildLocationServiceMap(
        [
          [
            SessionExecution.node,
            makeGlobalNode({
              service: SessionExecution.Service,
              layer: Layer.effect(
                SessionExecution.Service,
                Deferred.await(owners).pipe(Effect.map((context) => Context.get(context, SessionExecution.Service))),
              ),
              deps: [],
            }),
          ],
          [
            CrossSession.node,
            makeGlobalNode({
              service: CrossSession.Service,
              layer: Layer.effect(
                CrossSession.Service,
                Deferred.await(owners).pipe(Effect.map((context) => Context.get(context, CrossSession.Service))),
              ),
              deps: [],
            }),
          ],
        ],
        [],
        Deferred.await(hostServices),
      )
      return Layer.unwrap(
        Effect.gen(function* () {
          const mcp = yield* MCP.Service
          const project = yield* Project.Service
          const instances = yield* InstanceStore.Service
          const worktree = yield* Worktree.Service
          const background = yield* BackgroundJob.Service
          const existingJobs = yield* BackgroundJob.ExistingJobs
          const registry = yield* ToolRegistry.Service
          const legacySessions = yield* Session.Service
          const events = yield* EventV2Bridge.Service
          const flags = yield* RuntimeFlags.Service
          const workflow = workflowDefinition({ sessions: legacySessions, events, client: flags.client })
          const prompts = yield* SessionPrompt.Service
          const locations = yield* LocationServiceMap.Service
          const context = yield* Effect.context<LayerNode.Output<typeof app>>()
          const unregister = registerDisposer((directory) =>
            Effect.runPromise(locations.invalidate({ directory: AbsolutePath.make(directory) })),
          )
          yield* Effect.addFinalizer(() => Effect.sync(unregister))
          // Location tools capture the same process-global owners as SessionV2.
          // The map is created before those owners; no Location is loaded until routes are ready.
          yield* Deferred.succeed(
            hostServices,
            {
              ...MCPInstructionsAdapter.services({
                // Legacy nodes are not Location-tagged. Bind their existing owners
                // before hoisting so fresh Location graphs cannot recreate them.
                globals: app.dependencies.flatMap((node) => {
                  // Legacy BackgroundJob deliberately shares the service key, but
                  // needs InstanceRef. Core owns a separate process-wide registry.
                  // Binding this adapter by name would replace the runner's owner.
                  if (node === BackgroundJob.node) return []
                  if (!node.service) return []
                  const service = Context.getOption(context, node.service)
                  return Option.isSome(service) ? [[node, Layer.succeed(node.service, service.value)] as const] : []
                }),
                mcp,
                project,
                worktree,
                background,
                staticWorkflow: {
                  task: () => registry.named().pipe(Effect.map((tools) => tools.task)),
                  prompts,
                },
                workflow: () => Effect.succeed({ id: "workflow", ...workflow }),
              }),
              resolveLocation: (ref) =>
                ref.workspaceID === undefined
                  ? instances.takeStartupPlacement(ref.directory)
                  : Effect.succeed(undefined),
            },
          )
          if (sessionStartup) {
            const sessions = yield* SessionStore.Service
            yield* Effect.gen(function* () {
              const routed = yield* Effect.promise(() => sessionStartup.listening)
              const workspace = Flag.STODEX_WORKSPACE_ID
              const session = workspace ? undefined : yield* sessions.get(sessionStartup.sessionID)
              if (workspace || session?.location.workspaceID) {
                if (!(yield* Effect.promise(routed))) return
                yield* Effect.promise(() => import("@stodex-ai/core/session/runner/llm"))
              } else {
                if (session && (session.parentID || [
                  "sessionWorktree", "taskIsolation", "staticWorkflow", "dynamicWorkflow",
                ].some((key) => session.metadata?.[key] !== undefined))) return
                const directory = session?.location.directory ?? sessionStartup.directory
                const ctx = yield* instances.placement({ directory })
                // Materialize the actual Location-scoped runner during attachment.
                // Prompt admission, policy, tool discovery and model calls stay on demand.
                const location = Location.Ref.make({ directory: AbsolutePath.make(ctx.directory) })
                yield* Effect.all([
                  Effect.gen(function* () {
                    const runner = yield* SessionRunner.Service
                    yield* runner.prepare ?? Effect.void
                  }).pipe(Effect.provide(locations.get(location))),
                  instances.load({ directory }),
                ], { concurrency: "unbounded", discard: true })
              }
            }).pipe(Effect.withSpan("SessionHost.prepare"), Effect.ignoreCause, Effect.forkScoped)
          }
          return Layer.mergeAll(
            rootApiRoutes,
            eventApiRoutes,
            ptyConnectApiRoutes,
            instanceRoutes,
            serverRoutes,
            docRoute,
            uiRoute,
          ).pipe(
            Layer.provide([
              errorLayer,
              compressionLayer,
              corsVaryFix,
              fenceLayer,
              cors(corsOptions),
              AppNodeBuilderV1.build(MoveSession.node, [[LocationServiceMap.node, locationServiceMapV2]]),
              HttpServer.layerServices,
              AppNodeBuilderV1.build(SessionGoal.node),
            ]),
            Layer.provide(Layer.succeed(CorsConfig)(corsOptions)),
            Layer.provide(sessionLocationLayer),
            Layer.provide(locationLayer),
            Layer.provide(PtyEnvironment.layer),
            Layer.provide(
              AppNodeBuilderV1.build(
                LayerNode.group([
                  SessionV2.node,
                  AgentView.node,
                  AgentViewCommand.node,
                  CrossSession.node,
                  SessionExecution.node,
                ]),
                [
                  [AgentHost.node, SessionHost.node],
                  [AgentView.activityNode, AgentViewActivity.node(existingJobs)],
                  [AgentView.promptTransportNode, AgentViewCommand.layer],
                  [CrossSession.transportNode, SessionHostTransport.transportNode],
                  [LocationServiceMap.node, locationServiceMapV2],
                  [SessionExecution.node, SessionExecutionLocal.node],
                ],
              ).pipe(Layer.tap((context) => Deferred.succeed(owners, context))),
            ),
            Layer.provide(locationServiceMapV2),
          )
        }),
      ).pipe(Layer.provide(AppNodeBuilderV1.build(app, [[LocationServiceMap.node, locationServiceMapV2]])))
    }),
  ).pipe(
    // Must stay last: layers provided later in this pipe build beneath earlier ones,
    // so Observability must come after every service graph. Otherwise eagerly forked
    // fibers capture Effect's default stdout logger and corrupt the TUI (#34730).
    Layer.provideMerge(Observability.layer),
  )
}

// A listening server builds its own configured routes. Construct this default
// graph only when an in-process web handler actually uses it.
export const routes = Layer.suspend(() => createRoutes())

export const webHandler = lazy(() =>
  HttpRouter.toWebHandler(routes, {
    disableLogger: true,
    memoMap,
    middleware: disposeMiddleware,
  }),
)

export * as HttpApiApp from "./server"
