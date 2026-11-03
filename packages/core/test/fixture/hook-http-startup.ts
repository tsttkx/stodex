import assert from "node:assert/strict"
import { LayerNode } from "../../src/effect/layer-node"
import { ConfigHook } from "../../src/config/hook"
import { Hook } from "../../src/hook"
import { Location } from "../../src/location"
import { AbsolutePath } from "../../src/schema"
import { SessionSchema } from "../../src/session/schema"
import { Effect } from "effect"

const transportModules = () => Object.keys(require.cache).filter((file) => /[\\/](?:axios|form-data)[\\/]/.test(file))
assert.deepEqual(transportModules(), [])
assert.notEqual(process.env.STODEX_HOOK_TRANSPORT_LOADED, "1")

const requests: Array<{ path: string; body: unknown }> = []
const controller = new AbortController()
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    requests.push({ path: new URL(request.url).pathname, body: await request.json() })
    if (new URL(request.url).pathname === "/pending") {
      controller.abort()
      return new Promise<Response>(() => {})
    }
    return Response.json({ systemMessage: "HTTP hook loaded on demand" })
  },
})
const input = {
  sessionID: SessionSchema.ID.make("ses_http_lazy_startup"),
  stopHookActive: false,
  lastAssistantMessage: "done",
}

try {
  await Effect.runPromise(
    Effect.gen(function* () {
      const hooks = yield* Hook.Service
      assert.deepEqual((yield* hooks.stop(input)).executions, [])
      assert.deepEqual(transportModules(), [])
      assert.notEqual(process.env.STODEX_HOOK_TRANSPORT_LOADED, "1")

      const callback = yield* hooks.register({
        hooks: [{ type: "callback", callback: () => ({ systemMessage: "Callback hook ran" }) }],
      })
      const ordinary = yield* hooks.stop(input)
      assert.equal(ordinary.executions[0]?.systemMessage, "Callback hook ran")
      assert.deepEqual(transportModules(), [])
      assert.notEqual(process.env.STODEX_HOOK_TRANSPORT_LOADED, "1")
      yield* hooks.unregister(callback)

      const http = yield* hooks.register({
        hooks: [new ConfigHook.Http({ type: "http", url: `${server.url}hook` })],
      })
      assert.deepEqual(transportModules(), [])
      assert.notEqual(process.env.STODEX_HOOK_TRANSPORT_LOADED, "1")
      process.env.STODEX_HOOK_TRANSPORT_STAGE = "execute"
      const posted = yield* hooks.stop(input)
      assert.equal(posted.executions[0]?.systemMessage, "HTTP hook loaded on demand", JSON.stringify(posted))
      assert.equal(requests.length, 1)
      assert.equal(requests[0]?.path, "/hook")
      assert.equal((requests[0]?.body as { hook_event_name: string }).hook_event_name, "Stop")
      if (process.env.STODEX_HOOK_COMPILED_FIXTURE !== "1") {
        assert(transportModules().some((file) => /[\\/]axios[\\/]/.test(file)))
        assert(transportModules().some((file) => /[\\/]form-data[\\/]/.test(file)))
      }
      if (process.env.STODEX_HOOK_COMPILED_FIXTURE === "1") assert.equal(process.env.STODEX_HOOK_TRANSPORT_LOADED, "1")
      yield* hooks.unregister(http)

      yield* hooks.register({
        hooks: [new ConfigHook.Http({ type: "http", url: `${server.url}pending` })],
      })
      const cancelled = yield* hooks.stop({ ...input, signal: controller.signal })
      assert.equal(requests[1]?.path, "/pending")
      assert.equal(cancelled.executions[0]?.outcome, "cancelled")
      console.log("HOOK_LAZY_BOUNDARY_OK")
    }).pipe(
      Effect.provide(
        LayerNode.compile(Hook.node, [
          [Location.node, Location.boundNode({ directory: AbsolutePath.make(process.cwd()) })],
        ]),
      ),
      Effect.scoped,
    ),
  )
} finally {
  await server.stop(true)
}
