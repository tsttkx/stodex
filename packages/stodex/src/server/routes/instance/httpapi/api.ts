import { Schema } from "effect"
import { HttpApi } from "effect/unstable/httpapi"
import { EventV2 } from "@stodex-ai/core/event"
import { EventManifest } from "@/event-manifest"
import { Credential } from "@stodex-ai/core/credential"
import { Integration } from "@stodex-ai/core/integration"
import { SkillV2 } from "@stodex-ai/core/skill"
import { InstanceDisposed } from "@/server/event"
import { Question } from "@/question"
import { ConfigApi } from "./groups/config"
import { ControlApi } from "./groups/control"
import { CoordinatorApi } from "./groups/coordinator"
import { DynamicWorkflowApi } from "./groups/dynamic-workflow"
import { ControlPlaneApi } from "./groups/control-plane"
import { EventApi } from "./groups/event"
import { ExperimentalApi } from "./groups/experimental"
import { FileApi } from "./groups/file"
import { InstanceApi } from "./groups/instance"
import { McpApi } from "./groups/mcp"
import { PluginsApi } from "./groups/plugins"
import { PermissionApi } from "./groups/permission"
import { ProjectApi } from "./groups/project"
import { ProjectCopyApi } from "./groups/project-copy"
import { ProviderApi } from "./groups/provider"
import { PtyApi, PtyConnectApi } from "./groups/pty"
import { QuestionApi } from "./groups/question"
import { SessionApi } from "./groups/session"
import { SyncApi } from "./groups/sync"
import { TuiApi } from "./groups/tui"
import { TeamApi } from "./groups/team"
import { WorkspaceApi } from "./groups/workspace"
import { WebInsightsApi } from "./groups/web-insights"
import { WebSessionContextPlanApi } from "./groups/web-session-context-plan"
import { WebMemoryApi } from "./groups/web-memory"
import { WebHooksApi } from "./groups/web-hooks"
import { makeApi } from "@stodex-ai/protocol/api"
import { LocationMiddleware } from "@stodex-ai/server/location"
import { SessionLocationMiddleware } from "@stodex-ai/server/middleware/session-location"
import { GlobalApi } from "./groups/global"
import { NativeApi } from "./groups/native"
import { WebConnectionApi } from "./groups/web-connection"
import { Authorization } from "./middleware/authorization"
import { SchemaErrorMiddleware } from "./middleware/schema-error"

const EventSchema = Schema.Union([
  ...EventManifest.Latest.values()
    .map((definition) =>
      Schema.Struct({
        id: EventV2.ID,
        type: Schema.Literal(definition.type),
        properties: definition.data,
      }).annotate({ identifier: `Event.${definition.type}` }),
    )
    .toArray(),
  InstanceDisposed,
]).annotate({ identifier: "Event" })

export const ServerApi = makeApi({
  definitions: EventManifest.Latest.values().toArray(),
  locationMiddleware: LocationMiddleware,
  sessionLocationMiddleware: SessionLocationMiddleware,
})

export const RootHttpApi = HttpApi.make("stodex-root")
  .addHttpApi(ControlApi)
  .addHttpApi(ControlPlaneApi)
  .addHttpApi(GlobalApi)
  .addHttpApi(NativeApi)
  .addHttpApi(WebConnectionApi)
  .middleware(SchemaErrorMiddleware)
  .middleware(Authorization)

export const InstanceHttpApi = HttpApi.make("stodex-instance")
  .addHttpApi(ConfigApi)
  .addHttpApi(CoordinatorApi)
  .addHttpApi(DynamicWorkflowApi)
  .addHttpApi(ExperimentalApi)
  .addHttpApi(FileApi)
  .addHttpApi(InstanceApi)
  .addHttpApi(McpApi)
  .addHttpApi(PluginsApi)
  .addHttpApi(ProjectApi)
  .addHttpApi(ProjectCopyApi)
  .addHttpApi(PtyApi)
  .addHttpApi(QuestionApi)
  .addHttpApi(PermissionApi)
  .addHttpApi(ProviderApi)
  .addHttpApi(SessionApi)
  .addHttpApi(SyncApi)
  .addHttpApi(TuiApi)
  .addHttpApi(TeamApi)
  .addHttpApi(WorkspaceApi)
  .addHttpApi(WebInsightsApi)
  .addHttpApi(WebSessionContextPlanApi)
  .addHttpApi(WebMemoryApi)
  .addHttpApi(WebHooksApi)
  .middleware(SchemaErrorMiddleware)

export const StodexHttpApi = HttpApi.make("stodex")
  .addHttpApi(RootHttpApi)
  .addHttpApi(EventApi)
  .addHttpApi(InstanceHttpApi)
  .addHttpApi(ServerApi)
  .addHttpApi(PtyConnectApi)
  .annotate(HttpApi.AdditionalSchemas, [
    EventSchema,
    Question.Replied,
    Question.Rejected,
    Credential.Value,
    Integration.Inputs,
    Integration.Method,
    Integration.Ref,
    SkillV2.Source,
  ])

export type RootHttpApiType = typeof RootHttpApi
export type InstanceHttpApiType = typeof InstanceHttpApi
