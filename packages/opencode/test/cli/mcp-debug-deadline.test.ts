import { expect } from "bun:test"
import { Effect, Fiber } from "effect"
import path from "node:path"
import { cliIt } from "../lib/cli-process"

for (const phase of [
  "headers",
  "configured headers",
  "SSE body",
  "JSON body",
  "error body",
  "JSON result",
  "error result",
] as const) {
  cliIt.live(
    `MCP debug finishes with ${phase}`,
    ({ home, opencode }) =>
      Effect.gen(function* () {
        const observed = Promise.withResolvers<void>()
        const release = Promise.withResolvers<Response>()
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              port: 0,
              hostname: "127.0.0.1",
              fetch() {
                observed.resolve()
                if (phase === "headers" || phase === "configured headers") return release.promise
                if (phase === "JSON result")
                  return Response.json({ result: { serverInfo: { name: "fixture", version: "1" } } })
                if (phase === "error result") return new Response("diagnostic-error", { status: 500 })
                return new Response(
                  new ReadableStream({
                    start(controller) {
                      controller.enqueue(
                        new TextEncoder().encode(
                          phase === "SSE body"
                            ? 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","capabilities":{},"serverInfo":{"name":"fixture","version":"1"}}}\n\n'
                            : phase === "JSON body"
                              ? '{"result":'
                              : "partial diagnostic error",
                        ),
                      )
                    },
                  }),
                  {
                    status: phase === "error body" ? 500 : 200,
                    headers: {
                      "content-type":
                        phase === "SSE body"
                          ? "text/event-stream; charset=utf-8"
                          : phase === "JSON body"
                            ? "application/json"
                            : "text/plain",
                    },
                  },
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
              mcp: {
                fixture: {
                  type: "remote",
                  url: server.url.href,
                  enabled: false,
                  ...(phase === "configured headers" ? { timeout: 200 } : {}),
                },
              },
            }),
          ),
        )
        const running = yield* opencode
          .spawn(["mcp", "debug", "fixture"], {
            timeoutMs: 60_000,
            env: { MCP_TIMEOUT: phase === "configured headers" || phase === "SSE body" ? "30_000" : "200" },
          })
          .pipe(Effect.forkScoped)
        yield* Effect.promise(() => observed.promise).pipe(Effect.timeout("30 seconds"))
        const result = yield* Fiber.join(running).pipe(Effect.timeout("3 seconds"))
        opencode.expectExit(result, 0)
        expect(result.stdout).toContain("Debug complete")
        if (phase === "JSON result") expect(result.stdout).toContain('Server info: {"name":"fixture","version":"1"}')
        if (phase === "error result") expect(result.stdout).toContain("Response body: diagnostic-error")
        if (phase === "SSE body") expect(result.stdout).not.toContain("Connection failed")
        if (phase === "headers" || phase === "configured headers" || phase === "JSON body")
          expect(result.stdout).toContain("MCP connection timed out")
      }),
    90_000,
  )
}
