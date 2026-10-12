import { createHash } from "node:crypto"
import path from "node:path"
import { symlink } from "node:fs/promises"
import { describe, expect } from "bun:test"
import { Flag } from "@stodex-ai/core/flag/flag"
import { ConfigProvider, Effect, Layer, Option } from "effect"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/unstable/http"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { CrossSpawnSpawner } from "@stodex-ai/core/cross-spawn-spawner"
import { RuntimeFlags } from "../../src/effect/runtime-flags"
import { ServerAuth } from "../../src/server/auth"
import { uiAuthorizationRouterMiddleware } from "../../src/server/routes/instance/httpapi/middleware/authorization"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { localUI, serveEmbeddedUIEffect, serveUIEffect } from "../../src/server/shared/ui"
import { testEffect } from "../lib/effect"
import { tmpdirScoped } from "../fixture/fixture"

const testStateLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const original = {
      STODEX_SERVER_PASSWORD: Flag.STODEX_SERVER_PASSWORD,
      STODEX_SERVER_USERNAME: Flag.STODEX_SERVER_USERNAME,
      envPassword: process.env.STODEX_SERVER_PASSWORD,
      envUsername: process.env.STODEX_SERVER_USERNAME,
    }

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        Flag.STODEX_SERVER_PASSWORD = original.STODEX_SERVER_PASSWORD
        Flag.STODEX_SERVER_USERNAME = original.STODEX_SERVER_USERNAME
        restoreEnv("STODEX_SERVER_PASSWORD", original.envPassword)
        restoreEnv("STODEX_SERVER_USERNAME", original.envUsername)
      }),
    )
  }),
)

const fsUtilLayer = AppNodeBuilder.build(FSUtil.node)
const it = testEffect(
  Layer.mergeAll(testStateLayer, fsUtilLayer, AppNodeBuilder.build(CrossSpawnSpawner.node), RuntimeFlags.layer()),
)

function authConfigLayer(input?: { password?: string; username?: string }) {
  return ServerAuth.Config.configLayer({
    password: input?.password === undefined ? Option.none() : Option.some(input.password),
    username: input?.username ?? "stodex",
  })
}

function restoreEnv(key: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[key]
    return
  }
  process.env[key] = value
}

function app(input?: { password?: string; username?: string }) {
  const handler = HttpRouter.toWebHandler(
    HttpApiApp.routes.pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            STODEX_SERVER_PASSWORD: input?.password,
            STODEX_SERVER_USERNAME: input?.username,
          }),
        ),
      ),
    ),
    { disableLogger: true },
  ).handler
  return {
    request(input: string | URL | Request, init?: RequestInit) {
      return Effect.promise(() =>
        Promise.resolve(
          handler(
            input instanceof Request ? input : new Request(new URL(input, "http://localhost"), init),
            HttpApiApp.context,
          ),
        ),
      )
    },
  }
}

function uiApp(input?: {
  password?: string
  username?: string
  client?: Layer.Layer<HttpClient.HttpClient>
  disableEmbeddedWebUi?: boolean
}) {
  const handler = HttpRouter.toWebHandler(
    HttpRouter.use((router) =>
      Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        const client = yield* HttpClient.HttpClient
        const flags = yield* RuntimeFlags.Service
        yield* router.add("*", "/*", (request) =>
          serveUIEffect(request, { fs, client, disableEmbeddedWebUi: flags.disableEmbeddedWebUi }),
        )
      }),
    ).pipe(
      Layer.provide(uiAuthorizationRouterMiddleware.layer.pipe(Layer.provide(authConfigLayer(input)))),
      Layer.provide([
        fsUtilLayer,
        input?.client ?? httpClient(new Response("ui")),
        RuntimeFlags.layer({ disableEmbeddedWebUi: input?.disableEmbeddedWebUi ?? false }),
        HttpServer.layerServices,
      ]),
    ),
    { disableLogger: true },
  ).handler
  return {
    request(input: string | URL | Request, init?: RequestInit) {
      return Effect.promise(() =>
        Promise.resolve(
          handler(
            input instanceof Request ? input : new Request(new URL(input, "http://localhost"), init),
            HttpApiApp.context,
          ),
        ),
      )
    },
  }
}

