export * as WebSearchTool from "./websearch"

import { Context, Duration, Effect, Layer, Option, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/unstable/http"
import { makeParser } from "effect/unstable/encoding/Sse"
import { makeLocationNode } from "../effect/app-node"
import { LayerNodePlatform } from "../effect/app-node-platform"
import { truthy } from "../flag/flag"
import { InstallationVersion } from "../installation/version"
import { PositiveInt } from "../schema"
import { PermissionV2 } from "../permission"
import { Tool } from "./tool"
import { Tools } from "./tools"
import { collectBoundedResponseBody } from "./http-body"
import { checksum } from "../util/encode"
import { ToolRegistry } from "./registry"
import { retryWebOperation } from "./http-retry"

export const name = "websearch"
export const NO_RESULTS = "No search results found. Please try a different query."
export const EXA_URL = "https://mcp.exa.ai/mcp"
export const PARALLEL_URL = "https://search.parallel.ai/mcp"
export const MAX_NUM_RESULTS = 20
export const MAX_CONTEXT_CHARACTERS = 50_000
export const MAX_RESPONSE_BYTES = 256 * 1024

/**
 * Provider-independent local web search retained in V2 core for launch parity.
 * This invokes the legacy Exa/Parallel product backends itself. It is distinct
 * from provider-hosted web search tools, which remain route-owned and execute
 * at the model provider. Ownership of this compromise can be revisited later.
 */
export const description = `Search the web using the session's local web search provider. Use this for current information beyond knowledge cutoff.

This is a provider-independent local tool backed by Exa or Parallel. Provider-hosted web search tools are separate and execute at the model provider.

Returns result titles and URLs, not page contents. Use webfetch to read a result page. Include the sources in your response using markdown hyperlinks.

Optional controls support result count and maximum context characters. Live crawling and search type apply to the Exa backend only.

The current year is ${new Date().getFullYear()}. Use this year when searching for recent information or current events.`

export const Input = Schema.Struct({
  query: Schema.String.annotate({ description: "Websearch query" }),
  numResults: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_NUM_RESULTS))).annotate({
    description: `Number of search results to return (default: 8, maximum: ${MAX_NUM_RESULTS})`,
  }),
  livecrawl: Schema.optional(Schema.Literals(["fallback", "preferred"])).annotate({
    description:
      "Live crawl mode - 'fallback': use live crawling as backup if cached unavailable, 'preferred': prioritize live crawling (default: 'fallback')",
  }),
  type: Schema.optional(Schema.Literals(["auto", "fast", "deep"])).annotate({
    description: "Search type - 'auto': balanced search (default), 'fast': quick results, 'deep': comprehensive search",
  }),
  contextMaxCharacters: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_CONTEXT_CHARACTERS))).annotate(
    {
      description: `Maximum characters for context string optimized for models (default: 10000, maximum: ${MAX_CONTEXT_CHARACTERS})`,
    },
  ),
})

export const Provider = Schema.Literals(["exa", "parallel"])
export type Provider = typeof Provider.Type

export interface Config {
  readonly provider?: Provider
  readonly enableExa: boolean
  readonly enableParallel: boolean
  readonly exaApiKey?: string
  readonly parallelApiKey?: string
}

export class ConfigService extends Context.Service<ConfigService, Config>()("@stodex/v2/WebSearchConfig") {}

/** Isolates the retained product environment contract from the generic tool implementation. */
export const defaultConfigLayer = Layer.sync(ConfigService, () =>
  ConfigService.of({
    provider:
      process.env.STODEX_WEBSEARCH_PROVIDER === "exa" || process.env.STODEX_WEBSEARCH_PROVIDER === "parallel"
        ? process.env.STODEX_WEBSEARCH_PROVIDER
        : undefined,
    enableExa: truthy("STODEX_EXPERIMENTAL") || truthy("STODEX_ENABLE_EXA") || truthy("STODEX_EXPERIMENTAL_EXA"),
    enableParallel: truthy("STODEX_ENABLE_PARALLEL") || truthy("STODEX_EXPERIMENTAL_PARALLEL"),
    exaApiKey: process.env.EXA_API_KEY,
    parallelApiKey: process.env.PARALLEL_API_KEY,
  }),
)

export const configNode = makeLocationNode({ service: ConfigService, layer: defaultConfigLayer, deps: [] })

export function selectProvider(
  sessionID: string,
  flags: Pick<Config, "enableExa" | "enableParallel"> = { enableExa: false, enableParallel: false },
  override?: Provider,
): Provider {
  if (override) return override
  if (flags.enableParallel) return "parallel"
  if (flags.enableExa) return "exa"
  return Number.parseInt(checksum(sessionID) ?? "0", 36) % 2 === 0 ? "exa" : "parallel"
}

