import { FSUtil } from "@stodex-ai/core/fs-util"
import { Effect, Stream } from "effect"
import { HttpBody, HttpClient, HttpClientRequest, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { createHash } from "node:crypto"
import { realpath } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { ProxyUtil } from "../proxy-util"

declare const STODEX_SOURCE_CLI: string | undefined

let embeddedUIPromise: Promise<Record<string, string> | null> | undefined
const localUIRoots = new WeakMap<Record<string, string>, string>()

export const UI_UPSTREAM = new URL("https://app.opencode.ai")

export const csp = (hash = "") =>
  `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'${hash ? ` 'sha256-${hash}'` : ""}; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; media-src 'self' data:; connect-src * data:; frame-src 'self' http: https:`
export const DEFAULT_CSP = csp()

export function themePreloadHash(body: string) {
  return body.match(/<script\b(?![^>]*\bsrc\s*=)[^>]*\bid=(['"])oc-theme-preload-script\1[^>]*>([\s\S]*?)<\/script>/i)
}

export function cspForHtml(body: string) {
  const match = themePreloadHash(body)
  return csp(match ? createHash("sha256").update(match[2]).digest("base64") : "")
}

function requestBody(request: HttpServerRequest.HttpServerRequest) {
  if (request.method === "GET" || request.method === "HEAD") return HttpBody.empty
  const len = request.headers["content-length"]
  return HttpBody.stream(request.stream, request.headers["content-type"], len === undefined ? undefined : Number(len))
}

function proxyResponseHeaders(headers: Record<string, string>) {
  const result = new Headers(headers)
  // FetchHttpClient exposes decoded response bodies, so forwarding upstream
  // transfer metadata makes browsers decode already-decoded assets again.
  result.delete("content-encoding")
  result.delete("content-length")
  result.delete("transfer-encoding")
  return result
}

export function upstreamURL(path: string, search = "") {
  const url = new URL(UI_UPSTREAM)
  url.pathname = path
  url.search = search
  return url.toString()
}

export function embeddedUI(disableEmbeddedWebUi: boolean) {
  if (disableEmbeddedWebUi) return Promise.resolve(null)
  return (embeddedUIPromise ??= (async () => {
    // @ts-expect-error - generated file at build time
    const generated = await import("stodex-web-ui.gen.ts").catch(() => undefined)
    if (generated) return generated.default as Record<string, string>
    // Source and cached development hosts serve the same locally built Web UI.
    return localUI(
      fileURLToPath(
        typeof STODEX_SOURCE_CLI === "string"
          ? new URL("../../app/dist/", pathToFileURL(STODEX_SOURCE_CLI))
          : new URL("../../../../app/dist/", import.meta.url),
      ),
    )
  })())
}

export async function localUI(directory: string) {
  if (!(await Bun.file(path.join(directory, "index.html")).exists())) return null
  const files = await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: directory, onlyFiles: true }))
  const result = Object.fromEntries(
    files
      .filter((file) => !file.endsWith(".map"))
      .map((file) => [file.replaceAll("\\", "/"), path.join(directory, file)]),
  )
  localUIRoots.set(result, await realpath(directory))
  return result
}

function notFound() {
  return HttpServerResponse.jsonUnsafe({ error: "Not Found" }, { status: 404 })
}

function embeddedUIResponse(file: string, body: Uint8Array) {
  const mime = FSUtil.mimeType(file)
  const headers = new Headers({ "content-type": mime })
  if (mime.startsWith("text/html")) {
    headers.set("content-security-policy", cspForHtml(new TextDecoder().decode(body)))
  }
  return HttpServerResponse.raw(body, { headers })
}

export function serveEmbeddedUIEffect(
  requestPath: string,
  fs: FSUtil.Interface,
  embeddedWebUI: Record<string, string>,
) {
  return Effect.gen(function* () {
    const key = yield* Effect.try({
      try: () => decodeURIComponent(requestPath).replace(/^\//, ""),
      catch: () => undefined,
    }).pipe(Effect.catch(() => Effect.void))
    if (
      key === undefined ||
      /[\\:\u0000-\u001f\u007f]/.test(key) ||
      key.startsWith("/") ||
      key.split("/").some((segment) => segment === "." || segment === "..") ||
      key.toLowerCase().endsWith(".map")
    )
      return notFound()
    const asset = /^assets(?:\/|$)/.test(key) || path.posix.extname(key) !== ""
    const root = localUIRoots.get(embeddedWebUI)
    if (root) {
      // A local index is read live. Resolve newly promoted hashed assets from
      // the same root, without retaining a stale inventory or rescanning it.
      const candidate = yield* fs
        .realPath(path.join(root, key || "index.html"))
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.void))
      if (!candidate && asset) return notFound()
      const file = candidate ?? (yield* fs.realPath(path.join(root, "index.html")))
      const relative = path.relative(root, file)
      if (relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) return notFound()
      if (!(yield* fs.isFile(file))) return notFound()
      return embeddedUIResponse(file, yield* fs.readFile(file))
    }
    const file = Object.hasOwn(embeddedWebUI, key)
      ? embeddedWebUI[key]
      : asset
        ? undefined
        : embeddedWebUI["index.html"]
    if (!file) return notFound()
    return embeddedUIResponse(file, yield* fs.readFile(file))
  }).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(notFound())))
}

export function serveUIEffect(
  request: HttpServerRequest.HttpServerRequest,
  services: { fs: FSUtil.Interface; client: HttpClient.HttpClient; disableEmbeddedWebUi: boolean },
) {
  return Effect.gen(function* () {
    const embeddedWebUI = yield* Effect.promise(() => embeddedUI(services.disableEmbeddedWebUi))
    const url = new URL(request.url.startsWith("/") ? `http://localhost${request.url}` : request.url)

    if (embeddedWebUI) return yield* serveEmbeddedUIEffect(url.pathname, services.fs, embeddedWebUI)

    url.searchParams.delete("auth_token")
    const requestHeaders = ProxyUtil.headers(request.headers, { host: UI_UPSTREAM.host })
    for (const name of ["authorization", "cookie", "referer"]) requestHeaders.delete(name)
    const response = yield* services.client.execute(
      HttpClientRequest.make(request.method)(upstreamURL(url.pathname, url.search), {
        headers: requestHeaders,
        body: requestBody(request),
      }),
    )
    const headers = proxyResponseHeaders(response.headers)

    if (response.headers["content-type"]?.includes("text/html")) {
      const body = yield* response.text
      headers.set("Content-Security-Policy", cspForHtml(body))
      return HttpServerResponse.text(body, { status: response.status, headers })
    }

    headers.set("Content-Security-Policy", csp())
    return HttpServerResponse.stream(response.stream.pipe(Stream.catchCause(() => Stream.empty)), {
      status: response.status,
      headers,
    })
  })
}
