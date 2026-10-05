import { expect, test } from "bun:test"
import path from "node:path"
import { Layer, Option } from "effect"
import { HttpRouter, HttpServer } from "effect/unstable/http"
import { HttpApi, HttpApiBuilder } from "effect/unstable/httpapi"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FileSystemSearch } from "@opencode-ai/core/filesystem/search"
import { Global } from "@opencode-ai/core/global"
import { buildLocationServiceMap } from "@opencode-ai/core/location-services"
import { PtyTicket } from "@opencode-ai/core/pty/ticket"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { IntegrationGroup } from "@opencode-ai/protocol/groups/integration"
import { SchemaErrorMiddleware } from "@opencode-ai/protocol/middleware/schema-error"
import { ServerAuth } from "../src/auth"
import { IntegrationHandler } from "../src/handlers/integration"
import { layer } from "../src/location"
import { authorizationLayer } from "../src/middleware/authorization"
import { schemaErrorLayer } from "../src/middleware/schema-error"
import { tmpdir } from "../../core/test/fixture/tmpdir"

test("invalid integration requests return declared errors through the real HTTP handlers", async () => {
  await using directory = await tmpdir()
  const services = buildLocationServiceMap([
    [Database.node, Database.layerFromPath(":memory:")],
    [
      Global.node,
      Global.layerWith({ data: directory.path, state: directory.path, config: path.join(directory.path, "config") }),
    ],
    [SessionExecution.node, SessionExecution.noopLayer],
    [FileSystemSearch.node, { ...FileSystemSearch.node, implementation: FileSystemSearch.ripgrepLayer }],
  ])
  const web = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(HttpApi.make("server").add(IntegrationGroup).middleware(SchemaErrorMiddleware)).pipe(
      Layer.provide(IntegrationHandler),
      Layer.provide(layer),
      Layer.provide(authorizationLayer),
      Layer.provide(schemaErrorLayer),
      Layer.provide(ServerAuth.Config.configLayer({ username: "opencode", password: Option.none() })),
      Layer.provide(services),
      Layer.provide(LayerNode.compile(PtyTicket.node)),
      Layer.provide(HttpServer.layerServices),
    ),
    { disableLogger: true },
  )
  try {
    for (const input of [
      { route: "missing/connect/key", body: { key: "fixture" } },
      { route: "missing/connect/oauth", body: { methodID: "missing", inputs: {} } },
      { route: "attempt/con_missing/complete", body: { code: "fixture" } },
    ]) {
      const response = await web.handler(
        new Request(
          `http://localhost/api/integration/${input.route}?location[directory]=${encodeURIComponent(directory.path)}`,
          { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input.body) },
        ),
      )
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        _tag: "InvalidRequestError",
        kind: "integration_authorization",
        message: "Authentication failed",
      })
    }
  } finally {
    await web.dispose()
  }
}, 15_000)
