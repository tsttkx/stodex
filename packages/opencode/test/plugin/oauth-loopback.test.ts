import { expect, spyOn, test } from "bun:test"
import { createServer, Server } from "node:http"
import type { PluginInput } from "@opencode-ai/plugin"
import { CodexAuthPlugin } from "@/plugin/openai/codex"
import { XaiAuthPlugin } from "@/plugin/xai"

const providers = [
  { name: "ChatGPT", plugin: CodexAuthPlugin },
  { name: "xAI", plugin: XaiAuthPlugin },
]

test("ChatGPT cancellation requires the current authorization state", async () => {
  await using fixture = callbackServers()
  const hooks = await CodexAuthPlugin({} as PluginInput)
  try {
    const method = hooks.auth?.methods[0]
    if (method?.type !== "oauth") throw new Error("browser OAuth method missing")
    const authorization = await method.authorize()
    if (authorization.method !== "auto") throw new Error("unexpected OAuth callback mode")
    const result = authorization.callback().catch((error: unknown) => error)
    const server = fixture.servers.at(-1)!
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("callback server has no address")
    for (const query of ["", "?state=wrong-attempt"]) {
      const response = await fetch(`http://127.0.0.1:${address.port}/cancel${query}`)
      expect(response.status).toBe(400)
      await response.text()
      expect(server.listening).toBe(true)
    }
    await fixture.cancel(new URL(authorization.url).searchParams.get("state")!)
    expect(await result).toMatchObject({ message: "Login cancelled" })
    expect(server.listening).toBe(false)
  } finally {
    await hooks.dispose?.()
  }
})

test("ChatGPT disposal closes its listener and settles an unobserved authorization", async () => {
  await using fixture = callbackServers()
  const hooks = await CodexAuthPlugin({} as PluginInput)
  const method = hooks.auth?.methods[0]
  if (method?.type !== "oauth") throw new Error("browser OAuth method missing")
  const authorization = await method.authorize()
  if (authorization.method !== "auto") throw new Error("unexpected OAuth callback mode")
  await hooks.dispose?.()
  expect(fixture.servers[0].listening).toBe(false)
  await expect(authorization.callback()).rejects.toThrow("Authentication provider disposed")
  await expect(method.authorize()).rejects.toThrow("Authentication provider disposed")
  expect(fixture.servers).toHaveLength(1)
})

test("ChatGPT disposal during listener startup cannot leave a live authorization", async () => {
  await using fixture = callbackServers()
  const hooks = await CodexAuthPlugin({} as PluginInput)
  const method = hooks.auth?.methods[0]
  if (method?.type !== "oauth") throw new Error("browser OAuth method missing")
  const authorization = method.authorize().catch((error: unknown) => error)
  await hooks.dispose?.()
  expect(await authorization).toMatchObject({ message: "Authentication provider disposed" })
  expect(fixture.servers[0].listening).toBe(false)
})

test.each(["starting", "ready"])(
  "disposing an old ChatGPT instance leaves a %s replacement login active",
  async (stage) => {
    await using fixture = callbackServers()
    const previous = await CodexAuthPlugin({} as PluginInput)
    const current = await CodexAuthPlugin({} as PluginInput)
    try {
      const previousMethod = previous.auth?.methods[0]
      const currentMethod = current.auth?.methods[0]
      if (previousMethod?.type !== "oauth" || currentMethod?.type !== "oauth")
        throw new Error("browser OAuth method missing")
      const oldAuthorization = await previousMethod.authorize()
      const starting = currentMethod.authorize()
      if (stage === "starting") await previous.dispose?.()
      const authorization = await starting
      if (oldAuthorization.method !== "auto" || authorization.method !== "auto")
        throw new Error("unexpected OAuth callback mode")
      await previous.dispose?.()
      await expect(oldAuthorization.callback()).rejects.toThrow("Superseded")
      expect(fixture.servers[0].listening).toBe(true)
      const result = authorization.callback().catch((error: unknown) => error)
      await fixture.cancel(new URL(authorization.url).searchParams.get("state")!)
      expect(await result).toMatchObject({ message: "Login cancelled" })
      expect(fixture.servers[0].listening).toBe(false)
    } finally {
      await previous.dispose?.()
      await current.dispose?.()
    }
  },
)

