import assert from "node:assert/strict"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/unstable/http"
import { AppNodeBuilder } from "../../src/effect/app-node-builder"
import { LayerNode } from "../../src/effect/layer-node"
import { LayerNodePlatform } from "../../src/effect/app-node-platform"
import { PermissionV2 } from "../../src/permission"
import { SessionSchema } from "../../src/session/schema"
import { ToolOutputStore } from "../../src/tool-output-store"
import { ToolRegistry } from "../../src/tool/registry"
import { WebFetchTool } from "../../src/tool/webfetch"
import { toolIdentity } from "../lib/tool"

const converters = () => Object.keys(require.cache).filter((file) => /(?:web-content|turndown|htmlparser2)/.test(file))

assert.deepEqual(converters(), [])

if (process.argv.includes("--helpers")) {
  // The compiled regression rejects converter evaluation before this boundary.
  process.env.STODEX_TEST_ALLOW_WEB_CONVERTERS = "1"
  const html = "<h1>Hello</h1><p>world <strong>wide</strong></p><script>bad()</script>"
  assert.equal(WebFetchTool.extractTextFromHTML(html), "Helloworld wide")
  assert.equal(WebFetchTool.convertHTMLToMarkdown(html), "# Hello\n\nworld **wide**")
  process.stdout.write("WEBFETCH_SYNC_HELPERS_OK\n")
}

if (!process.argv.includes("--helpers")) {
  const layer = AppNodeBuilder.build(LayerNode.group([ToolRegistry.node, ToolRegistry.toolsNode, WebFetchTool.node]), [
    [PermissionV2.node, Layer.mock(PermissionV2.Service, { assert: () => Effect.void })],
    [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
    [
      LayerNodePlatform.httpClient,
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response("<p>首次 <strong>调用</strong></p><script>bad()</script>", {
                headers: { "content-type": "text/html; charset=utf-8" },
              }),
            ),
          ),
        ),
      ),
    ],
  ])
  await Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const tools = yield* registry.materialize()
      assert.deepEqual(
        tools.definitions.map((tool) => tool.name),
        ["webfetch"],
      )
      assert.deepEqual(converters(), [])
      process.env.STODEX_TEST_ALLOW_WEB_CONVERTERS = "1"
      const output = yield* tools.settle({
        sessionID: SessionSchema.ID.make("ses_webfetch_lazy"),
        ...toolIdentity,
        call: {
          type: "tool-call",
          id: "lazy-first-call",
          name: "webfetch",
          input: { url: "https://example.com", format: "markdown" },
        },
      })
      assert.deepEqual(output.result, { type: "text", value: "首次 **调用**" })
      if (!process.argv.includes("--bundled")) assert.notEqual(converters().length, 0)
    }).pipe(Effect.provide(layer), Effect.scoped),
  )
  process.stdout.write("WEBFETCH_LAZY_REGISTRATION_OK\n")
}