const McpResult = Schema.Struct({
  result: Schema.Struct({
    content: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) })),
    isError: Schema.optional(Schema.Boolean),
    structuredContent: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    _meta: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  }),
})
const decodeMcpResult = Schema.decodeUnknownEffect(McpResult)
const decodeMcpMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))

class SearchRateLimitError extends Error {
  constructor() {
    super("Exa search service rate limit reached (ai.exa/rateLimited); search results are unavailable. Try again later.")
    this.name = "SearchRateLimitError"
  }
}

const parsePayload = (payload: string) =>
  Effect.gen(function* () {
    const trimmed = payload.trim()
    if (!trimmed.startsWith("{")) return undefined
    const message = yield* decodeMcpMessage(trimmed)
    if (message.jsonrpc === "2.0" && typeof message.method === "string") return
    if (message.error)
      return yield* Effect.fail(new Error(`Search service returned an MCP error: ${JSON.stringify(message.error).slice(0, 1000)}`))
    const result = (yield* decodeMcpResult(message)).result
    // Exa can report throttling in a successful HTTP/MCP envelope without isError.
    if (result._meta?.["ai.exa/rateLimited"] === true) return yield* Effect.fail(new SearchRateLimitError())
    const text = result.content.filter((item) => item.type === "text" && item.text).map((item) => item.text).join("\n")
    if (result.isError)
      return yield* Effect.fail(new Error(`Search service failed: ${text.slice(0, 1000) || "unspecified MCP tool error"}`))
    return result.structuredContent ? JSON.stringify(result.structuredContent) : text || undefined
  })

export const parseResponse = Effect.fn("WebSearchTool.parseResponse")(function* (body: string) {
  const trimmed = body.trim()
  const direct = trimmed ? yield* parsePayload(trimmed) : undefined
  if (direct) return direct
  const messages: string[] = []
  const parser = makeParser((event) => {
    if (event._tag === "Event") messages.push(event.data)
  })
  parser.feed(body.replace(/^\uFEFF/, ""))
  for (const message of messages) {
    const data = yield* parsePayload(message)
    if (data) return data
  }
  return yield* Effect.fail(new Error("Search service returned no completed result"))
})

const ExaArgs = Schema.Struct({
  query: Schema.String,
  type: Schema.String,
  numResults: Schema.Number,
  livecrawl: Schema.String,
  contextMaxCharacters: Schema.optional(Schema.Number),
})
const ParallelArgs = Schema.Struct({
  objective: Schema.String,
  search_queries: Schema.Array(Schema.String),
  session_id: Schema.String,
})
const McpRequest = <F extends Schema.Struct.Fields>(args: Schema.Struct<F>) =>
  Schema.Struct({
    jsonrpc: Schema.Literal("2.0"),
    id: Schema.Literal(1),
    method: Schema.Literal("tools/call"),
    params: Schema.Struct({ name: Schema.String, arguments: args }),
  })

const exaUrl = (apiKey: string | undefined) => {
  if (!apiKey) return EXA_URL
  const url = new URL(EXA_URL)
  url.searchParams.set("exaApiKey", apiKey)
  return url.toString()
}

const callMcp = <F extends Schema.Struct.Fields>(
  http: HttpClient.HttpClient,
  url: string,
  tool: string,
  args: Schema.Struct<F>,
  value: Schema.Struct.Type<F>,
  headers: Record<string, string> = {},
) =>
  Effect.gen(function* () {
    const request = yield* HttpClientRequest.post(url).pipe(
      HttpClientRequest.accept("application/json, text/event-stream"),
      HttpClientRequest.setHeaders(headers),
      HttpClientRequest.schemaBodyJson(McpRequest(args))({
        jsonrpc: "2.0" as const,
        id: 1 as const,
        method: "tools/call" as const,
        params: { name: tool, arguments: value },
      }),
    )
    return yield* retryWebOperation(Effect.gen(function* () {
      const response = yield* HttpClient.filterStatusOk(http).execute(request)
      const body = yield* collectBoundedResponseBody(
        response,
        MAX_RESPONSE_BYTES,
        () => new Error(`${tool} response exceeded ${MAX_RESPONSE_BYTES} bytes`),
      )
      return yield* parseResponse(body.toString("utf8"))
    }), (error) => error instanceof SearchRateLimitError).pipe(
      Effect.timeoutOrElse({
        duration: Duration.seconds(25),
        orElse: () => Effect.fail(new Error(`${tool} request timed out`)),
      }),
    )
  })

