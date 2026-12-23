import { AgentV2 } from "./agent"
import { AISDK } from "./aisdk"
import { BackgroundShellRegistry } from "./background-shell-registry"
import { Catalog } from "./catalog"
import { CommandV2 } from "./command"
import { Config } from "./config"
import { LayerNode } from "./effect/layer-node"
import { FileMutation } from "./file-mutation"
import { FileMutationHooks } from "./file-mutation-hooks"
import { ExperienceExtraction } from "./session/runner/experience-extraction"
import { FileSystem } from "./filesystem"
import { FileSystemSearch } from "./filesystem/search"
import { Watcher } from "./filesystem/watcher"
import { Image } from "./image"
import { Integration } from "./integration"
import { Hook } from "./hook"
import { Location } from "./location"
import { LocationMutation } from "./location-mutation"
import { MCPInstructions } from "./mcp-instructions"
import { MCPResource } from "./mcp-resource"
import { MCPTools } from "./mcp-tools"
import { PermissionV2 } from "./permission"
import { PluginV2 } from "./plugin"
import { PluginInternal } from "./plugin/internal"
import { Policy } from "./policy"
import { ProjectCopy } from "./project/copy"
import { Pty } from "./pty"
import { QuestionV2 } from "./question"
import { Reference } from "./reference"
import { ReferenceGuidance } from "./reference/guidance"
import { SessionRunnerNode } from "./session/runner/node"
import { SessionRunnerModel } from "./session/runner/model"
import { SessionTodo } from "./session/todo"
import { SessionShell } from "./session/shell"
import { SkillV2 } from "./skill"
import { SkillGuidance } from "./skill/guidance"
import { SkillSettings } from "./skill/settings"
import { Snapshot } from "./snapshot"
import { SystemContextBuiltIns } from "./system-context/builtins"
import { SystemContextRegistry } from "./system-context/registry"
import { BuiltInTools } from "./tool/builtins"
import { ReadToolFileSystem } from "./tool/read-filesystem"
import { ReadState } from "./tool/read-state"
import { ToolRegistry } from "./tool/registry"
import { ToolOutputStore } from "./tool-output-store"
import { TaskStore } from "./task-store"
import { TeamStore } from "./team-store"

export { LocationServiceMap } from "./location-service-map"
export { buildLocationServiceMap, locationServiceMapLayer, type HostServices } from "./location-service-layer"

export const locationServices = LayerNode.group([
  BackgroundShellRegistry.node,
  Location.node,
  Policy.node,
  Config.node,
  AgentV2.node,
  CommandV2.node,
  Reference.node,
  Integration.node,
  Hook.node,
  Catalog.node,
  AISDK.node,
  PluginV2.node,
  PluginInternal.node,
  ProjectCopy.node,
  ProjectCopy.refreshNode,
  FileSystemSearch.node,
  FileSystem.node,
  Watcher.node,
  Pty.node,
  SkillV2.node,
  SkillSettings.node,
  SystemContextRegistry.node,
  SystemContextBuiltIns.node,
  LocationMutation.node,
  MCPInstructions.node,
  MCPResource.node,
  MCPTools.node,
  FileMutation.node,
  FileMutationHooks.node,
  ExperienceExtraction.node,
  PermissionV2.node,
  ToolOutputStore.node,
  ToolRegistry.node,
  ToolRegistry.toolsNode,
  Image.node,
  SkillGuidance.node,
  ReferenceGuidance.node,
  SessionTodo.node,
  SessionShell.node,
  QuestionV2.node,
  ReadToolFileSystem.node,
  ReadState.node,
  BuiltInTools.node,
  TaskStore.node,
  TeamStore.node,
  SessionRunnerModel.node,
  Snapshot.node,
  SessionRunnerNode.node,
])

export type LocationServices = LayerNode.Output<typeof locationServices>
export type LocationError = LayerNode.Error<typeof locationServices>
