import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"
import { isTitleRequest } from "../lib/llm-server"

test("ordinary server requests and invalidated Core turns do not initialize the legacy AI SDK", async () => {
  const hits: { body: unknown; authorization: string | null }[] = []
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      hits.push({ body: await request.json(), authorization: request.headers.get("authorization") })
      return new Response([
        { choices: [{ index: 0, delta: { role: "assistant", content: "NATIVE_BOUNDARY_OK" }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
      ].map((chunk) => "data: " + JSON.stringify({ id: "chatcmpl-boundary", object: "chat.completion.chunk", created: 1, model: "boundary-model", ...chunk }) + "\n\n").join("") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      })
    },
  })
  try {
    await using directory = await tmpdir({
      config: {
        formatter: false,
        lsp: false,
        autoMemoryEnabled: false,
        autoDreamEnabled: false,
        model: "boundary/boundary-model",
        provider: {
          boundary: {
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: provider.url.origin + "/v1", apiKey: "first-key" },
            models: { "boundary-model": { limit: { context: 64000, output: 2048 } } },
          },
        },
      },
    })
    const sdkTypes = Bun.resolveSync("@modelcontextprotocol/sdk/types.js", import.meta.dir)
    const sdkZod = path.dirname(path.dirname(Bun.resolveSync("zod/v4", path.dirname(sdkTypes))))
    const appZod = path.dirname(path.dirname(Bun.resolveSync("zod/v4", import.meta.dir)))
    const script = `
      let legacy = false
      let sdkLoads = 0
      Bun.plugin({ name: "legacy-ai-execution-boundary", setup(build) {
        build.onLoad({ filter: /[\\\\/]server[\\\\/]routes[\\\\/]instance[\\\\/]httpapi[\\\\/](?:api|public)\\.ts$/ }, args => {
          throw new Error("PUBLIC_DOC_SCHEMA_LOADED_DURING_ORDINARY_SESSION: " + args.path)
        })
        build.onLoad({ filter: /[\\\\/]tool[\\\\/]coordinator-state\\.ts$/ }, args => {
          throw new Error("COORDINATOR_STATE_LOADED_WITHOUT_WORKFLOW: " + args.path)
        })
        build.onLoad({ filter: /[\\\\/]@modelcontextprotocol[\\\\/]sdk[\\\\/]dist[\\\\/]esm[\\\\/](?:types|shared[\\\\/]auth)\\.js$/ }, args => {
          throw new Error("MCP_SDK_SCHEMAS_LOADED_WITHOUT_MCP: " + args.path)
        })
        if (${JSON.stringify(sdkZod !== appZod)}) build.onLoad({ filter: new RegExp(${JSON.stringify(sdkZod.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))}) }, args => {
          throw new Error("MCP_SECOND_ZOD_LOADED_WITHOUT_MCP: " + args.path)
        })
        build.onLoad({ filter: new RegExp(${JSON.stringify(appZod.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))}) }, async args => {
          if (!legacy) throw new Error("APP_ZOD_LOADED_DURING_NATIVE_TURN: " + args.path)
          return { loader: "js", contents: await Bun.file(args.path).text() }
        })
        build.onLoad({ filter: /[\\\\/](?:@ai-sdk[\\\\/]provider-utils[\\\\/]dist[\\\\/]index\\.m?js|decimal\\.js[\\\\/]decimal\\.(?:js|mjs)|tool[\\\\/]lsp-formatters\\.ts)$/ }, async args => {
          if (!legacy) throw new Error("OPTIONAL_TOOL_OR_COST_MODULE_DURING_NATIVE_TURN: " + args.path)
          return { loader: args.path.endsWith(".ts") ? "ts" : "js", contents: await Bun.file(args.path).text() }
        })
        build.onLoad({ filter: /[\\\\/]@effect[\\\\/]opentelemetry[\\\\/](?:dist|src)[\\\\/]Tracer\\.(?:js|ts)$/ }, async args => {
          if (!legacy) throw new Error("LEGACY_TRACER_LOADED_BEFORE_EXECUTION: " + args.path)
          return { loader: args.path.endsWith(".ts") ? "ts" : "js", contents: await Bun.file(args.path).text() }
        })
        build.onLoad({ filter: /[\\\\/](?:opencode-gitlab-auth[\\\\/]dist[\\\\/]callback-server\\.js|fastify[\\\\/]|@fastify[\\\\/]rate-limit[\\\\/])/ }, args => {
          throw new Error("OAUTH_CALLBACK_SERVER_LOADED_DURING_ORDINARY_SESSION: " + args.path)
        })
        build.onLoad({ filter: /[\\\\/](?:ai|@ai-sdk[\\\\/]gateway)[\\\\/]dist[\\\\/]index\\.m?js$/ }, async args => {
          if (!legacy) throw new Error("LEGACY_AI_LOADED_BEFORE_EXECUTION: " + args.path)
          sdkLoads++
          return { loader: "js", contents: await Bun.file(args.path).text() }
        })
      } })
      const { Server } = await import("./src/server/server")
      const server = await Server.listen({ hostname: "127.0.0.1", port: 0, preferDefaultPort: false })
      const headers = { "x-stodex-directory": ${JSON.stringify(directory.path)}, "content-type": "application/json" }
      const request = async (route, body, method = body === undefined ? "GET" : "POST") => {
        const response = await fetch(new URL(route, server.url), { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
        if (!response.ok) throw new Error(route + ": " + response.status + " " + await response.text())
        return response.status === 204 ? undefined : response.json()
      }
      await request("/config/providers")
      await request("/agent")
      const session = (await request("/api/session", {
        title: "Native startup boundary", location: { directory: ${JSON.stringify(directory.path)} },
        agent: "general", model: { providerID: "boundary", id: "boundary-model" },
      })).data
      const base = "/api/session/" + session.id
      const workflow = await request("/experimental/coordinator/state?sessionID=" + session.id)
      if (JSON.stringify(workflow) !== JSON.stringify({ tasks: [], jobs: [], executions: [] }))
        throw new Error("Empty workflow query changed its result")
      const { readCoordinatorSnapshot } = await import("./src/server/routes/instance/httpapi/handlers/coordinator")
      const emptySnapshot = readCoordinatorSnapshot(${JSON.stringify(directory.path)}, session.id)
      if (emptySnapshot instanceof Promise || JSON.stringify(emptySnapshot) !== JSON.stringify(workflow))
        throw new Error("Synchronous empty workflow snapshot changed its contract")
      if (await Bun.file(${JSON.stringify(path.join(directory.path, ".stodex/local/coordinator.sqlite"))}).exists())
        throw new Error("Empty workflow read created a coordinator database")
      await request(base + "/prompt", { id: "msg_ai_boundary_first", prompt: { text: "BOUNDARY_FIRST", attachments: [] }, resume: false })
      await request(base + "/resume", {})
      await request("/config", { provider: { boundary: { options: { apiKey: "second-key" } } } }, "PATCH")
      const catalog = await request("/config/providers")
      await request(base + "/prompt", { id: "msg_ai_boundary_second", prompt: { text: "BOUNDARY_SECOND", attachments: [] }, resume: false })
      await request(base + "/resume", {})
      const history = await request(base + "/message")
      await request("/experimental/coordinator/state?sessionID=" + session.id)
      if (!JSON.stringify(history).includes("NATIVE_BOUNDARY_OK")) throw new Error("Native reply was not persisted")
      if (sdkLoads !== 0) throw new Error("Legacy SDK initialized during native execution")

      legacy = true
      const { MessageV2 } = await import("./src/session/message-v2")
      const model = catalog.providers.find(provider => provider.id === "boundary").models["boundary-model"]
      const converted = await MessageV2.toModelMessages([{
        info: { id: "msg_legacy_boundary", sessionID: session.id, role: "user", time: { created: 1 }, agent: "general", model: { providerID: "boundary", modelID: "boundary-model" } },
        parts: [{ id: "prt_legacy_boundary", messageID: "msg_legacy_boundary", sessionID: session.id, type: "text", text: "LEGACY_BOUNDARY_INPUT" }],
      }], model)
      if (!JSON.stringify(converted).includes("LEGACY_BOUNDARY_INPUT")) throw new Error("Legacy conversion lost user content")
      if (sdkLoads === 0) throw new Error("Legacy conversion did not exercise the SDK import boundary")
      const ai = await import("ai")
      const provider = await import("@ai-sdk/provider")
      const utils = await import("@ai-sdk/provider-utils")
      for (const name of ["APICallError", "LoadAPIKeyError"])
        if (ai[name] !== provider[name]) throw new Error("Changed error class identity: " + name)
      const helpers = require("./src/util/ai-tool-helpers")
      for (const name of ["tool", "jsonSchema", "dynamicTool"])
        if (ai[name] !== utils[name] || helpers[name] !== utils[name]) throw new Error("Changed helper identity: " + name)
      const { Decimal } = await import("decimal.js")
      const { Session } = await import("./src/session/session")
      const precision = Decimal.precision
      try {
        Decimal.set({ precision: 2 })
        const usage = Session.getUsage({ model: {}, usage: {}, metadata: { copilot: { totalNanoAiu: 123456789 } } })
        if (usage.cost !== 0.0012) throw new Error("Cost did not use the configured ESM Decimal instance")
      } finally {
        Decimal.set({ precision })
      }
      console.log("NATIVE_AND_LEGACY_BOUNDARIES_OK")
      await server.stop(true)
      process.exit(0)
    `
    const child = Bun.spawn([process.execPath, "--conditions=browser", "--eval", script], {
      cwd: path.resolve(import.meta.dir, "../.."),
      env: { ...process.env, STODEX_DB: path.join(directory.path, "boundary.sqlite") },
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(60_000),
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    if (code !== 0) throw new Error(stderr || stdout)
    expect(stdout).toContain("NATIVE_AND_LEGACY_BOUNDARIES_OK")
    const first = hits.find((hit) => !isTitleRequest(hit.body) && JSON.stringify(hit.body).includes("BOUNDARY_FIRST"))
    const second = hits.find((hit) => !isTitleRequest(hit.body) && JSON.stringify(hit.body).includes("BOUNDARY_SECOND"))
    expect(first?.authorization).toBe("Bearer first-key")
    expect(second?.authorization).toBe("Bearer second-key")
    expect(JSON.stringify(second?.body)).toContain("BOUNDARY_FIRST")
    expect(JSON.stringify(second?.body)).toContain("NATIVE_BOUNDARY_OK")
  } finally {
    await provider.stop(true)
  }
}, 65_000)
