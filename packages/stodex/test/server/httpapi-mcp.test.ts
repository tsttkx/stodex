import { describe, expect } from "bun:test"
import { Context, Effect, Layer } from "effect"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { McpPaths } from "../../src/server/routes/instance/httpapi/groups/mcp"
import { Server } from "../../src/server/server"
import { resetDatabase } from "../fixture/db"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import path from "node:path"
import { InstanceStore } from "../../src/project/instance-store"

const context = Context.empty() as Context.Context<unknown>
const testStateLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* Effect.promise(() => resetDatabase())
    yield* Effect.addFinalizer(() => Effect.promise(() => resetDatabase()).pipe(Effect.ignore))
  }),
)
const it = testEffect(testStateLayer)

function app() {
  return Server.Default().app
}
type TestApp = ReturnType<typeof app>
type TestHandler = ReturnType<typeof HttpApiApp.webHandler>

const request = Effect.fnUntraced(function* (
  handler: TestHandler,
  route: string,
  directory: string,
  init?: RequestInit,
) {
  const headers = new Headers(init?.headers)
  headers.set("x-stodex-directory", directory)
  return yield* Effect.promise(() =>
    Promise.resolve(
      handler.handler(
        new Request(`http://localhost${route}`, {
          ...init,
          headers,
        }),
        context,
      ),
    ),
  )
})

const json = <A>(response: Response) => Effect.promise(() => response.json() as Promise<A>)

const readResponse = Effect.fnUntraced(function* (input: { app: TestApp; path: string; headers: HeadersInit }) {
  const response = yield* Effect.promise(() =>
    Promise.resolve(input.app.request(input.path, { method: "POST", headers: input.headers })),
  )
  return {
    status: response.status,
    body: yield* Effect.promise(() => response.text()),
  }
})

