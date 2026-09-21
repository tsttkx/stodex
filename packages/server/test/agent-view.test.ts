import { expect, test } from "bun:test"
import path from "node:path"
import { Effect, Layer, Option, Stream } from "effect"
import { HttpRouter, HttpServer } from "effect/unstable/http"
import { HttpApi, HttpApiBuilder } from "effect/unstable/httpapi"
import { LLMClient, LLMEvent, LLMResponse, Model } from "@opencode-ai/llm"
import { route } from "@opencode-ai/llm/protocols/openai-chat"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { LayerNodePlatform } from "@opencode-ai/core/effect/app-node-platform"
import { Database } from "@opencode-ai/core/database/database"
import { Global } from "@opencode-ai/core/global"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { LocationServiceMap } from "@opencode-ai/core/location-service-map"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { SessionExecutionLocal } from "@opencode-ai/core/session/execution/local"
import { SessionRunnerModel } from "@opencode-ai/core/session/runner/model"
import { AgentHost } from "@opencode-ai/core/session/agent-host"
import { AgentView } from "@opencode-ai/core/session/agent-view"
import { Snapshot } from "@opencode-ai/core/snapshot"
import { SystemContextBuiltIns } from "@opencode-ai/core/system-context/builtins"
import { makeSessionGroup } from "@opencode-ai/protocol/groups/session"
import { AgentViewGroup } from "@opencode-ai/protocol/groups/agent-view"
import { SessionHandler } from "../src/handlers/session"
import { AgentViewHandler } from "../src/handlers/agent-view"
import { SessionLocationMiddleware, sessionLocationLayer } from "../src/middleware/session-location"
import { authorizationLayer } from "../src/middleware/authorization"
import { schemaErrorLayer } from "../src/middleware/schema-error"
import { ServerAuth } from "../src/auth"
import { tmpdir } from "../../core/test/fixture/tmpdir"