const SearchHit = Schema.Struct({ title: Schema.String, url: Schema.String })
const decodeSearchResults = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  results: Schema.Array(SearchHit),
})))

const Output = Schema.Struct({
  provider: Provider,
  text: Schema.String,
  query: Schema.String,
  results: Schema.Array(Schema.Struct({ tool_use_id: Schema.String, content: Schema.Array(SearchHit) })),
})

const searchOutput = Effect.fn("WebSearchTool.searchOutput")(function* (
  text: string | undefined,
  provider: Provider,
  input: typeof Input.Type,
  callID: string,
) {
  const decoded = text ? decodeSearchResults(text) : Option.none()
  // Exa's MCP text protocol labels each hit; page text follows its Text: field.
  const hits = Option.isSome(decoded) ? decoded.value.results.map((hit) => ({ title: hit.title, url: hit.url }))
    : provider === "exa" && text ? text.split(/^Title: /m).slice(1).flatMap((block) => {
        const header = block.split(/^Text: /m, 1)[0]!
        const url = header.match(/^URL: (https?:\/\/\S+)\r?$/m)?.[1]
        return url ? [{ title: header.split(/\r?\n/, 1)[0]!, url }] : []
      }) : []
  if (text?.trim() && text.trim() !== NO_RESULTS && Option.isNone(decoded) && hits.length === 0)
    return yield* Effect.fail(new Error(`Invalid search results from ${provider}: expected result titles and URLs (response characters: ${text.length})`))
  const prefix = `Web search results for query: "${input.query}"\n\n`
  const reminder = "\nREMINDER: You MUST include the sources above in your response to the user using markdown hyperlinks."
  const format = (content: typeof hits) =>
    `${prefix}${content.length ? `Links: ${JSON.stringify(content)}` : "No links found."}\n\n${reminder}`.trim()
  const selected = hits.slice(0, input.numResults ?? 8)
  const content = selected.reduce<typeof hits>((result, hit, index) => {
    if (result.length < index) return result
    return format([...result, hit]).length <= (input.contextMaxCharacters ?? 10_000) ? [...result, hit] : result
  }, [])
  if ((selected.length > 0 && content.length === 0) || format(content).length > (input.contextMaxCharacters ?? 10_000))
    return yield* Effect.fail(new Error("contextMaxCharacters is too small to return search titles and complete URLs"))
  return { provider, query: input.query, text: format(content), results: [{ tool_use_id: callID, content }] }
})

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const http = yield* HttpClient.HttpClient
    const config = yield* ConfigService
    const permission = yield* PermissionV2.Service

    yield* tools
      .register({
        [name]: Tool.make({
          description,
          searchHint: "search the web for current information",
          shouldDefer: true,
          input: Input,
          output: Output,
          toModelOutput: ({ output }) => [{ type: "text", text: output.text }],
          execute: (input, context) => {
            const provider = selectProvider(context.sessionID, config, config.provider)
            return Effect.gen(function* () {
              yield* permission.assert({
                action: name,
                resources: [input.query],
                save: ["*"],
                metadata: { ...input, provider },
                sessionID: context.sessionID,
                agent: context.agent,
                source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
              })

              const text =
                provider === "exa"
                  ? yield* callMcp(http, exaUrl(config.exaApiKey), "web_search_exa", ExaArgs, {
                      query: input.query,
                      type: input.type || "auto",
                      numResults: input.numResults || 8,
                      livecrawl: input.livecrawl || "fallback",
                      contextMaxCharacters: input.contextMaxCharacters,
                    })
                  : yield* callMcp(
                      http,
                      PARALLEL_URL,
                      "web_search",
                      ParallelArgs,
                      {
                        objective: input.query,
                        search_queries: [input.query],
                        session_id: context.sessionID,
                        // V2 invocation context does not safely expose the model yet.
                      },
                      {
                        "User-Agent": `stodex/${InstallationVersion}`,
                        ...(config.parallelApiKey ? { Authorization: `Bearer ${config.parallelApiKey}` } : {}),
                      },
                    )
              return yield* searchOutput(text, provider, input, context.toolCallID)
            }).pipe(Effect.mapError((error) => Tool.executionFailure(error, `Unable to search the web for ${input.query}`)))
          },
        }),
      })
      .pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({
  name: "tool/websearch",
  layer,
  deps: [ToolRegistry.node, PermissionV2.node, LayerNodePlatform.httpClient, configNode],
})