describe("mcp HttpApi", () => {
  it.instance("project .mcp.json allow-all includes future servers but preserves a declined server", () => Effect.gen(function* () {
    const tmp = yield* TestInstance
    const handler = HttpApiApp.webHandler()
    const choose = (name: string, choice: string) => request(handler, McpPaths.project, tmp.directory, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, choice }),
    })
    expect((yield* choose("declined", "no")).status).toBe(200)
    expect((yield* choose("approved", "yes_all")).status).toBe(200)
    const saved = yield* Effect.promise(() => Bun.file(path.join(tmp.directory, ".stodex", "settings.local.json")).json())
    expect(saved).toMatchObject({ keepOtherSettings: true, enableAllProjectMcpServers: true, disabledMcpjsonServers: ["declined"] })
    const file = path.join(tmp.directory, ".mcp.json")
    const raw = yield* Effect.promise(() => Bun.file(file).json())
    raw.mcpServers.future = raw.mcpServers.approved
    yield* Effect.promise(() => Bun.write(file, JSON.stringify(raw)))
    yield* InstanceStore.use.disposeDirectory(tmp.directory)
    expect(yield* json(yield* request(handler, McpPaths.project, tmp.directory))).toEqual({ pending: [], errors: [] })
    expect(yield* json(yield* request(handler, McpPaths.inspect, tmp.directory))).toMatchObject({
      declined: { status: "disabled", tools: [] }, approved: { status: "connected" }, future: { status: "connected" },
    })
    expect((yield* choose("missing", "yes")).status).toBe(404)
  }), { init: (directory) => Effect.gen(function* () {
    const server = { command: process.execPath, args: [path.join(import.meta.dir, "../fixture/mcp-lifecycle-stdio.ts")] }
    yield* Effect.promise(() => Bun.write(path.join(directory, ".mcp.json"), JSON.stringify({ mcpServers: { declined: server, approved: server } })))
    yield* Effect.promise(() => Bun.write(path.join(directory, ".stodex", "settings.local.json"), JSON.stringify({ keepOtherSettings: true })))
  }) }, { timeout: 40000 })

  it.instance("project .mcp.json requires approval, connects real tools and remembers disabled state", () => Effect.gen(function* () {
    const tmp = yield* TestInstance
    const handler = HttpApiApp.webHandler()
    const file = path.join(tmp.directory, ".mcp.json")
    const original = yield* Effect.promise(() => Bun.file(file).text())
    const pending = yield* request(handler, McpPaths.project, tmp.directory)
    expect(pending.status).toBe(200)
    expect(yield* json(pending)).toEqual({ pending: [{ name: "demo", configPath: file }], errors: [] })
    const before = yield* request(handler, McpPaths.inspect, tmp.directory)
    expect(yield* json(before)).toMatchObject({ demo: { status: "disabled", configPath: file, scope: "project", tools: [] } })
    const approved = yield* request(handler, McpPaths.project, tmp.directory, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "demo", choice: "yes" }) })
    expect(approved.status).toBe(200)
    expect(yield* json(yield* request(handler, McpPaths.inspect, tmp.directory))).toMatchObject({ demo: { status: "connected", tools: [{ name: "current_directory" }] } })
    const saved = yield* Effect.promise(() => Bun.file(path.join(tmp.directory, ".stodex", "settings.local.json")).json())
    expect(saved.enabledMcpjsonServers).toEqual(["demo"])
    yield* InstanceStore.use.disposeDirectory(tmp.directory)
    expect(yield* json(yield* request(handler, McpPaths.project, tmp.directory))).toEqual({ pending: [], errors: [] })
    expect(yield* json(yield* request(handler, McpPaths.inspect, tmp.directory))).toMatchObject({ demo: { status: "connected" } })
    expect((yield* request(handler, "/mcp/demo/enabled", tmp.directory, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) })).status).toBe(200)
    yield* InstanceStore.use.disposeDirectory(tmp.directory)
    expect(yield* json(yield* request(handler, McpPaths.inspect, tmp.directory))).toMatchObject({ demo: { status: "disabled", tools: [] } })
    expect(yield* json(yield* request(handler, McpPaths.project, tmp.directory))).toEqual({ pending: [], errors: [] })
    expect(yield* Effect.promise(() => Bun.file(file).text())).toBe(original)
  }), { init: (directory) => Effect.promise(async () => { await Bun.write(path.join(directory, ".mcp.json"), JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [path.join(import.meta.dir, "../fixture/mcp-lifecycle-stdio.ts")] } } })) }) }, { timeout: 30000 })

  it.instance("inspects real MCP tools and persists enabled state across instance reloads", () => Effect.gen(function* () {
    const tmp = yield* TestInstance
    const handler = HttpApiApp.webHandler()
    const initial = yield* request(handler, McpPaths.inspect, tmp.directory)
    expect(initial.status).toBe(200)
    expect(yield* json(initial)).toMatchObject({ demo: { status: "disabled", scope: "project", configPath: path.join(tmp.directory, "stodex.json"), tools: [] } })
    expect(yield* json(yield* request(handler, "/config", tmp.directory))).toMatchObject({ mcp: { demo: { enabled: false } } })
    const enabled = yield* request(handler, "/mcp/demo/enabled", tmp.directory, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: true }) })
    expect(enabled.status).toBe(200)
    expect(yield* json(yield* request(handler, "/config", tmp.directory))).toMatchObject({ mcp: { demo: { enabled: true } } })
    const details = yield* json<Record<string, { status: string; tools: Array<{ name: string; fullName: string }> }>>(yield* request(handler, McpPaths.inspect, tmp.directory))
    expect(details.demo?.status).toBe("connected")
    expect(details.demo?.tools[0]?.name).toBe("current_directory")
    expect(details.demo?.tools[0]?.fullName).toBeTruthy()
    const disabled = yield* request(handler, "/mcp/demo/enabled", tmp.directory, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) })
    expect(disabled.status).toBe(200)
    expect(yield* json(yield* request(handler, "/config", tmp.directory))).toMatchObject({ mcp: { demo: { enabled: false } } })
    expect(yield* json(yield* request(handler, McpPaths.inspect, tmp.directory))).toMatchObject({ demo: { status: "disabled", tools: [] } })
    const saved = yield* Effect.promise(() => Bun.file(path.join(tmp.directory, ".stodex", "stodex.json")).json())
    expect(saved).toMatchObject({ mcp: { demo: { enabled: false } } })
    expect(saved.mcp_origins).toBeUndefined()
    yield* InstanceStore.use.disposeDirectory(tmp.directory)
    const reloaded = yield* request(handler, McpPaths.inspect, tmp.directory)
    expect(yield* json(reloaded)).toMatchObject({ demo: { status: "disabled", tools: [] } })
    const missing = yield* request(handler, "/mcp/missing/enabled", tmp.directory, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) })
    expect(missing.status).toBe(404)
  }), { config: { mcp: { demo: { type: "local", command: [process.execPath, path.join(import.meta.dir, "../fixture/mcp-lifecycle-stdio.ts")], enabled: false } } } }, { timeout: 30000 })

  it.instance(
    "serves status endpoint",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const handler = HttpApiApp.webHandler()
        const response = yield* request(handler, McpPaths.status, tmp.directory)

        expect(response.status).toBe(200)
        expect(yield* json(response)).toEqual({ demo: { status: "disabled" } })
      }),
    {
      config: {
        mcp: {
          demo: {
            type: "local",
            command: ["echo", "demo"],
            enabled: false,
          },
        },
      },
    },
  )

  it.instance(
    "serves add, connect, and disconnect endpoints",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const handler = HttpApiApp.webHandler()
        const added = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "added",
            config: {
              type: "local",
              command: ["echo", "added"],
              enabled: false,
            },
          }),
        })
        expect(added.status).toBe(200)
        expect(yield* json(added)).toMatchObject({ added: { status: "disabled" } })

        const addedDisconnected = yield* request(handler, "/mcp/added/disconnect", tmp.directory, { method: "POST" })
        expect(addedDisconnected.status).toBe(200)
        expect(yield* json(addedDisconnected)).toBe(true)

        const connected = yield* request(handler, "/mcp/demo/connect", tmp.directory, { method: "POST" })
        expect(connected.status).toBe(200)
        expect(yield* json(connected)).toBe(true)

        const disconnected = yield* request(handler, "/mcp/demo/disconnect", tmp.directory, { method: "POST" })
        expect(disconnected.status).toBe(200)
        expect(yield* json(disconnected)).toBe(true)
      }),
    {
      config: {
        mcp: {
          demo: {
            type: "local",
            command: ["echo", "demo"],
            enabled: false,
          },
        },
      },
    },
  )

  it.instance(
    "serves deterministic OAuth endpoints",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const handler = HttpApiApp.webHandler()
        const start = yield* request(handler, "/mcp/demo/auth", tmp.directory, { method: "POST" })
        expect(start.status).toBe(400)

        const authenticate = yield* request(handler, "/mcp/demo/auth/authenticate", tmp.directory, { method: "POST" })
        expect(authenticate.status).toBe(400)

        const removed = yield* request(handler, "/mcp/demo/auth", tmp.directory, { method: "DELETE" })
        expect(removed.status).toBe(200)
        expect(yield* json(removed)).toEqual({ success: true })
      }),
    {
      config: {
        mcp: {
          demo: {
            type: "local",
            command: ["echo", "demo"],
            enabled: false,
          },
        },
      },
    },
  )

  it.instance(
    "returns unsupported OAuth error responses",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const dir = tmp.directory
        const headers = { "x-stodex-directory": dir }

        yield* Effect.forEach(["/mcp/demo/auth", "/mcp/demo/auth/authenticate"], (path) =>
          Effect.gen(function* () {
            const response = yield* readResponse({ app: app(), path, headers })

            expect(response).toEqual({
              status: 400,
              body: JSON.stringify({ error: "MCP server demo does not support OAuth" }),
            })
          }),
        )
      }),
    {
      config: {
        formatter: false,
        lsp: false,
        mcp: {
          demo: {
            type: "local",
            command: ["echo", "demo"],
            enabled: false,
          },
        },
      },
    },
  )

  it.instance(
    "returns typed not found errors for missing MCP servers",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const handler = HttpApiApp.webHandler()

        for (const input of [
          { method: "POST", route: "/mcp/missing/auth" },
          { method: "POST", route: "/mcp/missing/auth/authenticate" },
          { method: "POST", route: "/mcp/missing/auth/callback", body: JSON.stringify({ code: "code" }) },
          { method: "DELETE", route: "/mcp/missing/auth" },
          { method: "POST", route: "/mcp/missing/connect" },
          { method: "POST", route: "/mcp/missing/disconnect" },
        ]) {
          const response = yield* request(handler, input.route, tmp.directory, {
            method: input.method,
            headers: input.body ? { "content-type": "application/json" } : undefined,
            body: input.body,
          })

          expect(response.status).toBe(404)
          expect(yield* json(response)).toEqual({
            _tag: "McpServerNotFoundError",
            name: "missing",
            message: "MCP server not found: missing",
          })
        }
      }),
    { config: { mcp: {} } },
  )
})