test("Agent View HTTP admits each dispatch once, answers the real pending question, and keeps copies independent", async () => {
  await using directory = await tmpdir()
  const config = path.join(directory.path, "config")
  await Bun.write(
    path.join(config, "stodex.json"),
    JSON.stringify({ autoMemoryEnabled: false, autoDreamEnabled: false }),
  )
  const connections = new Map<SessionSchema.ID, AgentHost.Connection>()
  const address = { url: "" }
  const calls: string[] = []
  const final = [
    LLMEvent.stepStart({ index: 0 }),
    LLMEvent.textStart({ id: "answer" }),
    LLMEvent.textDelta({ id: "answer", text: "The background review is complete." }),
    LLMEvent.textEnd({ id: "answer" }),
    LLMEvent.stepFinish({ index: 0, reason: "stop" }),
    LLMEvent.finish({ reason: "stop" }),
  ]
  const model = Model.make({ id: "view-http", provider: "controlled", route })
  const services = AppNodeBuilder.build(
    LayerNode.group([AgentView.node, SessionV2.node, Database.node, LocationServiceMap.node, FSUtil.node]),
    [
      [Global.node, Global.layerWith({ data: path.join(directory.path, "data"), state: directory.path, config })],
      [
        AgentHost.node,
        Layer.succeed(
          AgentHost.Service,
          AgentHost.Service.of({
            list: () => Effect.succeed([...connections.values()]),
            ensure: (input) =>
              Effect.sync(() => {
                const existing = connections.get(input.sessionID)
                if (existing) return existing
                const value = {
                  ...input,
                  hostID: input.sessionID,
                  pid: process.pid,
                  url: address.url,
                  headers: {},
                  version: "test",
                  background: false,
                }
                connections.set(input.sessionID, value)
                return value
              }),
            retain: (id, background) =>
              Effect.sync(() => {
                const value = connections.get(id)
                if (value) connections.set(id, { ...value, background })
              }),
            stop: (id) =>
              Effect.sync(() => {
                connections.delete(id)
              }),
          }),
        ),
      ],
      [
        LayerNodePlatform.llmClient,
        Layer.succeed(
          LLMClient.Service,
          LLMClient.Service.of({
            prepare: () => Effect.die("controlled provider"),
            generate: () => Effect.succeed(LLMResponse.fromEvents(final)!),
            stream: (request) => {
              const text = JSON.stringify(request.messages)
              calls.push(text)
              return Stream.fromIterable<LLMEvent>(
                text.includes("Please review the current session") && !text.includes("Approved answer")
                  ? [
                      LLMEvent.stepStart({ index: 0 }),
                      LLMEvent.toolCall({
                        id: "question-call",
                        name: "question",
                        input: {
                          questions: [
                            {
                              header: "Decision",
                              question: "Choose the next step",
                              options: [{ label: "Approved answer", description: "Continue" }],
                            },
                          ],
                        },
                      }),
                      LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
                      LLMEvent.finish({ reason: "tool-calls" }),
                    ]
                  : final,
              )
            },
          }),
        ),
      ],
      [
        SessionRunnerModel.node,
        SessionRunnerModel.layerWith(
          () => Effect.succeed(model),
          undefined,
          () => [],
        ),
      ],
      [SessionExecution.node, SessionExecutionLocal.node],
      [Snapshot.node, Snapshot.noopLayer],
      [SystemContextBuiltIns.node, Layer.empty],
    ],
  )
  const routes = HttpApiBuilder.layer(
    HttpApi.make("server").add(makeSessionGroup(SessionLocationMiddleware)).add(AgentViewGroup),
  ).pipe(
    Layer.provide(Layer.mergeAll(SessionHandler, AgentViewHandler)),
    Layer.provide(sessionLocationLayer),
    Layer.provide(authorizationLayer),
    Layer.provide(schemaErrorLayer),
    Layer.provide(ServerAuth.Config.configLayer({ username: "opencode", password: Option.none() })),
    HttpRouter.provideRequest(Layer.effect(FSUtil.Service, FSUtil.Service)),
    Layer.provide(services),
    Layer.provide(HttpServer.layerServices),
  )
  const handler = HttpRouter.toWebHandler(routes, { disableLogger: true })
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => handler.handler(request) })
  address.url = server.url.origin
  const request = (suffix: string, body?: unknown) =>
    fetch(
      address.url + suffix,
      body === undefined
        ? undefined
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
    )
  const settled = async (id: string, status: string) => {
    for (const _ of Array.from({ length: 200 })) {
      const response = await request(`/api/agent-view/${id}/status`)
      const body = (await response.json()) as { data: { status: string } }
      if (body.data?.status === status) return body.data
      await Bun.sleep(25)
    }
    throw new Error(`Session did not reach ${status}`)
  }
  try {
    const id = SessionSchema.ID.create()
    const input = {
      sessionID: id,
      messageID: SessionMessage.ID.create(),
      directory: directory.path,
      agent: "build",
      prompt: "Please review the current session and report the important findings.",
    }
    expect((await request("/api/agent-view", input)).status).toBe(200)
    await settled(id, "needs_input")
    expect((await request("/api/agent-view", input)).status).toBe(200)
    expect((await request("/api/agent-view", { ...input, prompt: "CONFLICTING_DISPATCH" })).status).toBe(400)
    expect(calls).toHaveLength(1)
    const peek = (await (await request(`/api/agent-view/${id}/peek`)).json()) as {
      data: { requests: { questions: { id: string }[] } }
    }
    const question = peek.data.requests.questions[0]!
    const answer = { answer: { kind: "question", requestID: question.id, answers: [["Approved answer"]] } }
    expect((await request(`/api/agent-view/${id}/answer`, answer)).status).toBe(204)
    await settled(id, "completed")
    const listed = await (await request("/api/agent-view")).json()
    expect(listed.data.find((item: { sessionID: string }) => item.sessionID === id)?.preview).toBe("The background review is complete.")
    expect((await (await request(`/api/agent-view/${id}/peek`)).json()).data.text).toBe("The background review is complete.")
    expect((await request(`/api/agent-view/${id}/answer`, answer)).status).toBe(400)
    expect(calls).toHaveLength(2)
    const forkID = SessionSchema.ID.create()
    expect((await request(`/api/agent-view/${id}/fork`, { id: forkID })).status).toBe(200)
    await settled(forkID, "idle")
    expect(calls).toHaveLength(2)
    const replyID = SessionMessage.ID.create()
    expect(
      (await request(`/api/agent-view/${forkID}/reply`, { messageID: replyID, text: "FORK_ONLY_FOLLOWUP" })).status,
    ).toBe(204)
    await settled(forkID, "completed")
    expect(
      (await request(`/api/agent-view/${forkID}/reply`, { messageID: replyID, text: "FORK_ONLY_FOLLOWUP" })).status,
    ).toBe(204)
    expect(calls).toHaveLength(3)
    expect(JSON.stringify(await (await request(`/api/agent-view/${id}/peek`)).json())).not.toContain(
      "FORK_ONLY_FOLLOWUP",
    )
    expect((await request(`/api/agent-view/${forkID}/stop`, {})).status).toBe(204)
    await settled(forkID, "stopped")
    expect((await request(`/api/agent-view/${id}/status`)).status).toBe(200)
  } finally {
    await server.stop(true)
    await handler.dispose()
  }
}, 45_000)
