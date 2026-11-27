import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { Global } from "@stodex-ai/core/global"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { Layer } from "effect"
import type { ConfigError } from "effect/Config"
import { HttpClient, HttpClientRequest, HttpRouter, HttpServer } from "effect/unstable/http"
import { layerWebSocketConstructorGlobal } from "effect/unstable/socket/Socket"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { Agent } from "../../src/agent/agent"
import { Provider } from "../../src/provider/provider"
import { Config } from "../../src/config/config"

export const globalSettingsLayer = AppNodeBuilder.build(
  LayerNode.group([Config.node, Agent.node, Provider.node, Global.node, FSUtil.node, LocationServiceMap.node]),
)

const servedRoutes: Layer.Layer<never, ConfigError, HttpServer.HttpServer> = HttpRouter.serve(
  HttpApiApp.routes,
  {
    disableListenLog: true,
    disableLogger: true,
  },
)

export const httpApiLayer = servedRoutes.pipe(
  Layer.provide(layerWebSocketConstructorGlobal),
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provideMerge(NodeServices.layer),
)

export function request(path: string, init?: RequestInit) {
  const url = new URL(path, "http://localhost")
  return HttpClientRequest.fromWeb(new Request(url, init)).pipe(
    HttpClientRequest.setUrl(url.pathname),
    HttpClient.execute,
  )
}

export function requestInDirectory(path: string, directory: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set("x-stodex-directory", directory)
  return request(path, { ...init, headers })
}
