import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { Database } from "@stodex-ai/core/database/database"
import { EventV2 } from "@stodex-ai/core/event"
import { SessionV2 } from "@stodex-ai/core/session"
import { NodeHttpServer } from "@effect/platform-node"
import { createStodexClient } from "@stodex-ai/sdk"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { Global } from "@stodex-ai/core/global"
import { MoveSession } from "@stodex-ai/core/control-plane/move-session"
import { expect } from "bun:test"
import { Context, Deferred, Effect, Layer, Option } from "effect"
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { createServer } from "node:http"
import path from "node:path"
import { Auth } from "../../src/auth"
import { Config } from "../../src/config/config"
import { EffectBridge } from "../../src/effect/bridge"
import { Installation } from "../../src/installation"
import { CodexAuthPlugin } from "../../src/plugin/openai/codex"
import { ServerAuth } from "../../src/server/auth"
import { RootHttpApi } from "../../src/server/routes/instance/httpapi/api"
import { controlHandlers } from "../../src/server/routes/instance/httpapi/handlers/control"
import { controlPlaneHandlers } from "../../src/server/routes/instance/httpapi/handlers/control-plane"
import { globalHandlers } from "../../src/server/routes/instance/httpapi/handlers/global"
import { webConnectionHandlers } from "../../src/server/routes/instance/httpapi/handlers/web-connection"
import { nativeHandlers } from "../../src/server/routes/instance/httpapi/handlers/native"
import { NativeDirectoryPicker } from "../../src/server/native-directory-picker"
import { NativeFileActions } from "../../src/server/native-file-actions"
import { authorizationLayer } from "../../src/server/routes/instance/httpapi/middleware/authorization"
import { schemaErrorLayer } from "../../src/server/routes/instance/httpapi/middleware/schema-error"
import { awaitWithTimeout, testEffect } from "../lib/effect"

const apiLayer = HttpRouter.serve(
  HttpApiBuilder.layer(RootHttpApi).pipe(
    Layer.provide([controlHandlers, controlPlaneHandlers, globalHandlers, nativeHandlers, webConnectionHandlers]),
    Layer.provide(NativeDirectoryPicker.layer),
    Layer.provide(NativeFileActions.layer),
    // These control-plane fixtures do not submit Web prompts.
    Layer.provide(AppNodeBuilder.build(Database.node)),
    Layer.provide(Layer.mock(EventV2.Service)({})),
    Layer.provide(
      Layer.mock(SessionV2.Service)({
        revert: {
          stage: () => Effect.die("Session revert is not used by this route fixture"),
          clear: () => Effect.die("Session revert is not used by this route fixture"),
          commit: () => Effect.die("Session revert is not used by this route fixture"),
        },
      }),
    ),
    Layer.provide([authorizationLayer, schemaErrorLayer]),
    // The production root handlers have an opaque request-context boundary.
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
    HttpRouter.provideRequest(Layer.succeedContext(Context.empty() as Context.Context<unknown>)),
  ),
  { disableListenLog: true, disableLogger: true },
).pipe(
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provideMerge(LayerNode.compile(LayerNode.group([Auth.node, FSUtil.node]))),
  Layer.provide(Layer.mock(Config.Service)({})),
  Layer.provide(Layer.mock(Installation.Service)({})),
  Layer.provide(Layer.mock(MoveSession.Service)({})),
  Layer.provide(ServerAuth.Config.configLayer({ password: Option.none(), username: "stodex" })),
)
const it = testEffect(apiLayer)

