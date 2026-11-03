export * as WebFetchTool from "./webfetch"

import { Duration, Effect, Layer, Schema } from "effect"
import { LRUCache } from "lru-cache"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { makeLocationNode } from "../effect/app-node"
import { LayerNodePlatform } from "../effect/app-node-platform"
import { PermissionV2 } from "../permission"
import { collectBoundedResponseBody } from "./http-body"
import { retryWebRequests } from "./http-retry"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "webfetch"
export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024
export const MAX_OUTPUT_CHARACTERS = 30_000
export const DEFAULT_TIMEOUT_SECONDS = 30
export const MAX_TIMEOUT_SECONDS = 120
const MAX_REDIRECTS = 10

export const description = `Fetch content from an HTTP or HTTPS URL and return it as text, markdown, or HTML. Markdown is the default.

Use a more targeted tool when one is available. This tool is read-only. Large text results may be replaced with a preview while the complete output is retained in managed storage.`

const Timeout = Schema.Number.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(MAX_TIMEOUT_SECONDS))

export const Input = Schema.Struct({
  url: Schema.String.annotate({ description: "The HTTP or HTTPS URL to fetch content from" }),
  format: Schema.Literals(["text", "markdown", "html"])
    .annotate({ description: "The format to return the content in. Defaults to markdown." })
    .pipe(Schema.withDecodingDefault(Effect.succeed("markdown" as const))),
  timeout: Timeout.pipe(Schema.optional).annotate({
    description: `Optional timeout in seconds (maximum: ${MAX_TIMEOUT_SECONDS})`,
  }),
})

const Output = Schema.Struct({
  url: Schema.String,
  bytes: Schema.Number,
  code: Schema.Number,
  contentType: Schema.String,
  format: Input.fields.format,
  output: Schema.String,
})

type Format = (typeof Input.Type)["format"]

const acceptHeader = (format: Format) => {
  switch (format) {
    case "markdown":
      return "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1"
    case "text":
      return "text/plain;q=1.0, text/markdown;q=0.9, text/html;q=0.8, */*;q=0.1"
    case "html":
      return "text/html;q=1.0, application/xhtml+xml;q=0.9, text/plain;q=0.8, text/markdown;q=0.7, */*;q=0.1"
  }
  return "*/*"
}

const headers = (format: Format, userAgent: string) => ({
  "User-Agent": userAgent,
  Accept: acceptHeader(format),
  "Accept-Language": "en-US,en;q=0.9",
})

const browserUserAgent =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36"

const isCloudflareChallenge = (error: unknown) => {
  if (!error || typeof error !== "object" || !("reason" in error)) return false
  const reason = error.reason
  if (
    !reason ||
    typeof reason !== "object" ||
    !("_tag" in reason) ||
    reason._tag !== "StatusCodeError" ||
    !("response" in reason)
  )
    return false
  const response = reason.response as HttpClientResponse.HttpClientResponse
  return response.status === 403 && response.headers["cf-mitigated"] === "challenge"
}

const request = (url: string, format: Format, userAgent = browserUserAgent) =>
  HttpClientRequest.get(url).pipe(HttpClientRequest.setHeaders(headers(format, userAgent)))

const assertHttpUrl = (url: URL) => {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("URL must use http:// or https://")
}

const execute = (
  http: HttpClient.HttpClient,
  url: string,
  format: Format,
  userAgent = browserUserAgent,
  redirects = 0,
): Effect.Effect<HttpClientResponse.HttpClientResponse, unknown> =>
  http.execute(request(url, format, userAgent)).pipe(
    Effect.flatMap((response) => {
      const location = response.headers.location
      if (response.status >= 300 && response.status < 400 && location && redirects < MAX_REDIRECTS) {
        return Effect.try({
          try: () => {
            const target = new URL(location, url)
            assertHttpUrl(target)
            return target
          },
          catch: (error) => error,
        }).pipe(Effect.flatMap((target) => {
          // Claude WebFetchTool/utils.ts: only same-origin and www aliases can be followed automatically.
          const original = new URL(url)
          if (target.protocol !== original.protocol || target.port !== original.port || target.username || target.password ||
            target.hostname.replace(/^www\./, "") !== original.hostname.replace(/^www\./, ""))
            return Effect.succeed(response)
          return execute(http, target.toString(), format, userAgent, redirects + 1)
        }))
      }
      return HttpClientResponse.filterStatusOk(response)
    }),
  )

const collectBody = (response: HttpClientResponse.HttpClientResponse) =>
  collectBoundedResponseBody(
    response,
    MAX_RESPONSE_BYTES,
    () => new Error(`Response too large (exceeds ${MAX_RESPONSE_BYTES} byte limit)`),
  )

const mimeFrom = (contentType: string) => contentType.split(";", 1)[0]?.trim().toLowerCase() ?? ""
const isImageAttachment = (mime: string) =>
  mime.startsWith("image/") && mime !== "image/svg+xml" && mime !== "image/vnd.fastbidsheet"
