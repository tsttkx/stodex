import { createHash } from "node:crypto"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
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

const uiApp = Effect.fn("test.uiApp")(function* (input?: {
  password?: string
  username?: string
  disableEmbeddedWebUi?: boolean
  client?: Layer.Layer<HttpClient.HttpClient>
}) {
  const directory = yield* tmpdirScoped()
  const fixtures = {
    "index.html": "<html><title>Stodex</title></html>",
    "assets/main.js": "export {}",
    "assets/main.css": "body {}",
    "assets/font.woff2": "font",
    "favicon.svg": "<svg/>",
    "site.webmanifest": "{}",
    "stodex-html-preview.html": "<!doctype html><script src='/stodex-html-preview.js'></script>",
    "stodex-html-preview.js": "parent.postMessage({type:'stodex-html-ready'}, '*')",
  }
  yield* Effect.promise(() => Promise.all(Object.entries(fixtures).map(([name, body]) => Bun.write(path.join(directory, name), body))))
  const files = yield* Effect.promise(() => localUI(directory))
  if (!files) throw new Error("Missing local Stodex UI fixture")
  const server = HttpRouter.toWebHandler(
    HttpRouter.use((router) =>
      Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        yield* router.add("GET", "/session/:sessionID", () =>
          Effect.succeed(HttpServerResponse.jsonUnsafe({ error: "Not Found" }, { status: 404 })),
        )
        yield* router.add("*", "/*", (request) => input?.disableEmbeddedWebUi
          ? serveUIEffect(request, { fs, disableEmbeddedWebUi: true })
          : serveEmbeddedUIEffect(new URL(request.url, "http://localhost").pathname, fs, files))
      }),
    ).pipe(
      Layer.provide(uiAuthorizationRouterMiddleware.layer.pipe(Layer.provide(authConfigLayer(input)))),
      Layer.provide([fsUtilLayer, input?.client ?? Layer.empty, HttpServer.layerServices]),
    ),
    { disableLogger: true },
  )
  yield* Effect.addFinalizer(() => Effect.promise(() => server.dispose()))
  return {
    request(input: string | URL | Request, init?: RequestInit) {
      return Effect.promise(() => Promise.resolve(server.handler(
        input instanceof Request ? input : new Request(new URL(input, "http://localhost"), init), HttpApiApp.context,
      )))
    },
  }
})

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
  it.live("isolates interactive HTML previews without relaxing the main application CSP", () =>
    Effect.gen(function* () {
      const server = yield* uiApp({ password: "preview-secret" })
      const preview = yield* server.request("/stodex-html-preview.html")
      const policy = preview.headers.get("content-security-policy") ?? ""
      expect(preview.status).toBe(200)
      expect(preview.headers.get("x-stodex-html-preview")).toBe("isolated-document")
      expect(policy).not.toContain("sandbox")
      expect(policy).not.toContain("allow-same-origin")
      expect(policy).toContain("script-src 'unsafe-inline' http: https: data: blob:")
      expect(preview.headers.get("cache-control")).toBe("no-store")
      const main = yield* server.request("/")
      const scripts = main.headers.get("content-security-policy")?.split(";").find(value => value.trim().startsWith("script-src"))
      expect(scripts).toBe(" script-src 'self' 'wasm-unsafe-eval'")
      const bootstrap = yield* server.request("/stodex-html-preview.js")
      expect(bootstrap.status).toBe(200)
      expect(bootstrap.headers.get("cache-control")).toBe("no-store")
      expect(yield* responseText(bootstrap)).toContain("stodex-html-ready")
    }),
  )
  it.live("a server without Web assets stays local even for a credentialed session link", () =>
    Effect.gen(function* () {
      const requests: string[] = []
      const server = yield* uiApp({
        disableEmbeddedWebUi: true,
        client: httpClient(new Response("<title>Foreign site</title>"), request => requests.push(request.url)),
      })
      const response = yield* server.request("/?auth_token=private-test-token&directory=private-project&session=ses_example")
      expect(requests).toEqual([])
      expect(response.status).toBe(503)
      expect(yield* responseText(response)).toContain("Stodex Web UI")
    }),
  )

  it.live("a development host discovers a local Web build after an initial miss in the same process", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      // Use the same checkout define as the cached Session host. Each bundle
      // owns its discovery cache; the real checkout's Web build stays in place.
      const build = yield* Effect.promise(() => Bun.build({
        entrypoints: [fileURLToPath(new URL("../../src/server/shared/ui.ts", import.meta.url))],
        outdir: path.join(directory, "host"),
        target: "bun",
        define: { STODEX_SOURCE_CLI: JSON.stringify(path.join(directory, "packages/stodex/src/cli.ts")) },
      }))
      if (!build.success) throw new AggregateError(build.logs, "UI discovery fixture failed to build")
      const host: Pick<typeof import("../../src/server/shared/ui"), "embeddedUI"> = yield* Effect.promise(() =>
        import(pathToFileURL(build.outputs[0]!.path).href))
      expect(yield* Effect.promise(() => host.embeddedUI(false))).toBeNull()
      const index = path.join(directory, "packages/app/dist/index.html")
      yield* Effect.promise(() => Bun.write(index, "<title>Stodex</title>"))
      const files = yield* Effect.promise(() => host.embeddedUI(false))
      expect(files?.["index.html"]).toBe(index)
      expect(yield* Effect.promise(() => host.embeddedUI(false))).toBe(files)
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
      const server = yield* uiApp({ disableEmbeddedWebUi: true })
      const response = yield* server.request("/session/ses_nope")

      expect(response.status).toBe(404)
      expect(yield* Effect.promise(() => response.json())).toEqual({ error: "Not Found" })
    }),
  )

  it.live("serves the app shell and assets before the browser can attach API credentials", () =>
    Effect.gen(function* () {
      const server = yield* uiApp({ password: "secret" })
      const paths = [
        "/",
        "/assets/main.js",
        "/assets/main.css",
        "/assets/font.woff2",
        "/favicon.svg",
        "/new-session",
        "/server/local/session/ses_existing",
      ]
      const responses = yield* Effect.all(paths.flatMap(path =>
        ["GET", "HEAD"].map(method => server.request(path, { method }))
      ), { concurrency: 4 })
      for (const response of responses) {
        expect(response.status).toBe(200)
        yield* Effect.promise(() => response.arrayBuffer())
      }
    }),
  )

  it.live("requires server password for non-read requests to the UI fallback", () =>
    Effect.gen(function* () {
      const server = yield* uiApp({ password: "secret", username: "stodex", disableEmbeddedWebUi: true })
      const response = yield* server.request("/", { method: "POST" })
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

  it.live("accepts auth token for the local web UI", () =>
    Effect.gen(function* () {
      const server = yield* uiApp({ password: "secret", username: "stodex" })
      const response = yield* server.request(`/?auth_token=${btoa("stodex:secret")}`)
      expect(response.status).toBe(200)
      expect(yield* responseText(response)).toBe("<html><title>Stodex</title></html>")
    }),
  )

  for (const password of ["secret", "sec:ret"]) {
    it.live(`accepts basic auth for the web UI with password ${password}`, () => Effect.gen(function* () {
      const server = yield* uiApp({ password, username: "stodex" })
      const response = yield* server.request("/", { headers: { authorization: `Basic ${btoa("stodex:" + password)}` } })
      expect(response.status).toBe(200)
    }))
  }

  it.live("serves the local PWA manifest without auth even when a server password is set", () =>
    Effect.gen(function* () {
      const server = yield* uiApp({ password: "secret" })
      const response = yield* server.request("/site.webmanifest")
      expect(response.status).toBe(200)
      expect(yield* responseText(response)).toBe("{}")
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
