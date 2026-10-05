import { expect, test } from "bun:test"
import path from "node:path"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { AgentHost } from "../src/session/agent-host"
import { AgentView } from "../src/session/agent-view"
import { Global } from "../src/global"
import { SessionExecution } from "../src/session/execution"
import { SessionSchema } from "../src/session/schema"
import { SessionMessage } from "../src/session/message"
import { Snapshot } from "../src/snapshot"
import { SystemContextBuiltIns } from "../src/system-context/builtins"
import { tmpdir } from "./fixture/tmpdir"

test("Agent View preserves reserved characters in Session IDs through host HTTP operations", async () => {
  await using tmp = await tmpdir()
  const sessionID = SessionSchema.ID.make("ses_path/with?query#中文%25")
  const requests: string[] = []
  const connections: AgentHost.Connection[] = []
  const info: AgentView.Info = {
    sessionID,
    title: "Path boundary",
    directory: tmp.path,
    sourceDirectory: tmp.path,
    pinned: false,
    createdAt: 1,
    updatedAt: 1,
    status: "idle",
    connected: true,
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      requests.push(url.pathname + url.search)
      if (decodeURIComponent(url.pathname.split("/")[3] ?? "") !== sessionID)
        return new Response("Wrong Session ID", { status: 404 })
      if (url.pathname.endsWith("/status")) return Response.json({ data: info })
      if (url.pathname.endsWith("/requests")) return Response.json({ data: { questions: [], permissions: [] } })
      return new Response(null, { status: 204 })
    },
  })
  try {
    await Effect.gen(function* () {
      const view = yield* AgentView.Service
      expect((yield* view.dispatch({ sessionID, directory: tmp.path, prompt: "Start" })).sessionID).toBe(sessionID)
      yield* view.reply({ sessionID, messageID: SessionMessage.ID.create(), text: "Continue" })
      expect((yield* view.peek(sessionID)).requests).toEqual({ questions: [], permissions: [] })
      expect((yield* view.list())[0]?.connected).toBe(true)
      yield* view.stop(sessionID)
      const target = encodeURIComponent(sessionID)
      expect(requests).toEqual([
        `/api/session/${target}/runtime/open`,
        `/api/session/${target}/prompt`,
        `/api/session/${target}/runtime/open`,
        `/api/session/${target}/prompt`,
        `/api/agent-view/${target}/status`,
        `/api/agent-view/${target}/requests`,
        `/api/agent-view/${target}/status`,
        `/api/session/${target}/runtime/close?force=true`,
      ])
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(AgentView.node, [
          [Global.node, Global.layerWith({ config: path.join(tmp.path, "config"), data: path.join(tmp.path, "data") })],
          [
            AgentHost.node,
            Layer.succeed(
              AgentHost.Service,
              AgentHost.Service.of({
                ensure: () =>
                  Effect.sync(() => {
                    const connection: AgentHost.Connection = {
                      sessionID,
                      directory: tmp.path,
                      hostID: "path-test",
                      pid: process.pid + 1,
                      url: server.url.origin,
                      headers: {},
                      version: "test",
                      background: true,
                    }
                    if (!connections.length) connections.push(connection)
                    return connection
                  }),
                list: () => Effect.succeed(connections),
                retain: () => Effect.void,
                stop: () => Effect.die("unused"),
              }),
            ),
          ],
          [SessionExecution.node, SessionExecution.noopLayer],
          [Snapshot.node, Snapshot.noopLayer],
          [SystemContextBuiltIns.node, Layer.empty],
        ]),
      ),
      Effect.scoped,
      Effect.timeout("20 seconds"),
      Effect.runPromise,
    )
  } finally {
    await server.stop(true)
  }
}, 30_000)