test("a slow ChatGPT PKCE calculation cannot replace a newer authorization", async () => {
  await using fixture = callbackServers()
  const hooks = await CodexAuthPlugin({} as PluginInput)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const digest = crypto.subtle.digest.bind(crypto.subtle)
  let calls = 0
  const spy = spyOn(crypto.subtle, "digest").mockImplementation(async (algorithm, data) => {
    const result = await digest(algorithm, data)
    if (++calls === 1) {
      entered.resolve()
      await release.promise
    }
    return result
  })
  try {
    const method = hooks.auth?.methods[0]
    if (method?.type !== "oauth") throw new Error("browser OAuth method missing")
    const first = method.authorize().catch((error: unknown) => error)
    await entered.promise
    const current = await method.authorize()
    if (current.method !== "auto") throw new Error("unexpected OAuth callback mode")
    release.resolve()
    expect(await first).toMatchObject({ message: "Superseded by a newer authorization request" })
    const result = current.callback().catch((error: unknown) => error)
    await fixture.cancel(new URL(current.url).searchParams.get("state")!)
    expect(await result).toMatchObject({ message: "Login cancelled" })
    expect(fixture.servers).toHaveLength(1)
    expect(fixture.servers[0].listening).toBe(false)
  } finally {
    release.resolve()
    spy.mockRestore()
    await hooks.dispose?.()
  }
})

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
      if (server.listening) await fixture.cancel(new URL(authorization.url).searchParams.get("state")!)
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
    await fixture.cancel(new URL(authorization.url).searchParams.get("state")!)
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
    await fixture.cancel(new URL(current.url).searchParams.get("state")!)
    await second
  }
  expect(fixture.servers[0].listening).toBe(false)
})

test.each(providers)(
  "$name waits for the shared callback listener during concurrent startup",
  async ({ name, plugin }) => {
    await using fixture = callbackServers()
    const hooks = await plugin({} as PluginInput)
    const method = hooks.auth?.methods[0]
    if (method?.type !== "oauth") throw new Error("browser OAuth method missing")
    const settled = await Promise.allSettled([method.authorize(), method.authorize()])
    if (name === "ChatGPT") {
      expect(settled[0]).toMatchObject({
        status: "rejected",
        reason: { message: "Superseded by a newer authorization request" },
      })
      expect(settled[1].status).toBe("fulfilled")
    }
    const attempts = settled.flatMap((attempt) => (attempt.status === "fulfilled" ? [attempt.value] : []))
    const results = attempts.map((attempt) => {
      if (attempt.method !== "auto") throw new Error("unexpected OAuth callback mode")
      return attempt.callback().catch((error: unknown) => error)
    })
    try {
      expect(fixture.servers).toHaveLength(1)
      expect(fixture.servers[0].listening).toBe(true)
    } finally {
      await fixture.cancel(attempts.map((attempt) => new URL(attempt.url).searchParams.get("state")!))
      await Promise.all(results)
    }
    expect(fixture.servers[0].listening).toBe(false)
  },
)

function callbackServers(occupiedPort?: number) {
  const servers: Server[] = []
  const listen = Server.prototype.listen
  const spy = spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, ...args: unknown[]) {
    servers.push(this)
    return Reflect.apply(listen, this, [servers.length === 1 ? (occupiedPort ?? 0) : 0, ...args.slice(1)])
  })
  return {
    servers,
    async cancel(states: string | string[]) {
      const server = servers.at(-1)!
      // Recover a broken listener only for cleanup when testing a failing implementation.
      if (!server.listening)
        await new Promise<void>((resolve) => Reflect.apply(listen, server, [0, "127.0.0.1", resolve]))
      const address = server.address()
      if (!address || typeof address === "string") throw new Error("callback server has no address")
      for (const state of typeof states === "string" ? [states] : states) {
        const response = await fetch(`http://127.0.0.1:${address.port}/cancel?${new URLSearchParams({ state })}`)
        await response.text()
        if (response.ok) return
      }
      throw new Error("No active OAuth attempt matched cancellation")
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