function routeOrderingApp() {
  let proxiedUrl: string | undefined
  const handler = HttpRouter.toWebHandler(
    HttpRouter.use((router) =>
      Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        const client = yield* HttpClient.HttpClient
        const flags = yield* RuntimeFlags.Service
        yield* router.add("GET", "/session/:sessionID", () =>
          Effect.succeed(HttpServerResponse.jsonUnsafe({ error: "Not Found" }, { status: 404 })),
        )
        yield* router.add("*", "/*", (request) =>
          serveUIEffect(request, { fs, client, disableEmbeddedWebUi: flags.disableEmbeddedWebUi }),
        )
      }),
    ).pipe(
      Layer.provide([
        fsUtilLayer,
        RuntimeFlags.layer({ disableEmbeddedWebUi: true }),
        httpClient(new Response("ui"), (request) => {
          proxiedUrl = request.url
        }),
        HttpServer.layerServices,
      ]),
    ),
    { disableLogger: true },
  ).handler
  return {
    proxiedUrl: () => proxiedUrl,
    request(input: string | URL | Request, init?: RequestInit) {
      return Effect.promise(() =>
        Promise.resolve(
          handler(
            input instanceof Request ? input : new Request(new URL(input, "http://localhost"), init),
            HttpApiApp.context,
          ),
        ),
      )
    },
  }
}

function httpClient(response: Response, onRequest?: (request: HttpClientRequest.HttpClientRequest) => void) {
  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      onRequest?.(request)
      return Effect.succeed(HttpClientResponse.fromWeb(request, response))
    }),
  )
}

function responseText(response: Response) {
  return Effect.promise(() => response.text())
}

