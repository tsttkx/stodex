import { expect } from "bun:test"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import { ListResourcesRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Effect, Exit, Fiber } from "effect"
import { Config } from "../../src/config/config"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { McpAuth } from "../../src/mcp/auth"
import { MCP } from "../../src/mcp/index"
import { McpOAuthCallback } from "../../src/mcp/oauth-callback"
import { McpOAuthPendingProvider, McpOAuthProvider } from "../../src/mcp/oauth-provider"
import { InstanceStore } from "../../src/project/instance-store"
import { tmpdirScoped } from "../fixture/fixture"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"

const mcpTest = testEffect(
  LayerNode.compile(
    LayerNode.group([MCP.node, McpAuth.node, EventV2Bridge.node, Config.node, CrossSpawnSpawner.node, FSUtil.node]),
  ),
)

interface OAuthMcpOptions {
  capabilities?: "tools" | "resources"
  pkce?: boolean
  tokenGate?: Promise<void>
}

function serveOAuthMcp(options: OAuthMcpOptions = {}) {
  return Effect.acquireRelease(
    Effect.promise(async () => {
      const capabilities = options.capabilities ?? "tools"
      const protocol = new Server(
        { name: "oauth-auto-connect", version: "1.0.0" },
        { capabilities: capabilities === "tools" ? { tools: {} } : { resources: {} } },
      )
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        enableJsonResponse: true,
      })
      let listToolsCalls = 0
      let requiresAuth = true
      const challenges = new Map<string, string>()
      let tokenRequests = 0

      if (capabilities === "tools") {
        protocol.setRequestHandler(ListToolsRequestSchema, () => {
          listToolsCalls++
          return Promise.resolve({ tools: [{ name: "test_tool", inputSchema: { type: "object" } }] })
        })
      }
      if (capabilities === "resources") {
        protocol.setRequestHandler(ListResourcesRequestSchema, () =>
          Promise.resolve({ resources: [{ name: "docs", uri: "docs://readme" }] }),
        )
      }

      await protocol.connect(transport)
      const http = Bun.serve({
        port: 0,
        async fetch(request) {
          const url = new URL(request.url)
          const origin = url.origin
          const mcpUrl = `${origin}/mcp`

          if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
            return Response.json({
              resource: mcpUrl,
              authorization_servers: [origin],
              scopes_supported: ["mcp"],
            })
          }
          if (url.pathname === "/.well-known/oauth-protected-resource") {
            return Response.json({
              resource: mcpUrl,
              authorization_servers: [origin],
              scopes_supported: ["mcp"],
            })
          }
          if (url.pathname === "/.well-known/oauth-authorization-server") {
            return Response.json({
              issuer: origin,
              authorization_endpoint: `${origin}/authorize`,
              token_endpoint: `${origin}/token`,
              registration_endpoint: `${origin}/register`,
              response_types_supported: ["code"],
              grant_types_supported: ["authorization_code", "refresh_token"],
              token_endpoint_auth_methods_supported: ["none"],
              code_challenge_methods_supported: ["S256"],
              scopes_supported: ["mcp"],
            })
          }
          if (url.pathname === "/register") {
            const metadata = (await request.json()) as Record<string, unknown>
            return Response.json({ ...metadata, client_id: "replacement-client" }, { status: 201 })
          }
          if (url.pathname === "/authorize" && options.pkce) {
            const code = crypto.randomUUID()
            challenges.set(code, url.searchParams.get("code_challenge") ?? "")
            return Response.json({ code })
          }
          if (url.pathname === "/token") {
            tokenRequests++
            await options.tokenGate
            const body = new URLSearchParams(await request.text())
            const challenge = options.pkce
              ? Buffer.from(
                  await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body.get("code_verifier") ?? "")),
                ).toString("base64url")
              : undefined
            if (
              options.pkce ? challenges.get(body.get("code") ?? "") !== challenge : body.get("code") !== "valid-code"
            ) {
              return Response.json(
                { error: "invalid_grant", error_description: "Token exchange failed" },
                { status: 400 },
              )
            }
            return Response.json({ access_token: "replacement-token", token_type: "Bearer" })
          }
          if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 })

          if (request.method === "GET") return new Response(null, { status: 405 })
          if (requiresAuth && request.headers.get("authorization") !== "Bearer replacement-token") {
            return new Response("Unauthorized", {
              status: 401,
              headers: {
                "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="mcp"`,
              },
            })
          }
          return transport.handleRequest(request)
        },
      })

      return {
        url: new URL("/mcp", http.url).toString(),
        allowAnonymous: () => {
          requiresAuth = false
        },
        listToolsCalls: () => listToolsCalls,
        tokenRequests: () => tokenRequests,
        close: async () => {
          await http.stop(true)
          await protocol.close()
        },
      }
    }),
    (server) => Effect.promise(server.close),
  )
}

