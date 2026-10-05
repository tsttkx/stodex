import path from "node:path"
import { expect } from "bun:test"
import { Effect } from "effect"
import { cliIt } from "../lib/cli-process"

for (const scenario of ["missing", "json", "url", "http", "empty", "remote-json"] as const) {
  cliIt.live(
    `import input failures produce a nonzero exit: ${scenario}`,
    ({ home, opencode }) =>
      Effect.gen(function* () {
        const file = path.join(home, "missing.json")
        if (scenario === "json") yield* Effect.promise(() => Bun.write(file, "{bad json"))
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              port: 0,
              hostname: "127.0.0.1",
              fetch: () =>
                scenario === "http"
                  ? new Response("unavailable", { status: 503 })
                  : scenario === "remote-json"
                    ? new Response("{bad json", { headers: { "content-type": "application/json" } })
                    : Response.json([]),
            }),
          ),
          (server) =>
            Effect.promise(async () => {
              await server.stop(true)
            }),
        )
        const target =
          scenario === "url"
            ? `${server.url.origin}/invalid`
            : scenario === "http" || scenario === "empty" || scenario === "remote-json"
              ? `${server.url.origin}/share/fixture`
              : file
        const result = yield* opencode.spawn(["import", target])
        expect(result.exitCode, `stdout=${result.stdout}\nstderr=${result.stderr}`).not.toBe(0)
        expect(result.stdout).not.toContain("Imported session:")
      }),
    60_000,
  )
}

cliIt.live(
  "imports a remote share and preserves its message and part on export",
  ({ home, opencode }) =>
    Effect.gen(function* () {
      const sessionID = "ses_remote_import"
      const messageID = "msg_remote_import"
      const message = {
        id: messageID,
        sessionID,
        role: "user",
        agent: "general",
        model: { providerID: "test", modelID: "test-model" },
        time: { created: 1 },
      }
      const part = { id: "prt_remote_import", messageID, sessionID, type: "text", text: "remote fixture" }
      const requests: string[] = []
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            fetch: (request) => {
              requests.push(new URL(request.url).pathname)
              return Response.json([
                { type: "part", data: part },
                { type: "message", data: message },
                {
                  type: "session",
                  data: {
                    id: sessionID,
                    slug: "remote-import",
                    projectID: "global",
                    directory: home,
                    title: "remote fixture",
                    version: "test",
                    time: { created: 1, updated: 1 },
                  },
                },
                { type: "model", data: {} },
                { type: "session_diff", data: [] },
              ])
            },
          }),
        ),
        (server) =>
          Effect.promise(async () => {
            await server.stop(true)
          }),
      )
      opencode.expectExit(yield* opencode.spawn(["import", `${server.url.origin}/share/fixture`]), 0)
      expect(requests).toEqual(["/api/share/fixture/data"])
      const exported = yield* opencode.spawn(["export", sessionID])
      opencode.expectExit(exported, 0)
      const data = JSON.parse(exported.stdout)
      expect(data.info.id).toBe(sessionID)
      expect(data.messages).toEqual([{ info: message, parts: [part] }])
    }),
  90_000,
)
