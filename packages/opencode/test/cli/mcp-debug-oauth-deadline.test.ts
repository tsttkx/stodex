import { expect } from "bun:test"
import { Effect, Fiber } from "effect"
import path from "node:path"
import { cliIt } from "../lib/cli-process"

for (const phase of ["headers", "body"] as const) {
  cliIt.live(
    `MCP debug bounds OAuth discovery ${phase}`,
    ({ home, opencode }) =>
      Effect.gen(function* () {
        const observed = Promise.withResolvers<void>()
        const release = Promise.withResolvers<Response>()
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              port: 0,
              hostname: "127.0.0.1",
              fetch(request) {
                if (new URL(request.url).pathname === "/mcp")
                  return new Response("unauthorized", {
                    status: 401,
                    headers: { "www-authenticate": `Bearer resource_metadata="${new URL("/metadata", request.url)}"` },
                  })
                observed.resolve()
                if (phase === "headers") return release.promise
                return new Response(
                  new ReadableStream({
                    start(controller) {
                      controller.enqueue(new TextEncoder().encode('{"resource":'))
                    },
                  }),
                  { headers: { "content-type": "application/json" } },
                )
              },
            }),
          ),
          (server) =>
            Effect.promise(async () => {
              release.resolve(new Response("released"))
              await server.stop(true)
            }),
        )
        yield* Effect.promise(() =>
          Bun.write(
            path.join(home, ".config/stodex/stodex.json"),
            JSON.stringify({
              mcp: { fixture: { type: "remote", url: new URL("/mcp", server.url).href, enabled: false } },
            }),
          ),
        )
        const running = yield* opencode
          .spawn(["mcp", "debug", "fixture"], { timeoutMs: 60_000, env: { MCP_TIMEOUT: "500" } })
          .pipe(Effect.forkScoped)
        yield* Effect.promise(() => observed.promise).pipe(Effect.timeout("30 seconds"))
        const result = yield* Fiber.join(running).pipe(Effect.timeout("3 seconds"))
        opencode.expectExit(result, 0)
        expect(result.stdout).toContain("Debug complete")
      }),
    90_000,
  )
}