const remote = (url: string, enabled = true) => ({
  type: "remote" as const,
  url,
  enabled,
})

const stopOAuthCallback = Effect.addFinalizer(() => Effect.promise(() => McpOAuthCallback.stop()).pipe(Effect.ignore))

for (const action of ["cancel", "dispose", "replace"] as const) {
  mcpTest.instance(`late OAuth exchange cannot restore credentials after ${action}`, () =>
    Effect.gen(function* () {
      yield* stopOAuthCallback
      const gate = Promise.withResolvers<void>()
      const server = yield* serveOAuthMcp({ tokenGate: gate.promise })
      yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
      const mcp = yield* MCP.Service
      const auth = yield* McpAuth.Service
      const instances = yield* InstanceStore.Service
      const directory = yield* tmpdirScoped()
      const name = `late-oauth-${action}`
      yield* instances.provide({ directory }, mcp.add(name, remote(server.url, false)))
      yield* instances.provide({ directory }, mcp.startAuth(name))
      const flow = yield* instances
        .provide({ directory }, mcp.finishAuth(name, "valid-code"))
        .pipe(Effect.exit, Effect.forkScoped)
      yield* pollWithTimeout(
        Effect.sync(() => (server.tokenRequests() > 0 ? true : undefined)),
        "Token exchange never started",
      )
      if (action === "cancel") yield* instances.provide({ directory }, mcp.removeAuth(name))
      if (action === "dispose") yield* instances.disposeDirectory(directory)
      if (action === "replace") yield* instances.provide({ directory }, mcp.startAuth(name))
      gate.resolve()
      const result = yield* awaitWithTimeout(Fiber.join(flow), "Token exchange did not settle", "5 seconds")
      expect((yield* auth.get(name))?.tokens).toBeUndefined()
      if (Exit.isSuccess(result)) expect(result.value.status).toBe("failed")
      if (action === "replace") {
        expect((yield* instances.provide({ directory }, mcp.finishAuth(name, "valid-code"))).status).toBe("connected")
      }
    }),
  )
}

for (const reverse of [false, true]) {
  mcpTest.instance(`same-named project OAuth flows retain independent PKCE (${reverse})`, () =>
    Effect.gen(function* () {
      yield* stopOAuthCallback
      const first = yield* serveOAuthMcp({ pkce: true })
      const second = yield* serveOAuthMcp({ pkce: true })
      const mcp = yield* MCP.Service
      const instances = yield* InstanceStore.Service
      const directory = yield* tmpdirScoped()
      const name = `test-project-pkce-${reverse}`
      yield* mcp.add(name, remote(first.url, false))
      yield* instances.provide({ directory }, mcp.add(name, remote(second.url, false)))
      const firstAuth = yield* mcp.startAuth(name)
      const secondAuth = yield* instances.provide({ directory }, mcp.startAuth(name))
      expect(firstAuth.oauthState).not.toBe(secondAuth.oauthState)
      const firstCode = yield* Effect.promise(async () => {
        const response = await fetch(firstAuth.authorizationUrl)
        return ((await response.json()) as { code: string }).code
      })
      const secondCode = yield* Effect.promise(async () => {
        const response = await fetch(secondAuth.authorizationUrl)
        return ((await response.json()) as { code: string }).code
      })
      const completions = [
        mcp.finishAuth(name, firstCode),
        instances.provide({ directory }, mcp.finishAuth(name, secondCode)),
      ]
      for (const complete of reverse ? completions.toReversed() : completions) {
        expect((yield* complete).status).toBe("connected")
      }
    }),
  )
}