const prepare = Effect.gen(function* () {
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const prior = process.env.STODEX_AUTH_CONTENT
      delete process.env.STODEX_AUTH_CONTENT
      return prior
    }),
    (prior) =>
      Effect.sync(() => {
        if (prior === undefined) delete process.env.STODEX_AUTH_CONTENT
        else process.env.STODEX_AUTH_CONTENT = prior
      }),
  )
  const fs = yield* FSUtil.Service
  const file = path.join(Global.Path.data, "auth.json")
  yield* Effect.acquireRelease(fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined)), (prior) =>
    (prior === undefined ? fs.remove(file, { force: true }) : fs.writeFileString(file, prior)).pipe(Effect.orDie),
  )
  yield* fs.writeJson(file, {})
  const auth = yield* Auth.Service
  const server = yield* HttpServer.HttpServer
  const client = createStodexClient({ baseUrl: HttpServer.formatAddress(server.address) })
  const publicClient = yield* Effect.promise(async () => {
    const { createStodexClient } = await import("@stodex-ai/sdk/v2")
    return createStodexClient({ baseUrl: HttpServer.formatAddress(server.address) })
  })
  return { auth, client, publicClient, fs, file }
})

const old = { type: "oauth" as const, refresh: "refresh-old", access: "", expires: 0, accountId: "account-old" }

it.live("conditional auth writes have one winner and preserve unrelated credentials", () =>
  Effect.gen(function* () {
    const fixture = yield* prepare
    yield* fixture.auth.set("openai", old)
    yield* fixture.auth.set("other", { type: "api", key: "unrelated" })
    const updates = ["first", "second"].map((access) => ({ ...old, access, refresh: `refresh-${access}` }))
    const responses = yield* Effect.all(
      updates.map((body) =>
        Effect.promise(() =>
          fixture.publicClient.auth.set(
            { providerID: "openai", "if-match": Auth.oauthFingerprint(old), auth: body },
            { throwOnError: true },
          ),
        ),
      ),
      { concurrency: "unbounded" },
    )
    expect(responses.filter((response) => response.data)).toHaveLength(1)
    expect(responses.filter((response) => !response.data)).toHaveLength(1)
    expect(yield* fixture.auth.get("openai")).toEqual(updates[responses.findIndex((response) => response.data)])
    expect(yield* fixture.auth.get("other")).toEqual({ type: "api", key: "unrelated" })
    const unconditional = yield* Effect.promise(() =>
      fixture.client.auth.set({ path: { id: "openai" }, body: { type: "api", key: "replacement" } }),
    )
    expect(unconditional.data).toBe(true)
    expect(yield* fixture.auth.get("openai")).toEqual({ type: "api", key: "replacement" })
  }),
)

it.live("conditional refresh cannot recreate logout or overwrite an API-key login", () =>
  Effect.gen(function* () {
    const fixture = yield* prepare
    for (const replacement of [undefined, { type: "api" as const, key: "replacement" }]) {
      if (replacement) yield* fixture.auth.set("openai", replacement)
      else yield* fixture.auth.remove("openai")
      const response = yield* Effect.promise(() =>
        fixture.client.auth.set({
          path: { id: "openai" },
          headers: { "If-Match": Auth.oauthFingerprint(old) },
          body: { ...old, access: "stale-refresh" },
          throwOnError: true,
        }),
      )
      expect(response.data).toBe(false)
      expect(yield* fixture.auth.get("openai")).toEqual(replacement)
    }
  }),
)

it.live("environment credentials reject conditional disk writes without modifying stored accounts", () =>
  Effect.gen(function* () {
    const fixture = yield* prepare
    yield* fixture.auth.set("openai", { ...old, refresh: "disk-new", accountId: "disk-account" })
    const before = yield* fixture.fs.readFileString(fixture.file)
    process.env.STODEX_AUTH_CONTENT = JSON.stringify({ openai: old })
    for (const access of ["rotated-first", "rotated-second"]) {
      const response = yield* Effect.promise(() =>
        fixture.client.auth.set({
          path: { id: "openai" },
          headers: { "If-Match": Auth.oauthFingerprint(old) },
          body: { ...old, access },
          throwOnError: true,
        }),
      )
      expect(response.data).toBe(false)
      expect(yield* fixture.auth.get("openai")).toEqual(old)
      expect(yield* fixture.fs.readFileString(fixture.file)).toBe(before)
    }
  }),
)