describe("HttpApi UI fallback", () => {
  it.live("keeps local server credentials out of the public asset proxy", () =>
    Effect.gen(function* () {
      const requests: HttpClientRequest.HttpClientRequest[] = []
      const response = yield* uiApp({
        password: "local-server-password",
        disableEmbeddedWebUi: true,
        client: httpClient(new Response("asset"), (request) => requests.push(request)),
      }).request("/assets/main.js", {
        headers: {
          authorization: `Basic ${btoa("stodex:local-server-password")}`,
          cookie: "local-session=private",
          referer: `http://localhost/?auth_token=${btoa("stodex:local-server-password")}`,
        },
      })
      expect(response.status).toBe(200)
      expect(requests).toHaveLength(1)
      expect(requests[0]?.headers.authorization).toBeUndefined()
      expect(requests[0]?.headers.cookie).toBeUndefined()
      expect(requests[0]?.headers.referer).toBeUndefined()
    }),
  )

  it.live("keeps query authentication local while preserving asset query parameters", () =>
    Effect.gen(function* () {
      const requests: string[] = []
      const token = btoa("stodex:local-server-password")
      const response = yield* uiApp({
        password: "local-server-password",
        disableEmbeddedWebUi: true,
        client: httpClient(new Response("asset"), (request) =>
          requests.push(HttpClientRequest.toUrl(request).pipe(Option.getOrThrow).href),
        ),
      }).request(`/assets/main.js?auth_token=${token}&version=2&auth_token=${token}`)
      expect(response.status).toBe(200)
      expect(requests).toEqual(["https://app.opencode.ai/assets/main.js?version=2"])
    }),
  )

  for (const path of ["//other.invalid/asset.js", "///other.invalid/asset.js", "/assets/main.js?version=2&mode=dark"]) {
    it.live(`keeps the UI upstream origin and query for ${path}`, () =>
      Effect.gen(function* () {
        const requests: string[] = []
        const response = yield* uiApp({
          disableEmbeddedWebUi: true,
          client: httpClient(new Response("asset"), (request) =>
            requests.push(HttpClientRequest.toUrl(request).pipe(Option.getOrThrow).href),
          ),
        }).request(new Request(`http://localhost${path}`))
        expect(response.status).toBe(200)
        expect(requests).toEqual([`https://app.opencode.ai${path}`])
        expect(yield* responseText(response)).toBe("asset")
      }),
    )
  }

  it.live("serves the web UI through the HTTP API app", () =>
    Effect.gen(function* () {
      let proxiedUrl: string | undefined

      const response = yield* uiApp({
        disableEmbeddedWebUi: true,
        client: httpClient(
          new Response("<html>stodex</html>", { headers: { "content-type": "text/html" } }),
          (request) => {
            proxiedUrl = request.url
          },
        ),
      }).request("/")

      expect(response.status).toBe(200)
      expect(response.headers.get("content-type")).toContain("text/html")
      expect(yield* responseText(response)).toBe("<html>stodex</html>")
      expect(proxiedUrl).toBe("https://app.opencode.ai/")
    }),
  )

  it.live("strips upstream transfer encoding headers from proxied assets", () =>
    Effect.gen(function* () {
      let proxiedUrl: string | undefined

      const response = yield* Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        const client = yield* HttpClient.HttpClient
        const flags = yield* RuntimeFlags.Service
        return yield* serveUIEffect(HttpServerRequest.fromWeb(new Request("http://localhost/assets/app.js")), {
          fs,
          client,
          disableEmbeddedWebUi: flags.disableEmbeddedWebUi,
        })
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            RuntimeFlags.layer({ disableEmbeddedWebUi: true }),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) => {
                proxiedUrl = request.url
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    new Response("console.log('ok')", {
                      headers: {
                        "content-encoding": "br",
                        "content-length": "999",
                        "content-type": "text/javascript",
                      },
                    }),
                  ),
                )
              }),
            ),
          ),
        ),
        Effect.map(HttpServerResponse.toWeb),
      )

      expect(response.status).toBe(200)
      expect(proxiedUrl).toBe("https://app.opencode.ai/assets/app.js")
      expect(response.headers.get("content-encoding")).toBeNull()
      expect(response.headers.get("content-length")).not.toBe("999")
      expect(response.headers.get("content-type")).toContain("text/javascript")
      expect(yield* responseText(response)).toBe("console.log('ok')")
    }),
  )

  // Regression for #25698 (Ope): upstream `transfer-encoding: chunked` was
  // forwarded through the proxy while the proxy itself re-frames the body,
  // causing browsers to fail with `ERR_INVALID_CHUNKED_ENCODING`.
  it.live("strips upstream transfer-encoding header from proxied assets", () =>
    Effect.gen(function* () {
      const response = yield* Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        const client = yield* HttpClient.HttpClient
        const flags = yield* RuntimeFlags.Service
        return yield* serveUIEffect(HttpServerRequest.fromWeb(new Request("http://localhost/")), {
          fs,
          client,
          disableEmbeddedWebUi: flags.disableEmbeddedWebUi,
        })
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            RuntimeFlags.layer({ disableEmbeddedWebUi: true }),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    new Response("<html>stodex</html>", {
                      headers: {
                        "transfer-encoding": "chunked",
                        "content-type": "text/html",
                      },
                    }),
                  ),
                ),
              ),
            ),
          ),
        ),
        Effect.map(HttpServerResponse.toWeb),
      )

      expect(response.status).toBe(200)
      expect(response.headers.get("transfer-encoding")).toBeNull()
      expect(yield* responseText(response)).toBe("<html>stodex</html>")
    }),
  )

  it.live("serves embedded UI assets when Bun can read them but access reports missing", () =>
    Effect.gen(function* () {
      let readPath: string | undefined

      const fs = yield* FSUtil.Service
      const response = yield* serveEmbeddedUIEffect(
        "/assets/app.js",
        {
          ...fs,
          existsSafe: () => Effect.die("embedded UI should not rely on filesystem access checks"),
          readFile: (path) => {
            readPath = path
            return path === "/$bunfs/root/assets/app.js"
              ? Effect.succeed(new TextEncoder().encode("console.log('embedded')"))
              : Effect.die(`unexpected embedded UI path: ${path}`)
          },
        },
        { "assets/app.js": "/$bunfs/root/assets/app.js" },
      ).pipe(Effect.map(HttpServerResponse.toWeb))

      expect(response.status).toBe(200)
      expect(readPath).toBe("/$bunfs/root/assets/app.js")
      expect(response.headers.get("content-type")).toContain("text/javascript")
      expect(yield* responseText(response)).toBe("console.log('embedded')")
    }),
  )

  it.live("serves newly promoted local assets with the same cached inventory and keeps SPA routes", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const fs = yield* FSUtil.Service
      yield* Effect.promise(() => Bun.write(path.join(directory, "index.html"), "<html>old</html>"))
      const files = yield* Effect.promise(() => localUI(directory))
      expect(files).not.toBeNull()
      if (!files) throw new Error("missing local UI fixture")
      yield* Effect.promise(() => Bun.write(path.join(directory, "assets", "new.js"), "export const promoted = true"))
      yield* Effect.promise(() =>
        Bun.write(path.join(directory, "index.html"), '<html><script src="/assets/new.js"></script></html>'),
      )
      expect(files["assets/new.js"]).toBeUndefined()
      const asset = yield* serveEmbeddedUIEffect("/assets/new.js", fs, files).pipe(Effect.map(HttpServerResponse.toWeb))
      expect(asset.status).toBe(200)
      expect(asset.headers.get("content-type")).toContain("javascript")
      expect(yield* responseText(asset)).toBe("export const promoted = true")
      const route = yield* serveEmbeddedUIEffect("/server/local/session/ses_test", fs, files).pipe(
        Effect.map(HttpServerResponse.toWeb),
      )
      expect(route.status).toBe(200)
      expect(route.headers.get("content-security-policy")).toContain("default-src 'self'")
      expect(yield* responseText(route)).toContain("/assets/new.js")
    }),
  )

  it.live("returns real 404s for absent assets, source maps, malformed paths and local junction escapes", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const outside = yield* tmpdirScoped()
      const fs = yield* FSUtil.Service
      yield* Effect.promise(() => Bun.write(path.join(directory, "index.html"), "<html>shell</html>"))
      yield* Effect.promise(() => Bun.write(path.join(directory, "assets", "app.js.map"), "private source"))
      yield* Effect.promise(() => Bun.write(path.join(outside, "outside.js"), "outside root"))
      const files = yield* Effect.promise(() => localUI(directory))
      if (!files) throw new Error("missing local UI fixture")
      yield* Effect.promise(() =>
        symlink(outside, path.join(directory, "escape"), process.platform === "win32" ? "junction" : "dir"),
      )
      for (const requestPath of [
        "/assets/missing.js",
        "/missing.css",
        "/assets/app.js.map",
        "/%",
        "/%2e%2e/outside.js",
        "/%5coutside.js",
        "/C:/outside.js",
        "/escape/outside.js",
      ]) {
        const response = yield* serveEmbeddedUIEffect(requestPath, fs, files).pipe(Effect.map(HttpServerResponse.toWeb))
        expect(response.status).toBe(404)
        expect(yield* responseText(response)).not.toContain("outside root")
      }
      const embedded = yield* serveEmbeddedUIEffect("/assets/missing.js", fs, {
        "index.html": path.join(directory, "index.html"),
      }).pipe(Effect.map(HttpServerResponse.toWeb))
      expect(embedded.status).toBe(404)
    }),
  )

  it.live("allows terminal wasm, theme preload and sandboxed browser frames without enabling remote scripts", () =>
    Effect.gen(function* () {
      const script = 'document.documentElement.dataset.theme = "dark"'

      const fs = yield* FSUtil.Service
      const response = yield* serveEmbeddedUIEffect(
        "/",
        {
          ...fs,
          readFile: (path) => {
            return path === "/$bunfs/root/index.html"
              ? Effect.succeed(
                  new TextEncoder().encode(
                    `<html><head><script id="oc-theme-preload-script">${script}</script></head></html>`,
                  ),
                )
              : Effect.die(`unexpected embedded UI path: ${path}`)
          },
        },
        { "index.html": "/$bunfs/root/index.html" },
      ).pipe(Effect.map(HttpServerResponse.toWeb))

      const csp = response.headers.get("content-security-policy") ?? ""
      expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'")
      expect(csp).toContain(`'sha256-${createHash("sha256").update(script).digest("base64")}'`)
      expect(csp).toContain("connect-src * data:")
      expect(csp).toContain("frame-src 'self' http: https:")
      expect(csp.split(";").find((directive) => directive.trim().startsWith("script-src"))).toBe(
        ` script-src 'self' 'wasm-unsafe-eval' 'sha256-${createHash("sha256").update(script).digest("base64")}'`,
      )
    }),
  )

  it.live("keeps matched API routes ahead of the UI fallback", () =>
    Effect.gen(function* () {
      const server = routeOrderingApp()
      const response = yield* server.request("/session/ses_nope")

      expect(response.status).toBe(404)
      expect(server.proxiedUrl()).toBeUndefined()
    }),
  )

  it.live("serves the app shell and assets before the browser can attach API credentials", () =>
    Effect.gen(function* () {
      const server = uiApp({ password: "secret", disableEmbeddedWebUi: true })
      for (const path of [
        "/",
        "/assets/main.js",
        "/assets/main.css",
        "/assets/font.woff2",
        "/favicon.svg",
        "/new-session",
        "/server/local/session/ses_existing",
      ]) {
        expect((yield* server.request(path)).status).toBe(200)
        expect((yield* server.request(path, { method: "HEAD" })).status).toBe(200)
      }
    }),
  )

  it.live("requires server password for non-read requests to the UI fallback", () =>
    Effect.gen(function* () {
      const response = yield* uiApp({
        password: "secret",
        username: "stodex",
        disableEmbeddedWebUi: true,
      }).request("/", { method: "POST" })

      expect(response.status).toBe(401)
      expect(response.headers.get("www-authenticate")).toBe('Basic realm="Secure Area"')
    }),
  )

  it.live("keeps API data and documentation protected while the app shell is public", () =>
    Effect.gen(function* () {
      const server = app({ password: "secret", username: "stodex" })
      for (const path of ["/session", "/api/session", "/config", "/doc"]) {
        expect((yield* server.request(path)).status).toBe(401)
      }
    }),
  )

  it.live("accepts auth token for the web UI", () =>
    Effect.gen(function* () {
      const response = yield* uiApp({
        password: "secret",
        username: "stodex",
        disableEmbeddedWebUi: true,
        client: httpClient(new Response("<html>stodex</html>", { headers: { "content-type": "text/html" } })),
      }).request(`/?auth_token=${btoa("stodex:secret")}`)

      expect(response.status).toBe(200)
      expect(yield* responseText(response)).toBe("<html>stodex</html>")
    }),
  )

  it.live("accepts basic auth for the web UI", () =>
    Effect.gen(function* () {
      const response = yield* uiApp({
        password: "secret",
        username: "stodex",
        disableEmbeddedWebUi: true,
      }).request("/", {
        headers: { authorization: `Basic ${btoa("stodex:secret")}` },
      })

      expect(response.status).toBe(200)
    }),
  )

  it.live("accepts basic auth passwords containing colons for the web UI", () =>
    Effect.gen(function* () {
      const response = yield* uiApp({
        password: "sec:ret",
        username: "stodex",
        disableEmbeddedWebUi: true,
      }).request("/", {
        headers: { authorization: `Basic ${btoa("stodex:sec:ret")}` },
      })

      expect(response.status).toBe(200)
    }),
  )

  // Regression for #25698 (Ope): the browser fetches the PWA manifest and
  // its icons via flows that don't carry app-managed credentials (the
  // `<link rel="manifest">` request is not under page-auth control), so the
  // server returning 401 breaks PWA install. These specific public assets
  // should bypass auth.
  it.live("serves the PWA manifest without auth even when a server password is set", () =>
    Effect.gen(function* () {
      for (const path of ["/site.webmanifest", "/web-app-manifest-192x192.png", "/web-app-manifest-512x512.png"]) {
        const response = yield* uiApp({
          password: "secret",
          username: "stodex",
          disableEmbeddedWebUi: true,
          client: httpClient(new Response("ok")),
        }).request(path)
        expect(response.status).not.toBe(401)
      }
    }),
  )

  it.live("allows web UI preflight without auth", () =>
    Effect.gen(function* () {
      const response = yield* app({ password: "secret", username: "stodex" }).request("/", {
        method: "OPTIONS",
        headers: {
          origin: "http://localhost:3000",
          "access-control-request-method": "GET",
        },
      })

      expect(response.status).toBe(204)
      expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:3000")
    }),
  )
})
