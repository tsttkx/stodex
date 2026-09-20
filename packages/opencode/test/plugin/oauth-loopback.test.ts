import { expect, spyOn, test } from "bun:test"
import { createServer, Server } from "node:http"
import type { PluginInput } from "@opencode-ai/plugin"
import { CodexAuthPlugin } from "@/plugin/openai/codex"
import { XaiAuthPlugin } from "@/plugin/xai"

const providers = [
  { name: "ChatGPT", plugin: CodexAuthPlugin },
  { name: "xAI", plugin: XaiAuthPlugin },
]

test.each(providers)(
  "$name ignores invalid callback state without cancelling the active login",
  async ({ name, plugin }) => {
    await using fixture = callbackServers()
    const hooks = await plugin({} as PluginInput)
    const method = hooks.auth?.methods[0]
    if (method?.type !== "oauth") throw new Error("browser OAuth method missing")
    const authorization = await method.authorize()
    if (authorization.method !== "auto") throw new Error("unexpected OAuth callback mode")
    const result = authorization.callback().catch((error: unknown) => error)
    const server = fixture.servers.at(-1)!
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("callback server has no address")
    const route = name === "ChatGPT" ? "/auth/callback" : "/callback"
    try {
      for (const query of ["error=access_denied", "code=unknown&state=wrong", "state=wrong"]) {
        const response = await fetch(`http://127.0.0.1:${address.port}${route}?${query}`)
        expect(response.status).toBe(400)
        await response.text()
        expect(server.listening).toBe(true)
      }
      const state = new URL(authorization.url).searchParams.get("state")!
      const response = await fetch(
        `http://127.0.0.1:${address.port}${route}?${new URLSearchParams({ error: "access_denied", state })}`,
      )
      expect(response.status).toBe(200)
      await response.text()
      await result
      expect(server.listening).toBe(false)
    } finally {
      if (server.listening) await fixture.cancel()
      await result
    }
  },
)

test.each(providers)("$name retries after a callback port binding failure", async ({ plugin }) => {
  const occupied = createServer()
  await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", resolve))
  const address = occupied.address()
  if (!address || typeof address === "string") throw new Error("occupied server has no address")
  await using fixture = callbackServers(address.port)
  try {
    const hooks = await plugin({} as PluginInput)
    const method = hooks.auth?.methods[0]
    if (method?.type !== "oauth") throw new Error("browser OAuth method missing")
    await expect(method.authorize()).rejects.toThrow(/in use|EADDRINUSE/)
    const authorization = await method.authorize()
    if (authorization.method !== "auto") throw new Error("unexpected OAuth callback mode")
    const result = authorization.callback().catch((error: unknown) => error)
    await fixture.cancel()
    await result
    expect(fixture.servers).toHaveLength(2)
    expect(fixture.servers.every((server) => !server.listening)).toBe(true)
  } finally {
    await new Promise<void>((resolve) => occupied.close(() => resolve()))
  }
})

test.each(providers)("$name keeps the new login alive when the previous callback settles", async ({ name, plugin }) => {
  await using fixture = callbackServers()
  const hooks = await plugin({} as PluginInput)
  const method = hooks.auth?.methods[0]
  if (method?.type !== "oauth") throw new Error("browser OAuth method missing")
  const previous = await method.authorize()
  if (previous.method !== "auto") throw new Error("unexpected OAuth callback mode")
  const first = previous.callback().catch((error: unknown) => error)
  const current = await method.authorize()
  if (current.method !== "auto") throw new Error("unexpected OAuth callback mode")
  const second = current.callback().catch((error: unknown) => error)
  try {
    const result = await first
    if (name === "ChatGPT") expect(result).toBeInstanceOf(Error)
    else expect(result).toEqual({ type: "failed" })
    expect(fixture.servers).toHaveLength(1)
    expect(fixture.servers[0].listening).toBe(true)
  } finally {
    await fixture.cancel()
    await second
  }
  expect(fixture.servers[0].listening).toBe(false)
})

test.each(providers)("$name waits for the shared callback listener during concurrent startup", async ({ plugin }) => {
  await using fixture = callbackServers()
  const hooks = await plugin({} as PluginInput)
  const method = hooks.auth?.methods[0]
  if (method?.type !== "oauth") throw new Error("browser OAuth method missing")
  const attempts = await Promise.all([method.authorize(), method.authorize()])
  const results = attempts.map((attempt) => {
    if (attempt.method !== "auto") throw new Error("unexpected OAuth callback mode")
    return attempt.callback().catch((error: unknown) => error)
  })
  try {
    expect(fixture.servers).toHaveLength(1)
    expect(fixture.servers[0].listening).toBe(true)
  } finally {
    await fixture.cancel()
    await Promise.all(results)
  }
  expect(fixture.servers[0].listening).toBe(false)
})

function callbackServers(occupiedPort?: number) {
  const servers: Server[] = []
  const listen = Server.prototype.listen
  const spy = spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, ...args: unknown[]) {
    servers.push(this)
    return Reflect.apply(listen, this, [servers.length === 1 ? (occupiedPort ?? 0) : 0, ...args.slice(1)])
  })
  return {
    servers,
    async cancel() {
      const server = servers.at(-1)!
      // Recover a broken listener only for cleanup when testing a failing implementation.
      if (!server.listening)
        await new Promise<void>((resolve) => Reflect.apply(listen, server, [0, "127.0.0.1", resolve]))
      const address = server.address()
      if (!address || typeof address === "string") throw new Error("callback server has no address")
      await (await fetch(`http://127.0.0.1:${address.port}/cancel`)).text()
    },
    async [Symbol.asyncDispose]() {
      spy.mockRestore()
      for (const server of servers) {
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    },
  }
}

test("browser OAuth listens on loopback and releases the callback server after cancellation", async () => {
  const servers: Server[] = []
  const listen = Server.prototype.listen
  // Keep the real HTTP server, but use an ephemeral port without touching an existing login listener.
  const spy = spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, ...args: unknown[]) {
    servers.push(this)
    return Reflect.apply(listen, this, [0, ...args.slice(1)])
  })
  try {
    const hooks = await CodexAuthPlugin({} as PluginInput)
    const method = hooks.auth?.methods[0]
    if (method?.type !== "oauth") throw new Error("browser OAuth method missing")
    for (const route of ["/cancel", "/auth/callback?error=access_denied"]) {
      const authorization = await method.authorize()
      if (authorization.method !== "auto") throw new Error("unexpected OAuth callback mode")
      const server = servers.at(-1)!
      const address = server.address()
      if (!address || typeof address === "string") throw new Error("callback server has no TCP address")
      const result = authorization.callback().catch((error: unknown) => error)
      const url = new URL(`http://127.0.0.1:${address.port}${route}`)
      if (url.pathname === "/auth/callback")
        url.searchParams.set("state", new URL(authorization.url).searchParams.get("state")!)
      const response = await fetch(url)
      await response.text()
      expect(await result).toBeInstanceOf(Error)
      expect({ address: address.address, listening: server.listening }).toEqual({
        address: "127.0.0.1",
        listening: false,
      })
    }
    expect(servers).toHaveLength(2)
  } finally {
    spy.mockRestore()
    for (const server of servers) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}, 15000)