it.live("concurrent requests for one account share a refresh and persist its rotated credentials", () =>
  Effect.gen(function* () {
    const fixture = yield* prepare
    const upstream = yield* provider()
    yield* fixture.auth.set("openai", old)
    const loaded = yield* load(fixture, upstream.url)
    const first = loaded.fetch("https://api.openai.com/v1/responses")
    const second = loaded.fetch("https://api.openai.com/v1/responses")
    yield* awaitWithTimeout(Deferred.await(upstream.entered), "refresh never started")
    expect(upstream.requests).toEqual([])
    yield* Deferred.succeed(upstream.release, undefined)
    const responses = yield* Effect.promise(() => Promise.all([first, second]))
    yield* Effect.promise(() => Promise.all(responses.map((response) => response.text())))
    expect(responses.map((response) => response.status)).toEqual([200, 200])
    expect(upstream.refreshes).toEqual(["refresh-old"])
    expect(upstream.requests).toEqual([
      { authorization: "Bearer renewed-refresh-old", account: "account-old" },
      { authorization: "Bearer renewed-refresh-old", account: "account-old" },
    ])
    expect(yield* fixture.auth.get("openai")).toMatchObject({
      refresh: "rotated-refresh-old",
      access: "renewed-refresh-old",
    })
  }),
)

for (const expires of [0, Date.now() + 3_600_000]) {
  it.live(
    `an old refresh cannot overwrite or serve the replacement ${expires === 0 ? "expired" : "valid"} account`,
    () =>
      Effect.gen(function* () {
        const fixture = yield* prepare
        const upstream = yield* provider()
        yield* fixture.auth.set("openai", old)
        const loaded = yield* load(fixture, upstream.url)
        const first = loaded.fetch("https://api.openai.com/v1/responses").catch((error: unknown) => error)
        yield* awaitWithTimeout(Deferred.await(upstream.entered), "old refresh never reached the token endpoint")
        yield* fixture.auth.set("openai", {
          type: "oauth",
          refresh: "refresh-new",
          access: "access-new",
          expires,
          accountId: "account-new",
        })
        const response = yield* Effect.promise(() => loaded.fetch("https://api.openai.com/v1/responses"))
        expect(response.status).toBe(200)
        yield* Effect.promise(() => response.text())
        yield* Deferred.succeed(upstream.release, undefined)
        expect(yield* Effect.promise(() => first)).toMatchObject({
          message: "Authentication changed while refreshing; retry with the current account",
        })
        expect(upstream.requests).toEqual([
          { authorization: `Bearer ${expires === 0 ? "renewed-refresh-new" : "access-new"}`, account: "account-new" },
        ])
        expect(upstream.refreshes).toEqual(expires === 0 ? ["refresh-old", "refresh-new"] : ["refresh-old"])
        expect(yield* fixture.auth.get("openai")).toMatchObject({
          refresh: expires === 0 ? "rotated-refresh-new" : "refresh-new",
          accountId: "account-new",
        })
      }),
  )
}

it.live("a successful refresh whose HTTP response arrives after account replacement cannot send the old identity", () =>
  Effect.gen(function* () {
    const fixture = yield* prepare
    const upstream = yield* provider()
    const stored = yield* Deferred.make<void>()
    const responseReady = yield* Deferred.make<void>()
    const bridge = yield* EffectBridge.make()
    const server = yield* HttpServer.HttpServer
    const client = createStodexClient({
      baseUrl: HttpServer.formatAddress(server.address),
      fetch: Object.assign(
        async (request: Request) => {
          const response = await fetch(request)
          if (request.headers.has("if-match")) {
            await bridge.promise(Deferred.succeed(stored, undefined))
            await bridge.promise(Deferred.await(responseReady))
          }
          return response
        },
        { preconnect: fetch.preconnect },
      ),
    })
    yield* fixture.auth.set("openai", old)
    const loaded = yield* load({ ...fixture, client }, upstream.url)
    const first = loaded.fetch("https://api.openai.com/v1/responses").catch((error: unknown) => error)
    yield* awaitWithTimeout(Deferred.await(upstream.entered), "refresh never started")
    yield* Deferred.succeed(upstream.release, undefined)
    yield* awaitWithTimeout(Deferred.await(stored), "refresh credentials never reached storage")
    expect(yield* fixture.auth.get("openai")).toMatchObject({ refresh: "rotated-refresh-old" })
    yield* fixture.auth.set("openai", { type: "api", key: "new-account" })
    yield* Deferred.succeed(responseReady, undefined)
    expect(yield* Effect.promise(() => first)).toMatchObject({
      message: "Authentication changed while refreshing; retry with the current account",
    })
    expect(upstream.requests).toEqual([])
    expect(yield* fixture.auth.get("openai")).toEqual({ type: "api", key: "new-account" })
  }),
)

