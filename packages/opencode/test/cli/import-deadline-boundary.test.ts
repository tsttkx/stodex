import { expect } from "bun:test"
import { Effect } from "effect"
import { cliIt } from "../lib/cli-process"
import { pollWithTimeout } from "../lib/effect"

for (const stall of ["headers", "body"] as const) {
  cliIt.live(
    `share import bounds the entire request including stalled ${stall}`,
    ({ opencode }) =>
      Effect.gen(function* () {
        const observed = { requested: false, aborted: false }
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              port: 0,
              hostname: "127.0.0.1",
              idleTimeout: 0,
              fetch: (request) => {
                observed.requested = true
                request.signal.addEventListener(
                  "abort",
                  () => {
                    observed.aborted = true
                  },
                  { once: true },
                )
                if (stall === "headers") return new Promise<Response>(() => {})
                return new Response(
                  new ReadableStream({
                    start(controller) {
                      controller.enqueue(new TextEncoder().encode("["))
                    },
                  }),
                  { headers: { "content-type": "application/json" } },
                )
              },
            }),
          ),
          (server) =>
            Effect.promise(async () => {
              await server.stop(true)
            }),
        )
        const result = yield* opencode.spawn(["import", `${server.url.origin}/share/stalled`], { timeoutMs: 45_000 })
        expect(observed.requested).toBe(true)
        expect(result.exitCode).toBe(1)
        expect(result.stderr).toContain("Timed out fetching share data")
        yield* pollWithTimeout(
          Effect.sync(() => (observed.aborted ? true : undefined)),
          "import left the HTTP request open",
        )
        expect(result.stdout).not.toContain("Imported session:")
      }),
    60_000,
  )
}
