import { expect, test } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Global } from "@stodex-ai/core/global"
import { Server } from "../../src/server/server"
import { tmpdir } from "../fixture/fixture"
import { markPluginDependenciesReady } from "../fixture/plugin"

test("Core catalog preparation overlaps bootstrap but projection preserves legacy plugin mutations", async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const gate = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      entered.resolve()
      await release.promise
      return new Response("ready")
    },
  })
  await using directory = await tmpdir()
  const plugin = path.join(directory.path, "startup-plugin.ts")
  await Bun.write(plugin, `export default () => ({ config: async (config) => {
    await fetch(${JSON.stringify(gate.url.href)})
    config.username = "plugin-config-finished"
    config.provider["placement-test"].models["placement-model"].temperature = true
    config.provider["placement-test"].models["placement-model"].interleaved = { field: "reasoning_content" }
  } })`)
  await Bun.write(path.join(directory.path, "stodex.json"), JSON.stringify({
    plugin: [pathToFileURL(plugin).href],
    lsp: false,
    formatter: false,
    provider: { "placement-test": {
      npm: "@ai-sdk/openai-compatible",
      models: { "placement-model": { name: "Core model", limit: { context: 32000, output: 1024 } } },
    } },
  }))
  await markPluginDependenciesReady(Global.Path.config)
  const server = await Server.listen({ hostname: "127.0.0.1", port: 0, preferDefaultPort: false })
  const headers = { "x-stodex-directory": directory.path }
  const legacy = { complete: false, projected: false }
  const config = fetch(new URL("/config", server.url), { headers }).then(async (response) => {
    legacy.complete = true
    expect(response.status).toBe(200)
    return response.json()
  })
  try {
    await entered.promise
    const providers = fetch(new URL("/config/providers", server.url), {
      headers,
      signal: AbortSignal.timeout(10_000),
    }).then(async (response) => {
      legacy.projected = true
      expect(response.status).toBe(200)
      return response.json()
    })
    const catalog = await fetch(new URL("/api/model", server.url), { headers })
    expect(catalog.status).toBe(200)
    expect(JSON.stringify(await catalog.json())).toContain("Core model")
    expect(legacy.complete).toBe(false)
    expect(legacy.projected).toBe(false)
    release.resolve()
    expect((await config).username).toBe("plugin-config-finished")
    const projected = await providers
    expect(projected.providers.find((item: { id: string }) => item.id === "placement-test")
      .models["placement-model"].capabilities).toMatchObject({
        temperature: true,
        interleaved: { field: "reasoning_content" },
      })
  } finally {
    release.resolve()
    await config.catch(() => undefined)
    await server.stop(true)
    await gate.stop(true)
  }
}, 30_000)
