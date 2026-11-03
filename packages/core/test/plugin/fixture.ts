import { AgentV2 } from "@stodex-ai/core/agent"
import { AISDK } from "@stodex-ai/core/aisdk"
import { Catalog } from "@stodex-ai/core/catalog"
import { CommandV2 } from "@stodex-ai/core/command"
import { Credential } from "@stodex-ai/core/credential"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNodePlatform } from "@stodex-ai/core/effect/app-node-platform"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { EventV2 } from "@stodex-ai/core/event"
import { FileSystem } from "@stodex-ai/core/filesystem"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { Integration } from "@stodex-ai/core/integration"
import { Hook } from "@stodex-ai/core/hook"
import { Location } from "@stodex-ai/core/location"
import { ModelDiscovery } from "@stodex-ai/core/model-discovery"
import { Npm } from "@stodex-ai/core/npm"
import { PluginV2 } from "@stodex-ai/core/plugin"
import { SessionPlugin } from "@stodex-ai/core/plugin/session"
import { PermissionV2 } from "@stodex-ai/core/permission"
import { Reference } from "@stodex-ai/core/reference"
import { SkillV2 } from "@stodex-ai/core/skill"
import { ToolRegistry } from "@stodex-ai/core/tool/registry"
import { Effect, Layer, Stream } from "effect"
import { tempLocationLayer } from "../fixture/location"

const npmLayer = Layer.succeed(
  Npm.Service,
  Npm.Service.of({
    add: () => Effect.succeed({ directory: "", entrypoint: undefined }),
    install: () => Effect.void,
    which: () => Effect.succeed(undefined),
  }),
)

export const pluginTestLayer = (
  permission = Layer.mock(PermissionV2.Service, {
    assert: () => Effect.void,
    registerToolCall: () => Effect.void,
    clearToolCall: () => Effect.void,
  }),
) =>
  AppNodeBuilder.build(
    LayerNode.group([
      FileSystem.node,
      FSUtil.node,
      Location.node,
      ModelDiscovery.node,
      Npm.node,
      Credential.node,
      EventV2.node,
      LayerNodePlatform.httpClient,
      PluginV2.node,
      SessionPlugin.node,
      PermissionV2.node,
      AgentV2.node,
      AISDK.node,
      Catalog.node,
      CommandV2.node,
      Integration.node,
      Hook.node,
      Reference.node,
      SkillV2.node,
      ToolRegistry.node,
    ]),
    [
      [Location.node, tempLocationLayer],
      [
        ModelDiscovery.node,
        Layer.succeed(
          ModelDiscovery.Service,
          ModelDiscovery.Service.of({
            lookup: () => Effect.succeed(undefined),
            refresh: () => Effect.void,
            changes: Stream.empty,
          }),
        ),
      ],
      [Npm.node, npmLayer],
      [PermissionV2.node, permission],
    ],
  )

export const PluginTestLayer = pluginTestLayer()
