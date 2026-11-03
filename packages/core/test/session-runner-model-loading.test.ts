import { expect, test } from "bun:test"

test.each([
  ["@ai-sdk/openai", "openai-responses"],
  ["@ai-sdk/anthropic", "anthropic-messages"],
  ["@ai-sdk/openai-compatible", "openai-compatible-chat"],
])("model resolution loads only the selected protocol: %s", async (packageName, protocol) => {
  const script = `
    import { Effect } from "effect"
    import { ModelV2 } from "./src/model"
    import { ProviderV2 } from "./src/provider"
    let resolving = false
    const loaded = []
    Bun.plugin({ name: "selected-protocol-boundary", setup(build) {
      build.onLoad({ filter: /[\\\\/]llm[\\\\/]src[\\\\/]protocols[\\\\/](anthropic-messages|openai-responses|openai-compatible-chat)\\.ts$/ }, async args => {
        const name = args.path.replaceAll("\\\\", "/").split("/").at(-1).replace(/\\.ts$/, "")
        if (!resolving || name !== ${JSON.stringify(protocol)}) throw new Error("Unexpected protocol initialization: " + name)
        loaded.push(name)
        return { contents: await Bun.file(args.path).text(), loader: "ts" }
      })
    } })
    const { SessionRunnerModel } = await import("./src/session/runner/model")
    await import("./src/session/runner/llm")
    if (loaded.length) throw new Error("Protocol initialized while only loading model metadata")
    resolving = true
    const model = await Effect.runPromise(SessionRunnerModel.fromCatalogModel(ModelV2.Info.make({
      id: ModelV2.ID.make("test-model"), providerID: ProviderV2.ID.make("test-provider"), name: "Test model",
      api: { id: "test-model", type: "aisdk", package: ${JSON.stringify(packageName)}, url: "https://example.test/v1" },
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      request: { headers: {}, body: {} }, variants: [], time: { released: 0 }, cost: [], status: "active", enabled: true,
      limit: { context: 100, output: 20 },
    })))
    if (loaded.join() !== ${JSON.stringify(protocol)} || model.route.protocol !== ${JSON.stringify(protocol === "openai-compatible-chat" ? "openai-chat" : protocol)})
      throw new Error("Selected protocol was not resolved")
    console.log("PROTOCOL_BOUNDARY_OK")
  `
  const child = Bun.spawn([process.execPath, "--eval", script], { stdout: "pipe", stderr: "pipe" })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
  expect(stdout).toContain("PROTOCOL_BOUNDARY_OK")
}, 20_000)
