import { expect } from "bun:test"
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Effect } from "effect"
import { ACPPermission } from "../../src/acp/permission"
import { ACPSession } from "../../src/acp/session"
import { pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(ACPSession.node))

for (const remember of [false, true]) {
  for (const choice of ["once", "always", "cancelled", "unknown"]) {
    it.live(`permission choices respect remembered grants: ${remember}/${choice}`, () =>
      Effect.gen(function* () {
        const session = yield* ACPSession.Service
        yield* session.create({ id: "ses_options", cwd: "/workspace" })
        const requests: RequestPermissionRequest[] = []
        const replies: { reply?: string }[] = []
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              fetch: async (request) => {
                replies.push(await request.json())
                return Response.json(true)
              },
            }),
          ),
          (server) =>
            Effect.promise(async () => {
              await server.stop(true)
            }),
        )
        const handler = new ACPPermission.Handler({
          sdk: createOpencodeClient({ baseUrl: server.url.origin }),
          session,
          connection: {
            requestPermission: async (request) => {
              requests.push(request)
              return choice === "cancelled"
                ? { outcome: { outcome: "cancelled" } }
                : { outcome: { outcome: "selected", optionId: choice } }
            },
          },
        })
        handler.handle({
          id: "evt_options",
          type: "permission.asked",
          properties: {
            id: "per_options",
            sessionID: "ses_options",
            permission: "read",
            patterns: ["fixture"],
            metadata: {},
            always: remember ? ["fixture"] : [],
          },
        })
        yield* pollWithTimeout(
          Effect.sync(() => (replies.length ? true : undefined)),
          "permission reply never arrived",
        )
        expect(requests).toHaveLength(1)
        expect(requests[0]?.options.map((item) => item.optionId)).toEqual(
          remember ? ["once", "always", "reject"] : ["once", "reject"],
        )
        expect(replies).toEqual([{ reply: choice === "once" || (choice === "always" && remember) ? choice : "reject" }])
      }),
    )
  }
}