it.live("a failed token refresh is evicted so the next request can retry", () =>
  Effect.gen(function* () {
    const fixture = yield* prepare
    const upstream = yield* provider({ failFirst: true })
    yield* fixture.auth.set("openai", old)
    const loaded = yield* load(fixture, upstream.url)
    const first = loaded.fetch("https://api.openai.com/v1/responses").catch((error: unknown) => error)
    yield* awaitWithTimeout(Deferred.await(upstream.entered), "refresh never started")
    yield* Deferred.succeed(upstream.release, undefined)
    expect(yield* Effect.promise(() => first)).toMatchObject({ message: "Token refresh failed: 500" })
    const response = yield* Effect.promise(() => loaded.fetch("https://api.openai.com/v1/responses"))
    yield* Effect.promise(() => response.text())
    expect(response.status).toBe(200)
    expect(upstream.refreshes).toEqual(["refresh-old", "refresh-old"])
    expect(yield* fixture.auth.get("openai")).toMatchObject({ refresh: "rotated-refresh-old" })
  }),
)

function load(fixture: { auth: Auth.Interface; client: ReturnType<typeof createStodexClient> }, url: string) {
  return Effect.gen(function* () {
    const bridge = yield* EffectBridge.make()
    const hooks = yield* Effect.acquireRelease(
      Effect.promise(() =>
        CodexAuthPlugin(
          {
            client: fixture.client,
            project: {} as never,
            directory: "",
            worktree: "",
            experimental_workspace: { register() {} },
            serverUrl: new URL(url),
            $: {} as never,
          },
          { issuer: url, codexApiEndpoint: `${url}/backend-api/codex/responses` },
        ),
      ),
      (hooks) => Effect.promise(async () => hooks.dispose?.()),
    )
    const loaded = yield* Effect.promise(() =>
      hooks.auth!.loader!(
        () =>
          bridge.promise(
            fixture.auth.get("openai").pipe(
              Effect.map((auth) => {
                if (!auth) throw new Error("No current authentication")
                return auth
              }),
            ),
          ),
        {} as never,
      ),
    )
    const request = loaded.fetch
    if (typeof request !== "function") throw new Error("Codex fetch missing")
    return {
      async fetch(input: RequestInfo | URL, init?: RequestInit) {
        const response: unknown = await request(input, init)
        if (!(response instanceof Response)) throw new Error("Codex fetch did not return a Response")
        return response
      },
    }
  })
}

function provider(options: { failFirst?: boolean } = {}) {
  return Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const refreshes: string[] = []
    const requests: { authorization: string | undefined; account: string | undefined }[] = []
    const context = yield* Layer.build(NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 0 }))
    const server = Context.get(context, HttpServer.HttpServer)
    yield* server.serve(
      HttpServerRequest.HttpServerRequest.use((request) =>
        Effect.gen(function* () {
          if (request.url === "/oauth/token") {
            const refresh = new URLSearchParams(yield* request.text).get("refresh_token")!
            refreshes.push(refresh)
            if (refresh === "refresh-old") {
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
            }
            if (options.failFirst && refreshes.length === 1) return HttpServerResponse.empty({ status: 500 })
            return yield* HttpServerResponse.json({
              access_token: `renewed-${refresh}`,
              refresh_token: `rotated-${refresh}`,
              expires_in: 3600,
            })
          }
          requests.push({
            authorization: request.headers.authorization,
            account: request.headers["chatgpt-account-id"],
          })
          return yield* HttpServerResponse.json({ ok: true })
        }),
      ),
    )
    return { entered, release, refreshes, requests, url: HttpServer.formatAddress(server.address) }
  })
}
