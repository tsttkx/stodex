import { Effect, Schema, Stream } from "effect"
import { HttpClient, HttpClientRequest } from "effect/unstable/http"
import { Parser } from "htmlparser2"
import * as Tool from "./tool"
import TurndownService from "turndown"
import DESCRIPTION from "./webfetch.txt"
import { isImageAttachment } from "@/util/media"

const MAX_RESPONSE_SIZE = 5 * 1024 * 1024 // 5MB
export const MAX_OUTPUT_CHARACTERS = 30_000
const DEFAULT_TIMEOUT = 30 * 1000 // 30 seconds
const MAX_TIMEOUT = 120 * 1000 // 2 minutes

export const Parameters = Schema.Struct({
  url: Schema.String.annotate({ description: "The URL to fetch content from" }),
  format: Schema.Literals(["text", "markdown", "html"])
    .annotate({
      description: "The format to return the content in (text, markdown, or html). Defaults to markdown.",
      default: "markdown",
    })
    .pipe(Schema.withDecodingDefault(Effect.succeed("markdown" as const))),
  timeout: Schema.optional(Schema.Number).annotate({ description: "Optional timeout in seconds (max 120)" }),
})

export const WebFetchTool = Tool.define(
  "webfetch",
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient
    const httpOk = HttpClient.filterStatusOk(http)

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          if (!params.url.startsWith("http://") && !params.url.startsWith("https://")) {
            throw new Error("URL must start with http:// or https://")
          }

          yield* ctx.ask({
            permission: "webfetch",
            patterns: [params.url],
            always: ["*"],
            metadata: {
              url: params.url,
              format: params.format,
              timeout: params.timeout,
            },
          })

          const timeout = Math.min((params.timeout ?? DEFAULT_TIMEOUT / 1000) * 1000, MAX_TIMEOUT)

          // Build Accept header based on requested format with q parameters for fallbacks
          let acceptHeader = "*/*"
          switch (params.format) {
            case "markdown":
              acceptHeader = "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1"
              break
            case "text":
              acceptHeader = "text/plain;q=1.0, text/markdown;q=0.9, text/html;q=0.8, */*;q=0.1"
              break
            case "html":
              acceptHeader =
                "text/html;q=1.0, application/xhtml+xml;q=0.9, text/plain;q=0.8, text/markdown;q=0.7, */*;q=0.1"
              break
            default:
              acceptHeader =
                "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8"
          }
          const headers = {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
            Accept: acceptHeader,
            "Accept-Language": "en-US,en;q=0.9",
          }

          const request = HttpClientRequest.get(params.url).pipe(HttpClientRequest.setHeaders(headers))

          // Retry with honest UA if blocked by Cloudflare bot detection (TLS fingerprint mismatch)
          const fetched = yield* Effect.gen(function* () {
            const response = yield* httpOk.execute(request).pipe(
              Effect.catchIf(
                (err) =>
                  err.reason._tag === "StatusCodeError" &&
                  err.reason.response.status === 403 &&
                  err.reason.response.headers["cf-mitigated"] === "challenge",
                () =>
                  httpOk.execute(
                    HttpClientRequest.get(params.url).pipe(
                      HttpClientRequest.setHeaders({ ...headers, "User-Agent": "opencode" }),
                    ),
                  ),
              ),
            )
            const contentLength = response.headers["content-length"]
            if (contentLength && Number(contentLength) > MAX_RESPONSE_SIZE)
              throw new Error("Response too large (exceeds 5MB limit)")

            const body = yield* response.stream.pipe(
              Stream.runFold(
                () => ({ chunks: [] as Uint8Array[], bytes: 0 }),
                (state, chunk) => {
                  const bytes = state.bytes + chunk.byteLength
                  if (bytes > MAX_RESPONSE_SIZE) throw new Error("Response too large (exceeds 5MB limit)")
                  state.chunks.push(chunk)
                  return { chunks: state.chunks, bytes }
                },
              ),
              Effect.map((state) => Buffer.concat(state.chunks, state.bytes)),
              Effect.catchIf(
                (error) => error.reason._tag === "EmptyBodyError",
                () => Effect.succeed(Buffer.alloc(0)),
              ),
            )
            return { response, body }
          }).pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.die(new Error("Request timed out")) }))

          const contentType = fetched.response.headers["content-type"] || ""
          const mime = contentType.split(";")[0]?.trim().toLowerCase() || ""
          const title = `${params.url} (${contentType})`

          if (isImageAttachment(mime)) {
            const base64Content = fetched.body.toString("base64")
            return {
              title,
              output: "Image fetched successfully",
              metadata: {},
              attachments: [
                {
                  type: "file" as const,
                  mime,
                  url: `data:${mime};base64,${base64Content}`,
                },
              ],
            }
          }

          const content = new TextDecoder().decode(fetched.body)
          const boundOutput = (output: string) =>
            output.length <= MAX_OUTPUT_CHARACTERS
              ? output
              : `${output.slice(0, MAX_OUTPUT_CHARACTERS)}\n\n[WebFetch output truncated at ${MAX_OUTPUT_CHARACTERS} characters. Fetch a narrower page or use a more targeted URL.]`

          // Handle content based on requested format and actual content type
          switch (params.format) {
            case "markdown":
              if (mime === "text/html") {
                const markdown = boundOutput(convertHTMLToMarkdown(content))
                return {
                  output: markdown,
                  title,
                  metadata: {},
                }
              }
              return { output: boundOutput(content), title, metadata: {} }

            case "text":
              if (mime === "text/html") {
                return { output: boundOutput(extractTextFromHTML(content)), title, metadata: {} }
              }
              return { output: boundOutput(content), title, metadata: {} }

            case "html":
              return { output: boundOutput(content), title, metadata: {} }

            default:
              return { output: boundOutput(content), title, metadata: {} }
          }
        }).pipe(Effect.orDie),
    }
  }),
)

function extractTextFromHTML(html: string) {
  let text = ""
  let skipDepth = 0

  const parser = new Parser({
    onopentag(name) {
      if (skipDepth > 0 || ["script", "style", "noscript", "iframe", "object", "embed"].includes(name)) {
        skipDepth++
      }
    },
    ontext(input) {
      if (skipDepth === 0) text += input
    },
    onclosetag() {
      if (skipDepth > 0) skipDepth--
    },
  })

  parser.write(html)
  parser.end()

  return text.trim()
}

function convertHTMLToMarkdown(html: string): string {
  const turndownService = new TurndownService({
    headingStyle: "atx",
    hr: "---",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
    emDelimiter: "*",
  })
  turndownService.remove(["script", "style", "meta", "link"])
  return turndownService.turndown(html)
}
