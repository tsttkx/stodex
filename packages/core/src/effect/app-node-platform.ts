import { LLMClient, RequestExecutor } from "@stodex-ai/llm/route"
import { FetchHttpClient } from "effect/unstable/http"
import { HttpClient } from "effect/unstable/http"
import { makeGlobalNode } from "./app-node"
import { RequestCapacity } from "../llm/request-capacity"

export { filesystem, path } from "./app-node-filesystem"
export const httpClient = makeGlobalNode({ service: HttpClient.HttpClient, layer: FetchHttpClient.layer, deps: [] })
export const requestExecutor = makeGlobalNode({
  service: RequestExecutor.Service,
  layer: RequestExecutor.layer,
  deps: [httpClient],
})
export const llmClient = makeGlobalNode({
  service: LLMClient.Service,
  layer: LLMClient.layer,
  deps: [requestExecutor, RequestCapacity.node],
})

export * as LayerNodePlatform from "./app-node-platform"
