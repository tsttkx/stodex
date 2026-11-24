import { HttpApi } from "effect/unstable/httpapi"
import { ConfigApi } from "./groups/config"
import { ControlApi } from "./groups/control"
import { CoordinatorApi } from "./groups/coordinator"
import { DynamicWorkflowApi } from "./groups/dynamic-workflow"
import { ControlPlaneApi } from "./groups/control-plane"
import { ExperimentalApi } from "./groups/experimental"
import { FileApi } from "./groups/file"
import { InstanceApi } from "./groups/instance"
import { McpApi } from "./groups/mcp"
import { PluginsApi } from "./groups/plugins"
import { PermissionApi } from "./groups/permission"
import { ProjectApi } from "./groups/project"
import { ProjectCopyApi } from "./groups/project-copy"
import { ProviderApi } from "./groups/provider"
import { PtyApi } from "./groups/pty"
import { QuestionApi } from "./groups/question"
import { SessionApi } from "./groups/session"
import { SyncApi } from "./groups/sync"
import { TuiApi } from "./groups/tui"
import { TeamApi } from "./groups/team"
import { WorkspaceApi } from "./groups/workspace"
import { WebInsightsApi } from "./groups/web-insights"
import { WebSessionContextPlanApi } from "./groups/web-session-context-plan"
import { WebMemoryApi } from "./groups/web-memory"
import { WorkbenchApi } from "./groups/workbench"
import { WebHooksApi } from "./groups/web-hooks"
import { GlobalApi } from "./groups/global"
import { NativeApi } from "./groups/native"
import { WebConnectionApi } from "./groups/web-connection"
import { Authorization } from "./middleware/authorization"
import { SchemaErrorMiddleware } from "./middleware/schema-error"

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
  .addHttpApi(WorkbenchApi)
  .addHttpApi(WebHooksApi)
  .middleware(SchemaErrorMiddleware)
