import { FSUtil } from "@stodex-ai/core/fs-util"
import { Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { createHash } from "node:crypto"
import { realpath } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

declare const STODEX_SOURCE_CLI: string | undefined

let embeddedUIPromise: Promise<Record<string, string> | null> | undefined
const localUIRoots = new WeakMap<Record<string, string>, string>()

export const csp = (hash = "") =>
  `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'${hash ? ` 'sha256-${hash}'` : ""}; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; media-src 'self' data: blob:; connect-src * data:; frame-src 'self' http: https:`
export const DEFAULT_CSP = csp()

export function themePreloadHash(body: string) {
  return body.match(/<script\b(?![^>]*\bsrc\s*=)[^>]*\bid=(['"])oc-theme-preload-script\1[^>]*>([\s\S]*?)<\/script>/i)
}

export function cspForHtml(body: string) {
  const match = themePreloadHash(body)
  return csp(match ? createHash("sha256").update(match[2]).digest("base64") : "")
}

export function embeddedUI(disableEmbeddedWebUi: boolean) {
  if (disableEmbeddedWebUi) return Promise.resolve(null)
  if (!embeddedUIPromise) {
    const discovery = (async () => {
      // A cached development host is an executable, but its UI belongs to the checkout.
      if (typeof STODEX_SOURCE_CLI === "string")
        return localUI(path.resolve(path.dirname(STODEX_SOURCE_CLI), "../../app/dist"))
      // @ts-expect-error - generated file at release build time
      const generated = await import("stodex-web-ui.gen.ts").catch(() => undefined)
      if (generated?.default?.["index.html"]) return generated.default as Record<string, string>
      return localUI(fileURLToPath(new URL("../../../../app/dist/", import.meta.url)))
    })()
    embeddedUIPromise = discovery
    // Vite may be replacing dist when the first browser connects. Share a hit,
    // but let the next request discover a build that has since become available.
    void discovery.then(files => { if (!files) embeddedUIPromise = undefined }, () => { embeddedUIPromise = undefined })
  }
  return embeddedUIPromise
}

export async function localUI(directory: string) {
  if (!(await Bun.file(path.join(directory, "index.html")).exists())) return null
  // Local assets are resolved live beneath this root by serveEmbeddedUIEffect.
  const result: Record<string, string> = { "index.html": path.join(directory, "index.html") }
  localUIRoots.set(result, await realpath(directory))
  return result
}

function notFound() {
  return HttpServerResponse.jsonUnsafe({ error: "Not Found" }, { status: 404 })
}

function embeddedUIResponse(file: string, body: Uint8Array) {
  const mime = FSUtil.mimeType(file)
  const headers = new Headers({ "content-type": mime })
  if (["stodex-html-preview.html", "stodex-html-preview.js"].includes(path.basename(file)))
    headers.set("cache-control", "no-store")
  if (mime.startsWith("text/html")) {
    headers.set("content-security-policy", path.basename(file) === "stodex-html-preview.html"
      ? "default-src 'none'; script-src 'unsafe-inline' http: https: data: blob:; style-src 'unsafe-inline' http: https: data:; img-src http: https: data: blob:; font-src http: https: data:; media-src http: https: data: blob:; connect-src http: https: data:; frame-src 'self' http: https: about:; base-uri 'none'; form-action 'none'"
      : cspForHtml(new TextDecoder().decode(body)))
    if (path.basename(file) === "stodex-html-preview.html") {
      headers.set("x-stodex-html-preview", "isolated-document")
    }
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
  services: { fs: FSUtil.Interface; disableEmbeddedWebUi: boolean },
) {
  return Effect.gen(function* () {
    const embeddedWebUI = yield* Effect.promise(() => embeddedUI(services.disableEmbeddedWebUi))
    const url = new URL(request.url.startsWith("/") ? `http://localhost${request.url}` : request.url)

    if (embeddedWebUI) return yield* serveEmbeddedUIEffect(url.pathname, services.fs, embeddedWebUI)

    return HttpServerResponse.text(
      services.disableEmbeddedWebUi ? "Stodex Web UI is disabled on this server." : "Stodex Web UI files are unavailable. Install the full package or build packages/app, then reload this page.",
      { status: 503, headers: { "cache-control": "no-store" } },
    )
  })
}
