import assert from "node:assert/strict"
import { Server } from "node:http"
import { mock, spyOn } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"

// This runs in its own Bun process so replacing the browser boundary cannot affect other tests.
mock.module("open", () => ({ default: async () => undefined }))
const { DigitalOceanAuthPlugin } = await import("../../src/plugin/digitalocean")
const { SnowflakeCortexAuthPlugin } = await import("../../src/plugin/snowflake-cortex")

for (const provider of [
  { name: "DigitalOcean", plugin: DigitalOceanAuthPlugin, path: "/auth/token" },
  { name: "Snowflake", plugin: SnowflakeCortexAuthPlugin, path: "/" },
]) {
  const servers: Server[] = []
  const listen = Server.prototype.listen
  const spy = spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, ...args: unknown[]) {
    servers.push(this)
    return Reflect.apply(listen, this, [0, ...args.slice(1)])
  })
  try {
    const hooks = await provider.plugin({} as PluginInput)
    const method = hooks.auth?.methods[0]
    assert.equal(method?.type, "oauth")
    if (method?.type !== "oauth") throw new Error("OAuth method missing")
    const first = await method.authorize({ account: "fixture-account" })
    assert.equal(first.method, "auto")
    if (first.method !== "auto") throw new Error("auto callback missing")
    const result = first.callback()
    const server = servers.at(-1)!
    const address = server.address()
    assert(address && typeof address !== "string")
    const url = `http://127.0.0.1:${address.port}${provider.path}`
    const state = new URL(first.url).searchParams.get("state")!
    const sendError = async (state: string) => {
      const response =
        provider.name === "DigitalOcean"
          ? await fetch(url, { method: "POST", body: JSON.stringify({ error: "access_denied", state }) })
          : await fetch(`${url}?${new URLSearchParams({ error: "access_denied", state })}`)
      await response.text()
      return response.status
    }
    try {
      assert.equal(address.address, "127.0.0.1")
      if (provider.name === "DigitalOcean") {
        for (const streamed of [false, true]) {
          const body = "x".repeat(1_048_577)
          const response = await fetch(url, {
            method: "POST",
            body: streamed
              ? new ReadableStream({
                  start(controller) {
                    controller.enqueue(new TextEncoder().encode(body.slice(0, 524_288)))
                    controller.enqueue(new TextEncoder().encode(body.slice(524_288)))
                    controller.close()
                  },
                })
              : body,
          })
          assert.equal(response.status, 413)
          assert.deepEqual(await response.json(), { error: "payload_too_large" })
          assert(server.listening)
        }
        for (const body of ["null", "[]", '"token"', "{invalid"]) {
          const response = await fetch(url, { method: "POST", body })
          assert.equal(response.status, 400)
          await response.text()
          assert(server.listening)
        }
      }
      assert.equal(await sendError("wrong-state"), 400)
      assert(server.listening)
    } finally {
      await sendError(state)
      assert.deepEqual(await result, { type: "failed" })
    }
    assert.equal(server.listening, false)

    const previous = await method.authorize({ account: "fixture-account" })
    if (previous.method !== "auto") throw new Error("auto callback missing")
    const old = previous.callback()
    const current = await method.authorize({ account: "fixture-account" })
    if (current.method !== "auto") throw new Error("auto callback missing")
    const next = current.callback()
    const currentServer = servers.at(-1)!
    try {
      assert.deepEqual(await old, { type: "failed" })
      assert(currentServer.listening)
    } finally {
      const address = currentServer.address()
      assert(address && typeof address !== "string")
      const state = new URL(current.url).searchParams.get("state")!
      const url = `http://127.0.0.1:${address.port}${provider.path}`
      const response =
        provider.name === "DigitalOcean"
          ? await fetch(url, { method: "POST", body: JSON.stringify({ error: "access_denied", state }) })
          : await fetch(`${url}?${new URLSearchParams({ error: "access_denied", state })}`)
      await response.text()
      assert.deepEqual(await next, { type: "failed" })
    }
    assert.equal(currentServer.listening, false)
    console.log(`${provider.name} callback scenarios passed`)
  } finally {
    spy.mockRestore()
    for (const server of servers) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}
