import { Context, Deferred, Effect, Layer } from "effect"
import { AgentV2 } from "./agent"
import { AISDK } from "./aisdk"
import { BackgroundShellRegistry } from "./background-shell-registry"
import { Catalog } from "./catalog"
import { CommandV2 } from "./command"
import { Config } from "./config"
import { LayerNode } from "./effect/layer-node"
import { Node, makeGlobalNode } from "./effect/app-node"
import { FileMutation } from "./file-mutation"
import { FileMutationHooks } from "./file-mutation-hooks"
import { FileSystem } from "./filesystem"
import { FileSystemSearch } from "./filesystem/search"
import { Watcher } from "./filesystem/watcher"
import { Image } from "./image"
import { Integration } from "./integration"
import { Hook } from "./hook"
import { Location } from "./location"
import { LocationMutation } from "./location-mutation"
import { LocationServiceMap } from "./location-service-map"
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
import * as SessionRunnerLLM from "./session/runner/llm"
import { SessionRunnerModel } from "./session/runner/model"
import { SessionTodo } from "./session/todo"
import { SessionShell } from "./session/shell"
import { SessionExecution } from "./session/execution"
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
  SessionRunnerLLM.node,
])

export type LocationServices = LayerNode.Output<typeof locationServices>
export type LocationError = LayerNode.Error<typeof locationServices>

export function buildLocationServiceMap(
  replacements: LayerNode.Replacements = [],
  /** Host adapters may add Location-scoped services without coupling Core to the host package. */
  extras: ReadonlyArray<LayerNode.Node<unknown, unknown, LayerNode.Tag | undefined>> = [],
): Layer.Layer<LocationServiceMap.Service> {
  return Layer.effect(
    LocationServiceMap.Service,
    Effect.gen(function* () {
      const owners = replacements.some(([source]) => source.name === SessionExecution.node.name)
        ? replacements
        : replacements.concat([
            [
              SessionExecution.node,
              yield* Effect.promise(async () => {
                const { SessionExecutionLocal } = await import("./session/execution/local")
                return SessionExecutionLocal.node
              }),
            ],
          ])
      const ready = yield* Deferred.make<Context.Service.Shape<typeof LocationServiceMap.Service>>()
      // Location globals can themselves route Sessions. They must share this map, not build an unbound owner.
      const globals = owners.some(([source]) => source.name === LocationServiceMap.node.name)
        ? owners
        : owners.concat([
            [
              LocationServiceMap.node,
              makeGlobalNode({
                service: LocationServiceMap.Service,
                layer: Layer.effect(LocationServiceMap.Service, Deferred.await(ready)),
                deps: [],
              }),
            ],
          ])
      const map = yield* LocationServiceMap.make((ref: Location.Ref) => {
        const allReplacements = globals.concat([[Location.node, Location.boundNode(ref)]])
        // Apply replacements during hoist, not afterward: replacements can
        // introduce new tagged dependencies (Location.boundNode depends on
        // Project), and the hoist walk is the only pass that can still slice
        // those back out.
        const root = LayerNode.group([locationServices, ...extras]) as unknown as typeof locationServices
        const location = LayerNode.hoist(root, Node.tags.values.global, allReplacements)

        return LayerNode.compile(location.node).pipe(
          Layer.fresh,
          Layer.tap(() =>
            Effect.logInfo("booting location services", {
              directory: ref.directory,
              workspaceID: ref.workspaceID,
            }),
          ),
          Layer.provide(LayerNode.compile(location.hoisted, undefined, { allowUnbound: true })),
        )
      })
      yield* Deferred.succeed(ready, map)
      return map
    }),
  )
}

// This is temporary for backwards compatibility
export const locationServiceMapLayer = buildLocationServiceMap()
