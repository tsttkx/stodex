import { expect } from "bun:test"
import path from "node:path"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { Effect, Exit } from "effect"
import { McpAuth } from "../../src/mcp/auth"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([McpAuth.node, FSUtil.node])))

const preserveAuthFile = Effect.gen(function* () {
  const fs = yield* FSUtil.Service
  const file = path.join(Global.Path.data, "mcp-auth.json")
  yield* Effect.acquireRelease(fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined)), (prior) =>
    (prior === undefined ? fs.remove(file, { force: true }) : fs.writeFileString(file, prior)).pipe(Effect.orDie),
  )
})

for (const priorUrl of [undefined, "https://old.example.com/mcp"]) {
  for (const field of ["tokens", "clientInfo"] as const) {
    it.live(
      `updating ${field} for another MCP URL does not adopt ${priorUrl ? "old-server" : "unbound"} credentials`,
      () =>
        Effect.gen(function* () {
          yield* preserveAuthFile
          const auth = yield* McpAuth.Service
          const name = "credential-url-boundary"
          const url = "https://current.example.com/mcp"
          yield* auth.set(
            name,
            {
              tokens: { accessToken: "old-token", refreshToken: "old-refresh" },
              clientInfo: { clientId: "old-client", clientSecret: "old-secret" },
              codeVerifier: "old-verifier",
              oauthState: "old-state",
            },
            priorUrl,
          )
          if (field === "tokens") yield* auth.updateTokens(name, { accessToken: "current-token" }, url)
          if (field === "clientInfo") yield* auth.updateClientInfo(name, { clientId: "current-client" }, url)
          expect(yield* auth.getForUrl(name, url)).toEqual({
            serverUrl: url,
            [field]: field === "tokens" ? { accessToken: "current-token" } : { clientId: "current-client" },
          })
          if (field === "tokens") yield* auth.updateClientInfo(name, { clientId: "current-client" }, url)
          if (field === "clientInfo") yield* auth.updateTokens(name, { accessToken: "current-token" }, url)
          expect(yield* auth.getForUrl(name, url)).toEqual({
            serverUrl: url,
            tokens: { accessToken: "current-token" },
            clientInfo: { clientId: "current-client" },
          })
          yield* auth.updateOAuthState(name, "current-state")
          expect(yield* auth.getForUrl(name, url)).toMatchObject({ oauthState: "current-state" })
          expect(yield* auth.getForUrl(name, "https://old.example.com/mcp")).toBeUndefined()
        }),
    )
  }
}

it.live("prototype property names are independent MCP credential names", () =>
  Effect.gen(function* () {
    yield* preserveAuthFile
    const fs = yield* FSUtil.Service
    yield* fs.writeJson(path.join(Global.Path.data, "mcp-auth.json"), {})
    const auth = yield* McpAuth.Service
    for (const name of ["constructor", "toString", "__proto__"]) {
      expect(yield* auth.get(name)).toBeUndefined()
      yield* auth.updateTokens(name, { accessToken: `test-${name}` }, "https://example.com/mcp")
      yield* auth.updateOAuthState(name, `state-${name}`)
      expect(yield* auth.getForUrl(name, "https://example.com/mcp")).toMatchObject({
        tokens: { accessToken: `test-${name}` },
        oauthState: `state-${name}`,
      })
      expect(Object.hasOwn(Object.prototype, "tokens")).toBe(false)
      expect(Object.hasOwn(Object, "tokens")).toBe(false)
      yield* auth.clearOAuthState(name)
      expect(yield* auth.getOAuthState(name)).toBeUndefined()
      yield* auth.remove(name)
      expect(yield* auth.get(name)).toBeUndefined()
    }
  }),
)

it.live("MCP mutations preserve a malformed credential file", () =>
  Effect.gen(function* () {
    yield* preserveAuthFile
    const fs = yield* FSUtil.Service
    const auth = yield* McpAuth.Service
    const file = path.join(Global.Path.data, "mcp-auth.json")
    const damaged = '{"existing":{"tokens":{"accessToken":"test-only-key"}}'
    yield* fs.writeFileString(file, damaged)
    for (const operation of [auth.updateTokens("new", { accessToken: "new" }), auth.remove("existing")]) {
      const result = yield* Effect.exit(operation)
      expect(Exit.isFailure(result)).toBe(true)
      expect(yield* fs.readFileString(file)).toBe(damaged)
    }
  }),
)

for (const damaged of [null, "invalid", { tokens: { accessToken: 7 } }, { clientInfo: { clientId: false } }]) {
  it.live(`a malformed MCP entry does not hide unrelated credentials: ${JSON.stringify(damaged)}`, () =>
    Effect.gen(function* () {
      yield* preserveAuthFile
      const fs = yield* FSUtil.Service
      const auth = yield* McpAuth.Service
      const file = path.join(Global.Path.data, "mcp-auth.json")
      const entry = { serverUrl: "https://example.com/mcp", tokens: { accessToken: "fixture-token" } }
      const raw = JSON.stringify({ good: entry, ["__proto__"]: entry, broken: damaged })
      yield* fs.writeFileString(file, raw)
      expect(yield* auth.getForUrl("good", entry.serverUrl)).toEqual(entry)
      expect(yield* auth.getForUrl("__proto__", entry.serverUrl)).toEqual(entry)
      expect(yield* auth.getForUrl("good", "https://other.example.com/mcp")).toBeUndefined()
      expect(yield* auth.get("broken")).toBeUndefined()
      expect(Object.keys(yield* auth.all()).sort()).toEqual(["__proto__", "good"])
      for (const operation of [auth.updateTokens("good", { accessToken: "replacement" }), auth.remove("broken")]) {
        expect(Exit.isFailure(yield* Effect.exit(operation))).toBe(true)
        expect(yield* fs.readFileString(file)).toBe(raw)
      }
    }),
  )
}

for (const raw of ["null", "[]", '"invalid"', "{broken"]) {
  it.live(`malformed MCP root remains unavailable and is never overwritten: ${raw}`, () =>
    Effect.gen(function* () {
      yield* preserveAuthFile
      const fs = yield* FSUtil.Service
      const auth = yield* McpAuth.Service
      const file = path.join(Global.Path.data, "mcp-auth.json")
      yield* fs.writeFileString(file, raw)
      expect(yield* auth.all()).toEqual({})
      expect(Exit.isFailure(yield* Effect.exit(auth.updateTokens("good", { accessToken: "fixture" })))).toBe(true)
      expect(yield* fs.readFileString(file)).toBe(raw)
    }),
  )
}
