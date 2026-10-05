import path from "node:path"
import { Database } from "bun:sqlite"
import { expect } from "bun:test"
import { Effect } from "effect"
import { cliIt } from "../lib/cli-process"

for (const scenario of ["same-origin", "other-origin", "unavailable"] as const) {
  cliIt.live(
    `share import legacy fallback preserves the authentication boundary: ${scenario}`,
    ({ home, opencode }) =>
      Effect.gen(function* () {
        const id = "ses_import_fallback"
        const requests: { origin: string; path: string; authorization: string | null; org: string | null }[] = []
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              port: 0,
              hostname: "127.0.0.1",
              fetch: (request) => {
                requests.push({
                  origin: new URL(request.url).origin,
                  path: new URL(request.url).pathname,
                  authorization: request.headers.get("authorization"),
                  org: request.headers.get("x-org-id"),
                })
                if (new URL(request.url).pathname === "/api/config") return Response.json({})
                if (new URL(request.url).pathname === "/api/shares/fixture/data")
                  return new Response("not found", { status: 404 })
                if (scenario === "unavailable") return new Response("unavailable", { status: 503 })
                return Response.json([
                  {
                    type: "session",
                    data: {
                      id,
                      slug: "fallback",
                      projectID: "global",
                      directory: "/exported",
                      title: "Fallback",
                      version: "test",
                      time: { created: 1, updated: 1 },
                    },
                  },
                  {
                    type: "message",
                    data: {
                      id: "msg_fallback",
                      sessionID: id,
                      role: "user",
                      agent: "general",
                      model: { providerID: "test", modelID: "test-model" },
                      time: { created: 1 },
                    },
                  },
                  {
                    type: "part",
                    data: {
                      id: "prt_fallback",
                      sessionID: id,
                      messageID: "msg_fallback",
                      type: "text",
                      text: "Fallback text",
                    },
                  },
                ])
              },
            }),
          ),
          (server) =>
            Effect.promise(async () => {
              await server.stop(true)
            }),
        )
        opencode.expectExit(yield* opencode.spawn(["session", "list", "--format", "json"]), 0)
        const accountUrl =
          scenario === "other-origin" ? server.url.origin.replace("127.0.0.1", "localhost") : server.url.origin
        using db = new Database(path.join(home, "stodex-test.db"))
        db.query(
          "INSERT INTO account (id,email,url,access_token,refresh_token,token_expiry,time_created,time_updated) VALUES (?,?,?,?,?,?,?,?)",
        ).run(
          "acc_fixture",
          "fixture@example.test",
          accountUrl,
          "fixture-access-token",
          "fixture-refresh-token",
          Date.now() + 3_600_000,
          Date.now(),
          Date.now(),
        )
        db.query("INSERT INTO account_state (id,active_account_id,active_org_id) VALUES (1,?,?)").run(
          "acc_fixture",
          "org_fixture",
        )
        const result = yield* opencode.spawn(["import", `${server.url.origin}/share/fixture`])
        opencode.expectExit(result, scenario === "unavailable" ? 1 : 0)
        expect(requests).toEqual([
          { origin: accountUrl, path: "/api/config", authorization: "Bearer fixture-access-token", org: "org_fixture" },
          ...["/api/shares/fixture/data", "/api/share/fixture/data"].map((pathname) => ({
            origin: server.url.origin,
            path: pathname,
            authorization: scenario === "other-origin" ? null : "Bearer fixture-access-token",
            org: scenario === "other-origin" ? null : "org_fixture",
          })),
        ])
        expect(db.query("SELECT id FROM session WHERE id=?").all(id)).toHaveLength(scenario === "unavailable" ? 0 : 1)
        expect(db.query("SELECT id FROM part WHERE session_id=?").all(id)).toHaveLength(
          scenario === "unavailable" ? 0 : 1,
        )
        if (scenario === "unavailable") expect(result.stderr).toContain("503")
      }),
    90_000,
  )
}