for (const staged of [false, true]) {
  mcpTest.instance(`same-named OAuth providers retain independent state and verifier (${staged})`, () =>
    Effect.gen(function* () {
      const auth = yield* McpAuth.Service
      const name = `test-provider-flow-${staged}`
      const first = staged
        ? new McpOAuthPendingProvider(name, "https://example.com/mcp", {}, { onRedirect: async () => {} }, auth)
        : new McpOAuthProvider(name, "https://example.com/mcp", {}, { onRedirect: async () => {} }, auth)
      const second = staged
        ? new McpOAuthPendingProvider(name, "https://example.com/mcp", {}, { onRedirect: async () => {} }, auth)
        : new McpOAuthProvider(name, "https://example.com/mcp", {}, { onRedirect: async () => {} }, auth)
      const state = yield* Effect.promise(() => first.state())
      expect(yield* Effect.promise(() => second.state())).not.toBe(state)
      expect(yield* Effect.promise(() => first.state())).toBe(state)
      yield* Effect.promise(() => first.saveCodeVerifier("first-verifier"))
      yield* Effect.promise(() => second.saveCodeVerifier("second-verifier"))
      yield* auth.clearCodeVerifier(name)
      expect(yield* Effect.promise(() => first.codeVerifier())).toBe("first-verifier")
      expect(yield* Effect.promise(() => second.codeVerifier())).toBe("second-verifier")
      expect((yield* auth.get(name))?.oauthState).toBeUndefined()
    }),
  )
}

mcpTest.instance("disposing another project preserves a pending MCP OAuth flow", () =>
  Effect.gen(function* () {
    yield* stopOAuthCallback
    const server = yield* serveOAuthMcp()
    const mcp = yield* MCP.Service
    const instances = yield* InstanceStore.Service
    const directory = yield* tmpdirScoped()
    yield* mcp.add("test-other-project-dispose", remote(server.url))
    expect((yield* mcp.startAuth("test-other-project-dispose")).authorizationUrl).toContain("/authorize")
    yield* instances.provide({ directory }, mcp.status())
    yield* instances.disposeDirectory(directory)
    expect((yield* mcp.finishAuth("test-other-project-dispose", "valid-code")).status).toBe("connected")
  }),
)

mcpTest.instance("another project cannot complete a same-named MCP OAuth flow", () =>
  Effect.gen(function* () {
    yield* stopOAuthCallback
    const server = yield* serveOAuthMcp()
    const mcp = yield* MCP.Service
    const instances = yield* InstanceStore.Service
    const directory = yield* tmpdirScoped()
    yield* mcp.add("test-project-flow-owner", remote(server.url))
    expect((yield* mcp.startAuth("test-project-flow-owner")).authorizationUrl).toContain("/authorize")
    yield* instances.provide({ directory }, mcp.add("test-project-flow-owner", remote(server.url, false)))
    const result = yield* instances.provide(
      { directory },
      mcp.finishAuth("test-project-flow-owner", "valid-code").pipe(Effect.exit),
    )
    expect(Exit.isFailure(result)).toBe(true)
    expect((yield* mcp.finishAuth("test-project-flow-owner", "valid-code")).status).toBe("connected")
  }),
)

mcpTest.instance("preserves explicitly expired token lifetimes for immediate and staged credentials", () =>
  Effect.gen(function* () {
    const auth = yield* McpAuth.Service
    for (const staged of [false, true]) {
      const name = `zero-token-lifetime-${staged}`
      const provider = staged
        ? new McpOAuthPendingProvider(name, "https://example.com/mcp", {}, { onRedirect: async () => {} }, auth)
        : new McpOAuthProvider(name, "https://example.com/mcp", {}, { onRedirect: async () => {} }, auth)
      yield* Effect.promise(() => provider.saveTokens({ access_token: "expired", token_type: "Bearer", expires_in: 0 }))
      if (provider instanceof McpOAuthPendingProvider) yield* Effect.promise(() => provider.commit())
      const stored = yield* auth.get(name)
      expect(stored?.tokens?.expiresAt).toBeNumber()
      expect(stored!.tokens!.expiresAt!).toBeLessThanOrEqual(Date.now() / 1000)
      const persisted = new McpOAuthProvider(name, "https://example.com/mcp", {}, { onRedirect: async () => {} }, auth)
      expect((yield* Effect.promise(() => persisted.tokens()))?.expires_in).toBe(0)
    }
  }),
)