const isTextualMime = (mime: string) =>
  !mime ||
  mime.startsWith("text/") ||
  mime === "application/json" ||
  mime.endsWith("+json") ||
  mime === "application/xml" ||
  mime.endsWith("+xml") ||
  mime === "application/javascript" ||
  mime === "application/x-javascript"
const convert = (
  content: string,
  contentType: string,
  format: Format,
  url: string,
  WebContent: typeof import("./web-content").WebContent,
) => {
  if (contentType !== "text/html" && contentType !== "application/xhtml+xml") return content
  if (format === "markdown") return WebContent.markdown(content, url)
  if (format === "text") return WebContent.text(content, url)
  return content
}

const boundOutput = (output: string) =>
  output.length <= MAX_OUTPUT_CHARACTERS
    ? output
    : `${output.slice(0, MAX_OUTPUT_CHARACTERS)}\n\n[WebFetch output truncated at ${MAX_OUTPUT_CHARACTERS} characters. Fetch a narrower page or use a more targeted URL.]`

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const client = yield* HttpClient.HttpClient
    const http = retryWebRequests(client)
    const permission = yield* PermissionV2.Service
    const cache = new LRUCache<string, typeof Output.Type>({
      maxSize: 50 * 1024 * 1024,
      ttl: 15 * 60 * 1000,
      sizeCalculation: (entry) => Math.max(1, Buffer.byteLength(entry.output)),
    })

    yield* tools
      .register({
        [name]: Tool.make({
          description,
          searchHint: "fetch and extract content from a URL",
          shouldDefer: true,
          input: Input,
          output: Output,
          toModelOutput: ({ output }) => [{ type: "text", text: output.output }],
          execute: (input, context) =>
            Effect.gen(function* () {
              const url = yield* Effect.try({
                try: () => {
                  const url = new URL(input.url)
                  assertHttpUrl(url)
                  if (url.protocol === "http:") url.protocol = "https:"
                  return url.toString()
                },
                catch: (error) => error,
              })

              yield* permission.assert({
                action: name,
                resources: [input.url],
                save: ["*"],
                metadata: input,
                sessionID: context.sessionID,
                agent: context.agent,
                source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
              })

              const key = `${input.format}:${url}`
              const cached = cache.get(key)
              if (cached) return { ...cached, url: input.url }
              const result = yield* Effect.gen(function* () {
                const response = yield* execute(http, url, input.format).pipe(
                  Effect.catchIf(isCloudflareChallenge, () => execute(http, url, input.format, "stodex")),
                )
                if (response.status >= 300 && response.status < 400 && response.headers.location) {
                  const target = new URL(response.headers.location, response.request.url).toString()
                  const status = response.status === 301 ? "Moved Permanently" : response.status === 308 ? "Permanent Redirect" : response.status === 307 ? "Temporary Redirect" : "Found"
                  // Claude WebFetchTool redirect result; adapt prompt to Stodex's format argument.
                  const output = `REDIRECT DETECTED: The URL redirects to a different host.\n\nOriginal URL: ${input.url}\nRedirect URL: ${target}\nStatus: ${response.status} ${status}\n\nTo complete your request, I need to fetch content from the redirected URL. Please use WebFetch again with these parameters:\n- url: "${target}"\n- format: "${input.format}"`
                  return { output, bytes: Buffer.byteLength(output), code: response.status, contentType: "text/plain" }
                }
                const contentType = response.headers["content-type"] || ""
                const mime = mimeFrom(contentType)
                if (isImageAttachment(mime))
                  return yield* Effect.fail(new Error(`Unsupported fetched image content type: ${mime}`))
                if (!isTextualMime(mime))
                  return yield* Effect.fail(new Error(`Unsupported fetched file content type: ${mime}`))
                const body = yield* collectBody(response)
                const output = yield* Effect.tryPromise({
                  try: async () => {
                    const { WebContent } = await import("./web-content")
                    return convert(
                      WebContent.decode(body, contentType),
                      mime,
                      input.format,
                      response.request.url,
                      WebContent,
                    )
                  },
                  catch: (error) => error,
                })
                return { output: boundOutput(output), bytes: body.byteLength, contentType, code: response.status }
              }).pipe(
                Effect.timeoutOrElse({
                  duration: Duration.seconds(input.timeout ?? DEFAULT_TIMEOUT_SECONDS),
                  orElse: () => Effect.fail(new Error("Request timed out")),
                }),
              )
              const output = { ...result, url: input.url, format: input.format }
              if (result.code >= 200 && result.code < 300) cache.set(key, output)
              return output
            }).pipe(Effect.mapError((error) => Tool.executionFailure(error, `Unable to fetch ${input.url}`))),
        }),
      })
      .pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({
  name: "tool/webfetch",
  layer,
  deps: [ToolRegistry.node, PermissionV2.node, LayerNodePlatform.httpClient],
})

export function extractTextFromHTML(html: string) {
  const { WebContent } = require("./web-content") as typeof import("./web-content")
  return WebContent.text(html)
}

export function convertHTMLToMarkdown(html: string) {
  const { WebContent } = require("./web-content") as typeof import("./web-content")
  return WebContent.markdown(html)
}
