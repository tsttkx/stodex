import { expect, test } from "bun:test"
import path from "node:path"
import { Layer, Option } from "effect"
import { HttpRouter, HttpServer } from "effect/unstable/http"
import { HttpApi, HttpApiBuilder } from "effect/unstable/httpapi"
import { Database } from "@opencode-ai/core/database/database"
import { Global } from "@opencode-ai/core/global"
import { FileSystemSearch } from "@opencode-ai/core/filesystem/search"
import { buildLocationServiceMap } from "@opencode-ai/core/location-services"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { PtyTicket } from "@opencode-ai/core/pty/ticket"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FileSystemGroup } from "@opencode-ai/protocol/groups/fs"
import { SchemaErrorMiddleware } from "@opencode-ai/protocol/middleware/schema-error"
import { FileSystemHandler } from "../src/handlers/fs"
import { schemaErrorLayer } from "../src/middleware/schema-error"
import { authorizationLayer } from "../src/middleware/authorization"
import { ServerAuth } from "../src/auth"
import { layer } from "../src/location"
import { tmpdir } from "../../core/test/fixture/tmpdir"

test("file reads reject invalid URI encoding and preserve encoded filenames", async () => {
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
    HttpApiBuilder.layer(HttpApi.make("server").add(FileSystemGroup).middleware(SchemaErrorMiddleware)).pipe(
      Layer.provide(FileSystemHandler),
      Layer.provide(layer),
      Layer.provide(authorizationLayer),
      Layer.provide(ServerAuth.Config.configLayer({ username: "opencode", password: Option.none() })),
      Layer.provide(schemaErrorLayer),
      Layer.provide(services),
      Layer.provide(LayerNode.compile(PtyTicket.node)),
      Layer.provide(HttpServer.layerServices),
    ),
    { disableLogger: true },
  )
  try {
    for (const invalid of ["%", "%GG", "%E0%A4%A"]) {
      const response = await web.handler(new Request(`http://localhost/api/fs/read/${invalid}`))
      expect([400, 404]).toContain(response.status)
    }
    for (const filename of ["中文 文件.txt", "percent%25.txt"]) {
      await Bun.write(path.join(directory.path, filename), `contents of ${filename}`)
      const response = await web.handler(
        new Request(
          `http://localhost/api/fs/read/${encodeURIComponent(filename)}?location[directory]=${encodeURIComponent(directory.path)}`,
        ),
      )
      expect(response.status).toBe(200)
      expect(await response.text()).toBe(`contents of ${filename}`)
    }
  } finally {
    await web.dispose()
  }
}, 15_000)
