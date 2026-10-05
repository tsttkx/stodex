import { expect, test } from "bun:test"
import path from "node:path"
import { Context, Effect, Layer, Option } from "effect"
import type { LocationError, LocationServices } from "@opencode-ai/core/location-services"
import { HttpRouter, HttpServer } from "effect/unstable/http"
import { HttpApi, HttpApiBuilder } from "effect/unstable/httpapi"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { LocationServiceMap } from "@opencode-ai/core/location-service-map"
import { PtyTicket } from "@opencode-ai/core/pty/ticket"
import { PtyID } from "@opencode-ai/core/pty/schema"
import { Database } from "@opencode-ai/core/database/database"
import { Global } from "@opencode-ai/core/global"
import { buildLocationServiceMap } from "@opencode-ai/core/location-services"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { FileSystemSearch } from "@opencode-ai/core/filesystem/search"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { PtyGroup } from "@opencode-ai/protocol/groups/pty"
import { SchemaErrorMiddleware } from "@opencode-ai/protocol/middleware/schema-error"
import { ServerAuth } from "../src/auth"
import { PtyHandler } from "../src/handlers/pty"
import { layer } from "../src/location"
import { authorizationLayer } from "../src/middleware/authorization"
import { schemaErrorLayer } from "../src/middleware/schema-error"
import { PtyEnvironment } from "../src/pty-environment"
import { tmpdir } from "../../core/test/fixture/tmpdir"

test("invalid PTY tickets are rejected before initializing request directories", async () => {
  const initialized: string[] = []
  const services = Layer.effect(
    LocationServiceMap.Service,
    LocationServiceMap.make((ref) => {
      const unavailable: Effect.Effect<Context.Context<LocationServices>, LocationError> = Effect.gen(function* () {
        initialized.push(ref.directory)
        return yield* Effect.die("An unauthenticated request must not initialize a location")
      })
      return Layer.effectContext(unavailable)
    }),
  )
  const web = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(HttpApi.make("server").add(PtyGroup).middleware(SchemaErrorMiddleware)).pipe(
      Layer.provide(PtyHandler),
      Layer.provide(layer),
      Layer.provide(authorizationLayer),
      Layer.provide(schemaErrorLayer),
      Layer.provide(ServerAuth.Config.configLayer({ username: "opencode", password: Option.some("test-password") })),
      Layer.provide(services),
      Layer.provide(LayerNode.compile(LayerNode.group([PtyTicket.node, PtyEnvironment.node]))),
      Layer.provide(HttpServer.layerServices),
    ),
    { disableLogger: true },
  )
  try {
    const response = await web.handler(
      new Request("http://localhost/api/pty/pty_missing/connect?ticket=invalid&location[directory]=/untrusted"),
    )
    expect(initialized).toEqual([])
    expect(response.status).toBe(403)
  } finally {
    await web.dispose()
  }
})

test("PTY ticket checks retain directory decoding, workspace scope and single-use consumption", async () => {
  await using directory = await tmpdir()
  const project = path.join(directory.path, "中文 %25")
  await Bun.write(path.join(project, "test.txt"), "test")
  const tickets = await Effect.runPromise(PtyTicket.make())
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
    HttpApiBuilder.layer(HttpApi.make("server").add(PtyGroup).middleware(SchemaErrorMiddleware)).pipe(
      Layer.provide(PtyHandler),
      Layer.provide(layer),
      Layer.provide(authorizationLayer),
      Layer.provide(schemaErrorLayer),
      Layer.provide(ServerAuth.Config.configLayer({ username: "opencode", password: Option.some("test-password") })),
      Layer.provide(services),
      Layer.provide(Layer.succeed(PtyTicket.Service, tickets)),
      Layer.provide(LayerNode.compile(PtyEnvironment.node)),
      Layer.provide(HttpServer.layerServices),
    ),
    { disableLogger: true },
  )
  try {
    const ptyID = PtyID.ascending()
    const workspaceID = WorkspaceV2.ID.ascending()
    const scope = { ptyID, directory: project, workspaceID }
    const issued = await Effect.runPromise(tickets.issue(scope))
    const connect = (query: Record<string, string>, init?: RequestInit) =>
      web.handler(new Request(`http://localhost/api/pty/${ptyID}/connect?${new URLSearchParams(query)}`, init))
    const query = { ticket: issued.ticket, "location[directory]": project, "location[workspace]": workspaceID }
    expect((await connect({ ...query, "location[directory]": directory.path })).status).toBe(403)
    expect((await connect({ ...query, "location[workspace]": WorkspaceV2.ID.ascending() })).status).toBe(403)
    expect((await connect(query, { headers: { origin: "https://untrusted.invalid" } })).status).toBe(403)
    const noTicket = await connect({ "location[directory]": project })
    expect(noTicket.status).toBe(401)
    expect(noTicket.headers.get("www-authenticate")).toContain("Basic")
    // The PTY is deliberately missing: a valid ticket must reach the handler's established 404.
    expect((await connect({ ...query, "location[directory]": `${project.replaceAll("\\", "/")}/.` })).status).toBe(404)
    expect(
      (
        await connect(
          { ticket: issued.ticket },
          {
            headers: {
              "x-opencode-directory": encodeURIComponent(project),
              "x-opencode-workspace": workspaceID,
            },
          },
        )
      ).status,
    ).toBe(404)
    expect(await Effect.runPromise(tickets.consume({ ...scope, ticket: issued.ticket }))).toBe(true)
    expect((await connect(query)).status).toBe(403)
    expect(
      (
        await connect(
          { "location[directory]": project },
          {
            headers: {
              authorization: ServerAuth.header({ username: "opencode", password: "test-password" })!,
            },
          },
        )
      ).status,
    ).toBe(404)
  } finally {
    await web.dispose()
  }
}, 15_000)