mcpTest.instance("staged OAuth tokens retain their original expiry when commit is delayed", () =>
  Effect.gen(function* () {
    const auth = yield* McpAuth.Service
    const name = "delayed-token-commit"
    const url = "https://example.com/mcp"
    const provider = new McpOAuthPendingProvider(name, url, {}, { onRedirect: async () => {} }, auth)
    yield* Effect.promise(() =>
      provider.saveTokens({ access_token: "short-lived", token_type: "Bearer", expires_in: 1 }),
    )
    // Advance past the token's real lifetime, not a background task readiness delay.
    yield* Effect.sleep(1100)
    const pending = yield* Effect.promise(() => provider.tokens())
    yield* Effect.promise(() => provider.commit())
    const stored = yield* auth.get(name)
    const persisted = new McpOAuthProvider(name, url, {}, { onRedirect: async () => {} }, auth)
    expect(stored!.tokens!.expiresAt!).toBeLessThanOrEqual(Date.now() / 1000)
    expect(pending?.expires_in).toBe(0)
    expect((yield* Effect.promise(() => persisted.tokens()))?.expires_in).toBe(0)
    yield* Effect.promise(() => provider.invalidateCredentials("tokens"))
    expect(yield* Effect.promise(() => provider.tokens())).toBeUndefined()
    yield* Effect.promise(() => provider.saveTokens({ access_token: "no-expiry", token_type: "Bearer" }))
    yield* Effect.promise(() => provider.commit())
    expect((yield* auth.get(name))?.tokens?.expiresAt).toBeUndefined()
  }),
)

mcpTest.instance("first connect to OAuth server shows needs_auth instead of failed", () =>
  Effect.gen(function* () {
    const server = yield* serveOAuthMcp()
    const mcp = yield* MCP.Service
    const result = yield* mcp.add("test-oauth", remote(server.url))

    expect((result.status as Record<string, { status: string }>)["test-oauth"]).toEqual({ status: "needs_auth" })
  }),
)

mcpTest.instance("state() generates a stable state without persisting the authorization attempt", () =>
  Effect.gen(function* () {
    const auth = yield* McpAuth.Service
    const provider = new McpOAuthProvider(
      "test-state-gen",
      "https://example.com/mcp",
      {},
      { onRedirect: async () => {} },
      auth,
    )

    expect((yield* auth.get("test-state-gen"))?.oauthState).toBeUndefined()

    const state = yield* Effect.promise(() => provider.state())
    expect(state).toHaveLength(64)
    expect(yield* Effect.promise(() => provider.state())).toBe(state)
    expect((yield* auth.get("test-state-gen"))?.oauthState).toBeUndefined()
  }),
)

mcpTest.instance("state() uses the current attempt instead of a legacy persisted state", () =>
  Effect.gen(function* () {
    const auth = yield* McpAuth.Service
    const provider = new McpOAuthProvider(
      "test-state-existing",
      "https://example.com/mcp",
      {},
      { onRedirect: async () => {} },
      auth,
    )

    yield* auth.updateOAuthState("test-state-existing", "pre-saved-state-value")
    expect(yield* Effect.promise(() => provider.state())).not.toBe("pre-saved-state-value")
    yield* Effect.promise(() => provider.saveState("current-attempt-state"))
    expect(yield* Effect.promise(() => provider.state())).toBe("current-attempt-state")
  }),
)

mcpTest.instance("pending provider does not expose or overwrite existing credentials before commit", () =>
  Effect.gen(function* () {
    const auth = yield* McpAuth.Service
    const name = "test-pending-credentials"
    const url = "https://example.com/mcp"
    const provider = new McpOAuthPendingProvider(name, url, {}, { onRedirect: async () => {} }, auth)

    yield* auth.updateClientInfo(name, { clientId: "old-client" }, url)
    yield* auth.updateTokens(name, { accessToken: "old-token" }, url)

    expect(yield* Effect.promise(() => provider.clientInformation())).toBeUndefined()
    expect(yield* Effect.promise(() => provider.tokens())).toBeUndefined()
    expect((yield* auth.get(name))?.tokens?.accessToken).toBe("old-token")
    expect((yield* auth.get(name))?.clientInfo?.clientId).toBe("old-client")
  }),
)

mcpTest.instance("failed reauthentication preserves existing credentials", () =>
  Effect.gen(function* () {
    yield* stopOAuthCallback
    const server = yield* serveOAuthMcp()
    const mcp = yield* MCP.Service
    const auth = yield* McpAuth.Service
    const name = "test-reauth-failure"

    yield* auth.updateClientInfo(name, { clientId: "dynamic-client", clientSecret: "dynamic-secret" }, server.url)
    yield* auth.updateTokens(name, { accessToken: "working-token" }, server.url)
    yield* mcp.add(name, remote(server.url))
    expect((yield* mcp.startAuth(name)).authorizationUrl).toContain("/authorize")

    expect(yield* mcp.finishAuth(name, "invalid-code")).toEqual({
      status: "failed",
      error: "OAuth completion failed: Token exchange failed",
    })
    expect((yield* auth.get(name))?.tokens?.accessToken).toBe("working-token")
    expect((yield* auth.get(name))?.clientInfo).toMatchObject({
      clientId: "dynamic-client",
      clientSecret: "dynamic-secret",
    })
  }),
)

mcpTest.instance("successful reauthentication commits replacement credentials", () =>
  Effect.gen(function* () {
    yield* stopOAuthCallback
    const server = yield* serveOAuthMcp()
    const mcp = yield* MCP.Service
    const auth = yield* McpAuth.Service
    const name = "test-reauth-success"

    yield* auth.updateClientInfo(name, { clientId: "old-client" }, server.url)
    yield* auth.updateTokens(name, { accessToken: "old-token" }, server.url)
    yield* mcp.add(name, remote(server.url))
    expect((yield* mcp.startAuth(name)).authorizationUrl).toContain("/authorize")
    expect((yield* auth.get(name))?.tokens?.accessToken).toBe("old-token")

    expect((yield* mcp.finishAuth(name, "valid-code")).status).toBe("connected")
    const entry = yield* auth.get(name)
    expect(entry?.tokens?.accessToken).toBe("replacement-token")
    expect(entry?.clientInfo?.clientId).toBe("replacement-client")
    expect(entry?.serverUrl).toBe(server.url)
  }),
)

mcpTest.instance("auth status only reports credentials stored for the configured server URL", () =>
  Effect.gen(function* () {
    const mcp = yield* MCP.Service
    yield* mcp.add("test-status-url", remote("https://example.com/mcp", false))
    yield* McpAuth.use.updateTokens("test-status-url", { accessToken: "old-token" }, "https://old.example.com/mcp")

    expect(yield* mcp.getAuthStatus("test-status-url")).toBe("not_authenticated")

    yield* McpAuth.use.updateTokens("test-status-url", { accessToken: "current-token" }, "https://example.com/mcp")
    expect(yield* mcp.getAuthStatus("test-status-url")).toBe("authenticated")

    for (const expiresAt of [0, 1]) {
      yield* McpAuth.use.updateTokens(
        "test-status-url",
        { accessToken: "expired-token", expiresAt },
        "https://example.com/mcp",
      )
      expect(yield* mcp.getAuthStatus("test-status-url")).toBe("expired")
    }
  }),
)

mcpTest.instance("authenticate() stores a connected client when auth completes without redirect", () =>
  Effect.gen(function* () {
    yield* stopOAuthCallback
    const server = yield* serveOAuthMcp()
    const mcp = yield* MCP.Service
    const name = "test-oauth-connect"
    const added = yield* mcp.add(name, remote(server.url))
    expect((added.status as Record<string, { status: string }>)[name]?.status).toBe("needs_auth")

    server.allowAnonymous()
    expect((yield* mcp.authenticate(name)).status).toBe("connected")
    expect((yield* mcp.status())[name]?.status).toBe("connected")
  }),
)

mcpTest.instance("authenticate() connects a resource-only server without listing tools", () =>
  Effect.gen(function* () {
    yield* stopOAuthCallback
    const server = yield* serveOAuthMcp({ capabilities: "resources" })
    const mcp = yield* MCP.Service
    const name = "test-oauth-resources"
    const added = yield* mcp.add(name, remote(server.url))
    expect((added.status as Record<string, { status: string }>)[name]?.status).toBe("needs_auth")

    server.allowAnonymous()
    expect((yield* mcp.authenticate(name)).status).toBe("connected")
    expect(server.listToolsCalls()).toBe(0)
    expect(Object.keys(yield* mcp.resources())).toEqual([`${name}:docs://readme`])
  }),
)
