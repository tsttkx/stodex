import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { and, eq } from "drizzle-orm"
import { Clock, Deferred, Effect, Layer, Stream } from "effect"
import { TestClock } from "effect/testing"
import { LLMClient, LLMEvent, LLMResponse, Model, type LLMRequest } from "@opencode-ai/llm"
import { route } from "@opencode-ai/llm/protocols/openai-chat"
import { AgentV2 } from "../src/agent"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNodePlatform } from "../src/effect/app-node-platform"
import { LayerNode } from "../src/effect/layer-node"
import { Global } from "../src/global"
import { EventV2 } from "../src/event"
import { Location } from "../src/location"
import { LocationServiceMap } from "../src/location-service-map"
import { QuestionV2 } from "../src/question"
import { AbsolutePath } from "../src/schema"
import { SessionV2 } from "../src/session"
import { CrossSession } from "../src/session/cross-session"
import { CrossSessionPolicy } from "../src/session/cross-session-policy"
import { SessionExecution } from "../src/session/execution"
import { SessionExecutionLocal } from "../src/session/execution/local"
import { SessionInput } from "../src/session/input"
import { SessionMessage } from "../src/session/message"
import { Prompt } from "../src/session/prompt"
import { SessionProjector } from "../src/session/projector"
import { SessionRunnerModel } from "../src/session/runner/model"
import { SessionInputTable } from "../src/session/sql"
import { SessionStore } from "../src/session/store"
import { Snapshot } from "../src/snapshot"
import { SystemContextBuiltIns } from "../src/system-context/builtins"
import { ToolRegistry } from "../src/tool/registry"
import { tmpdir } from "./fixture/tmpdir"

const final = (id: string): LLMEvent[] => [
  LLMEvent.stepStart({ index: 0 }),
  LLMEvent.textStart({ id }),
  LLMEvent.textDelta({ id, text: "FINISHED" }),
  LLMEvent.textEnd({ id }),
  LLMEvent.stepFinish({ index: 0, reason: "stop" }),
  LLMEvent.finish({ reason: "stop" }),
]
const call = (name: string, input: unknown, id = "cross-send"): LLMEvent[] => [
  LLMEvent.stepStart({ index: 0 }),
  LLMEvent.toolCall({ id, name, input }),
  LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
  LLMEvent.finish({ reason: "tool-calls" }),
]

test.each(["empty", "ordinary-pending"])("opening a %s inbox does not initialize Location services", async (scenario) => {
  await using directory = await tmpdir()
  await Effect.gen(function* () {
    const sessions = yield* SessionV2.Service
    const peers = yield* CrossSession.Service
    const database = yield* Database.Service
    const session = yield* sessions.create({ location: { directory: AbsolutePath.make(directory.path) } })
    const pending = scenario === "ordinary-pending"
      ? yield* sessions.prompt({ sessionID: session.id, prompt: Prompt.make({ text: "Only explicit resume may run this" }), resume: false })
      : undefined
    yield* sessions.openRuntime(session.id)
    yield* peers.reconcile(session.id)
    expect((yield* sessions.get(session.id)).metadata?.interactive).toBe(true)
    expect((yield* peers.list(session.id)).current.sessionID).toBe(session.id)
    if (pending) {
      const admitted = yield* SessionInput.find(database.db, pending.id)
      expect(admitted?.id).toBe(pending.id)
      expect(admitted?.promotedSeq).toBeUndefined()
      expect(yield* sessions.context(session.id)).toHaveLength(0)
    }
  }).pipe(
    Effect.provide(AppNodeBuilder.build(LayerNode.group([SessionV2.node, CrossSession.node, Database.node]), [
      [Database.node, Database.layerFromPath(path.join(directory.path, "sessions.sqlite"))],
      [Global.node, Global.layerWith({ data: directory.path, state: directory.path, config: path.join(directory.path, "config") })],
      [SessionExecution.node, SessionExecution.noopLayer],
      [LocationServiceMap.node, Layer.effect(LocationServiceMap.Service, LocationServiceMap.make(() =>
        Layer.unwrap(Effect.die("An inbox without held cross-session messages must not initialize Location services")),
      ))],
    ])),
    Effect.scoped,
    Effect.runPromise,
  )
})

test("inbound controls keep trusted precedence, project restrictions, and invalid-value holds", () => {
  expect(
    CrossSessionPolicy.resolve([
      { scope: "user", inbound: "accept" },
      { scope: "project", inbound: "hold" },
    ]).inbound,
  ).toBe("hold")
  expect(
    CrossSessionPolicy.resolve([
      { scope: "managed", inbound: "hold" },
      { scope: "flag", inbound: "accept" },
    ]).inbound,
  ).toBe("hold")
  expect(
    CrossSessionPolicy.resolve([
      { scope: "managed", inbound: "accept" },
      { scope: "project", inbound: "refuse" },
    ]).inbound,
  ).toBe("refuse")
  expect(CrossSessionPolicy.resolve([{ scope: "project", inbound: "accept" }]).inbound).toBeUndefined()
  expect(
    CrossSessionPolicy.resolve([
      { scope: "managed", inbound: "accept" },
      { scope: "user", inbound: "typo" },
    ]).inbound,
  ).toBe("hold")
  expect(
    CrossSessionPolicy.resolve([
      { scope: "managed", inbound: 1 },
      { scope: "user", inbound: "accept" },
    ]).inbound,
  ).toBe("refuse")
  expect(
    CrossSessionPolicy.resolve([
      { scope: "user", inbound: "refuse" },
      { scope: "project", inbound: "typo" },
    ]).inbound,
  ).toBe("refuse")
  expect(CrossSessionPolicy.resolve([{ scope: "project", expiry: "never" }]).expiry).toBe(300_000)
  expect(CrossSessionPolicy.resolve([{ scope: "user", expiry: "never" }]).expiry).toBeNull()
})

test.each([
  "accept",
  "bypass-both",
  "hold-approve",
  "hold-deny",
  "hold-config",
  "hold-refuse",
  "hold-notice-retry",
  "hold-expire",
  "hold-background",
  "hold-cap",
  "queue-cap",
  "explicit-refuse",
  "outbound-deny",
  "list-deny",
  "running",
  "plain",
  "retry",
  "close",
  "discovery",
  "duplicate",
  "rate-loop",
  "new-user-turn",
] as const)(
  "independent sessions use real runner delivery: %s",
  async (scenario) => {
    const requests: LLMRequest[] = []
    const targetGate = Deferred.makeUnsafe<void>()
    const targetStarted = Deferred.makeUnsafe<void>()
    const address = { value: "" }
    const sourceAddress = { value: "" }
    const failedWakes = { count: 0 }
    const attachment = { attached: false, background: scenario === "hold-background" }
    const message = scenario === "plain" ? "/compact @secret.txt\nPEER_PAYLOAD" : "PEER_PAYLOAD"
    await Effect.gen(function* () {
      const temp = yield* Effect.acquireRelease(Effect.promise(tmpdir), (temp) =>
        Effect.promise(() => temp[Symbol.asyncDispose]()),
      )
      const directoryA = AbsolutePath.make(path.join(temp.path, "a"))
      const directoryB = AbsolutePath.make(path.join(temp.path, "b"))
      const configDirectory = path.join(temp.path, "config")
      yield* Effect.promise(async () => {
        await mkdir(directoryA)
        await mkdir(directoryB)
        await mkdir(configDirectory)
        await Bun.write(
          path.join(configDirectory, "stodex.json"),
          JSON.stringify({
            autoMemoryEnabled: false,
            autoDreamEnabled: false,
            agents: { build: { permissions: [{ action: "*", resource: "*", effect: "allow" }] } },
          }),
        )
        await Bun.write(path.join(directoryB, "secret.txt"), "SECRET_FILE_CONTENT")
        if (scenario === "hold-config" || scenario === "hold-refuse" || scenario === "hold-cap")
          await Bun.write(path.join(directoryB, "stodex.json"), JSON.stringify({ crossSessionInbound: "hold" }))
        if (scenario === "explicit-refuse")
          await Bun.write(path.join(directoryB, "stodex.json"), JSON.stringify({ crossSessionInbound: "refuse" }))
      })
      const model = Model.make({ id: "cross-test", provider: "controlled", route })
      const clock = yield* TestClock.make()
      const layer = AppNodeBuilder.build(
        LayerNode.group([
          Database.node,
          EventV2.node,
          SessionProjector.node,
          SessionStore.node,
          SessionV2.node,
          SessionExecutionLocal.node,
          LocationServiceMap.node,
          CrossSession.node,
        ]),
        [
          [Global.node, Global.layerWith({ config: configDirectory, data: path.join(temp.path, "data") })],
          [
            LayerNodePlatform.llmClient,
            Layer.succeed(
              LLMClient.Service,
              LLMClient.Service.of({
                prepare: () => Effect.die("Controlled provider"),
                generate: () => Effect.succeed(LLMResponse.fromEvents(final("title"))!),
                stream: (request) =>
                  Stream.unwrap(
                    Effect.gen(function* () {
                      requests.push(request)
                      const source = JSON.stringify(request.messages).includes("SOURCE_ONLY_CONTEXT")
                      if (source) {
                        const turn = requests.filter((item) =>
                          JSON.stringify(item.messages).includes("SOURCE_ONLY_CONTEXT"),
                        ).length
                        if (turn === 1 && (scenario === "duplicate" || scenario === "rate-loop"))
                          return Stream.fromIterable([
                            LLMEvent.stepStart({ index: 0 }),
                            ...Array.from({ length: scenario === "rate-loop" ? 51 : 2 }, (_, index) =>
                              LLMEvent.toolCall({
                                id: index === 0 ? "cross-send" : `cross-send-${index}`,
                                name: "SendMessage",
                                input: {
                                  to: address.value,
                                  message: scenario === "rate-loop" ? `PEER_PAYLOAD ${index}` : message,
                                },
                              }),
                            ),
                            LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
                            LLMEvent.finish({ reason: "tool-calls" }),
                          ])
                        if (turn === 3 && (scenario === "new-user-turn" || scenario === "rate-loop"))
                          return Stream.fromIterable(
                            call(
                              "SendMessage",
                              { to: address.value, message: scenario === "rate-loop" ? "SOURCE_REACTION" : message },
                              "source-reaction",
                            ),
                          )
                        return Stream.fromIterable(
                          turn === 1
                            ? call(
                                scenario === "list-deny" || scenario === "discovery" ? "ListAgents" : "SendMessage",
                                scenario === "list-deny" || scenario === "discovery"
                                  ? {}
                                  : { to: address.value, message },
                              )
                            : final(`source-${turn}`),
                        )
                      }
                      if (scenario === "running" && !JSON.stringify(request.messages).includes("PEER_PAYLOAD")) {
                        yield* Deferred.succeed(targetStarted, undefined)
                        yield* Deferred.await(targetGate)
                      }
                      if (
                        scenario === "rate-loop" &&
                        requests.filter((item) => !JSON.stringify(item.messages).includes("SOURCE_ONLY_CONTEXT"))
                          .length === 1
                      ) {
                        yield* Deferred.await(targetGate)
                        return Stream.fromIterable(
                          call("SendMessage", { to: sourceAddress.value, message: "PEER_REPLY" }, "peer-reply"),
                        )
                      }
                      return Stream.fromIterable(final(`target-${requests.length}`))
                    }),
                  ),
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
          [Snapshot.node, Snapshot.noopLayer],
          [SystemContextBuiltIns.node, Layer.empty],
          [SessionExecution.node, SessionExecutionLocal.node],
          [
            CrossSession.node,
            {
              ...CrossSession.node,
              implementation:
                scenario === "hold-expire" || scenario === "hold-background" || scenario === "rate-loop"
                  ? CrossSession.layer.pipe(Layer.provide(Layer.succeed(Clock.Clock, clock)))
                  : CrossSession.layer,
            },
          ],
          [
            CrossSession.transportNode,
            Layer.succeed(CrossSession.Transport, {
              list: () => Effect.succeed([]),
              send: () => Effect.fail(new CrossSession.Error({ message: "No remote host" })),
              wake: () =>
                Effect.sync(() => {
                  failedWakes.count++
                }).pipe(
                  Effect.andThen(Effect.fail(new CrossSession.Error({ message: "Injected sender host unavailable" }))),
                ),
              attachment: () => Effect.succeed(attachment),
            }),
          ],
        ],
      )
      yield* Effect.gen(function* () {
        const sessions = yield* SessionV2.Service
        const peers = yield* CrossSession.Service
        const execution = yield* SessionExecution.Service
        const locations = yield* LocationServiceMap.Service
        const database = yield* Database.Service
        const events = yield* EventV2.Service
        const source = yield* sessions.create({
          location: Location.Ref.make({ directory: directoryA }),
          agent: AgentV2.ID.make("build"),
          title: "source-a",
          metadata: {
            permissionMode:
              (scenario.startsWith("hold-") && scenario !== "hold-config" && scenario !== "hold-refuse") ||
              scenario === "bypass-both" ||
              scenario === "close"
                ? "bypassPermissions"
                : "default",
          },
          permissions: [
            { action: "*", resource: "*", effect: "allow" },
            ...(scenario === "outbound-deny" || scenario === "list-deny"
              ? [
                  {
                    action: scenario === "list-deny" ? "ListAgents" : "SendMessage",
                    resource: "*",
                    effect: "deny" as const,
                  },
                ]
              : []),
          ],
        })
        const target = yield* sessions.create({
          location: Location.Ref.make({ directory: directoryB }),
          agent: AgentV2.ID.make("build"),
          title: "target-b",
          metadata: { permissionMode: scenario === "bypass-both" ? "bypassPermissions" : "default" },
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        })
        address.value = `local:${target.id}`
        sourceAddress.value = `local:${source.id}`
        if (scenario === "hold-cap" || scenario === "queue-cap") {
          const historical = yield* sessions.create({ location: target.location, title: "Previous sender" })
          for (const index of Array.from({ length: scenario === "hold-cap" ? 100 : 50 }, (_, index) => index))
            yield* SessionInput.admit(database.db, events, {
              id: SessionMessage.ID.make(`msg_cross_historical_${index}`),
              sessionID: target.id,
              delivery: "steer",
              prompt: Prompt.make({ text: `PREVIOUS_MESSAGE_${index}` }),
              ...(scenario === "hold-cap" ? { held: true } : {}),
              provenance: {
                origin: {
                  kind: "cross-session-message",
                  sessionID: historical.id,
                  rootSessionID: historical.id,
                  assistantMessageID: SessionMessage.ID.make(`msg_previous_${index}`),
                  toolCallID: `old-send-${index}`,
                },
                crossSession: {
                  senderName: historical.title,
                  senderClass: "prompting",
                  request: { to: address.value, message: `PREVIOUS_MESSAGE_${index}` },
                  ...(scenario === "hold-cap" ? { heldBy: "setting" } : {}),
                },
              },
            })
        }
        yield* peers.open(source.id)
        yield* peers.open(target.id)
        if (scenario === "running") {
          yield* sessions.prompt({ sessionID: target.id, prompt: Prompt.make({ text: "TARGET_RUNNING" }) })
          yield* Deferred.await(targetStarted).pipe(Effect.timeout("10 seconds"))
        }
        yield* sessions.prompt({
          sessionID: source.id,
          prompt: Prompt.make({ text: "SOURCE_ONLY_CONTEXT" }),
          resume: false,
        })
        yield* sessions.resume(source.id)
        const context = yield* sessions.context(source.id)
        const part = context
          .flatMap((item) => (item.type === "assistant" ? item.content : []))
          .find((item) => item.type === "tool" && item.id === "cross-send")
        expect(part?.type).toBe("tool")
        const receiverRequests = () =>
          requests.filter((item) => !JSON.stringify(item.messages).includes("SOURCE_ONLY_CONTEXT"))
        if (scenario === "queue-cap") {
          expect(part?.type === "tool" && part.state.status).toBe("error")
          expect(JSON.stringify(part)).toContain("inbox is full")
          expect(receiverRequests()).toHaveLength(0)
          expect(
            yield* database.db
              .select()
              .from(SessionInputTable)
              .where(eq(SessionInputTable.session_id, target.id))
              .all(),
          ).toHaveLength(50)
          return
        }
        if (scenario === "outbound-deny" || scenario === "list-deny") {
          expect(part?.type === "tool" && part.state.status).toBe("error")
          expect(receiverRequests()).toHaveLength(0)
          const registry = yield* ToolRegistry.Service.pipe(Effect.provide(locations.get(source.location)))
          const unfiltered = yield* registry.materialize()
          const assistant = context.find((item) => item.type === "assistant" && item.content.includes(part!))!
          const invoked = yield* unfiltered.settle({
            sessionID: source.id,
            assistantMessageID: assistant.id,
            agent: source.agent!,
            call: LLMEvent.toolCall({
              id: "cross-send",
              name: scenario === "list-deny" ? "ListAgents" : "SendMessage",
              input: scenario === "list-deny" ? {} : { to: address.value, message },
            }),
          })
          expect(invoked.result.type).toBe("error")
          expect(receiverRequests()).toHaveLength(0)
          return
        }
        expect(part?.type === "tool" && part.state.status).toBe("completed")
        if (scenario === "hold-cap") {
          const rows = yield* database.db
            .select()
            .from(SessionInputTable)
            .where(eq(SessionInputTable.session_id, target.id))
            .all()
          expect(rows.filter((item) => item.held && item.cancelled_seq === null)).toHaveLength(100)
          expect(rows.find((item) => item.id === "msg_cross_historical_0")?.cancelled_seq).not.toBeNull()
          expect(rows.find((item) => item.id === "msg_cross_historical_1")?.held).toBe(true)
          expect(receiverRequests()).toHaveLength(0)
          return
        }
        if (scenario === "duplicate") {
          const duplicate = context
            .flatMap((item) => (item.type === "assistant" ? item.content : []))
            .find((item) => item.type === "tool" && item.id === "cross-send-1")
          expect(duplicate?.type === "tool" && duplicate.state.status).toBe("error")
          expect(JSON.stringify(duplicate)).toContain("identical text")
          yield* execution.wait(target.id)
          expect(receiverRequests()).toHaveLength(1)
          return
        }
        if (scenario === "rate-loop") {
          const limited = context
            .flatMap((item) => (item.type === "assistant" ? item.content : []))
            .find((item) => item.type === "tool" && item.id === "cross-send-50")
          expect(limited?.type === "tool" && limited.state.status).toBe("error")
          expect(JSON.stringify(limited)).toContain("rate limit")
          yield* Deferred.succeed(targetGate, undefined)
          const after = yield* sessions
            .context(source.id)
            .pipe(
              Effect.repeat({
                until: (items) =>
                  items.some(
                    (item) =>
                      item.type === "assistant" &&
                      item.content.some(
                        (part) =>
                          part.type === "tool" && part.id === "source-reaction" && part.state.status === "error",
                      ),
                  ),
              }),
              Effect.timeout("15 seconds"),
            )
          expect(JSON.stringify(after)).toContain("rate limit")
          yield* execution.wait(source.id)
          yield* execution.wait(target.id)
          expect(requests).toHaveLength(6)
          expect((yield* execution.active).has(source.id)).toBe(false)
          expect((yield* execution.active).has(target.id)).toBe(false)
          expect(yield* SessionInput.hasPending(database.db, source.id, "steer")).toBe(false)
          expect(yield* SessionInput.hasPending(database.db, target.id, "steer")).toBe(false)
          return
        }
        if (scenario === "discovery") {
          const listing = yield* peers.list(source.id)
          expect(listing.agents).toMatchObject([
            { address: address.value, name: "target-b", directory: directoryB, kind: "session" },
          ])
          const unopened = yield* sessions.create({ location: target.location, title: "historical" })
          expect((yield* peers.list(source.id)).agents.some((peer) => peer.sessionID === unopened.id)).toBe(false)
          yield* peers.close(target.id)
          expect((yield* peers.list(source.id)).agents).toEqual([])
          expect(receiverRequests()).toHaveLength(0)
          return
        }
        if (scenario === "explicit-refuse") {
          expect(JSON.stringify(part)).toContain("refused")
          expect(receiverRequests()).toHaveLength(0)
          expect(yield* SessionInput.hasPending(database.db, target.id, "steer")).toBe(false)
          const assistant = context.find((item) => item.type === "assistant" && item.content.includes(part!))!
          yield* Effect.promise(() => Bun.write(path.join(directoryB, "stodex.json"), "{}"))
          expect(
            (yield* peers.send({
              sender: {
                sessionID: source.id,
                assistantMessageID: assistant.id,
                toolCallID: "cross-send",
                agent: source.agent!,
              },
              to: address.value,
              message,
            })).status,
          ).toBe("refused")
          expect(receiverRequests()).toHaveLength(0)
          return
        }
        const held = scenario.startsWith("hold-") || scenario === "close"
        if (held) {
          expect(receiverRequests()).toHaveLength(0)
          expect(JSON.stringify(part)).toContain("held")
          const pending = yield* database.db
            .select()
            .from(SessionInputTable)
            .where(and(eq(SessionInputTable.session_id, target.id), eq(SessionInputTable.held, true)))
            .all()
          expect(pending).toHaveLength(1)
          yield* sessions.prompt({
            sessionID: target.id,
            prompt: Prompt.make({ text: "UNRELATED_USER_PROMPT" }),
            resume: false,
          })
          yield* sessions.resume(target.id)
          expect(JSON.stringify(receiverRequests())).not.toContain("PEER_PAYLOAD")
          if (scenario === "hold-config" || scenario === "hold-refuse") {
            yield* Effect.promise(() =>
              Bun.write(
                path.join(directoryB, "stodex.json"),
                JSON.stringify({ crossSessionInbound: scenario === "hold-refuse" ? "refuse" : undefined }),
              ),
            )
            yield* peers.reconcile(target.id)
          } else if (scenario === "close") yield* peers.close(target.id)
          else {
            if (scenario === "hold-notice-retry") yield* peers.close(source.id)
            const questions = yield* QuestionV2.Service.pipe(Effect.provide(locations.get(target.location)))
            const question = yield* questions.list().pipe(
              Effect.repeat({ until: (items) => items.length > 0 }),
              Effect.map((items) => items[0]!),
              Effect.timeout("5 seconds"),
            )
            if (scenario === "hold-expire" || scenario === "hold-background") {
              yield* clock.adjust("6 minutes")
              if (scenario === "hold-background") {
                expect((yield* SessionInput.find(database.db, pending[0]!.id))?.held).toBe(true)
                expect((yield* questions.list()).map((item) => item.id)).toContain(question.id)
                expect(JSON.stringify(receiverRequests())).not.toContain("PEER_PAYLOAD")
                attachment.attached = true
                yield* clock.adjust("5 minutes")
              }
            } else if (scenario === "hold-deny") yield* questions.reject(question.id)
            else yield* questions.reply({ requestID: question.id, answers: [["Approve"]] })
          }
          const input = yield* SessionInput.find(database.db, pending[0]!.id).pipe(
            Effect.repeat({ until: (row) => row?.held !== true }),
            Effect.timeout("10 seconds"),
          )
          if (
            scenario === "hold-deny" ||
            scenario === "hold-refuse" ||
            scenario === "close" ||
            scenario === "hold-expire" ||
            scenario === "hold-background"
          ) {
            expect(input?.cancelledSeq).toBeDefined()
            expect(JSON.stringify(receiverRequests())).not.toContain("PEER_PAYLOAD")
            return
          }
        }
        if (scenario === "running") {
          expect(receiverRequests()).toHaveLength(1)
          expect((yield* execution.active).has(target.id)).toBe(true)
          yield* Deferred.succeed(targetGate, undefined)
        }
        yield* execution.wait(target.id)
        yield* Effect.sync(receiverRequests).pipe(
          Effect.repeat({
            until: (items) => items.some((item) => JSON.stringify(item.messages).includes("PEER_PAYLOAD")),
          }),
          Effect.timeout("10 seconds"),
        )
        const received = receiverRequests().filter((item) => JSON.stringify(item.messages).includes("PEER_PAYLOAD"))
        expect(received).toHaveLength(1)
        expect(JSON.stringify(received)).not.toContain("SOURCE_ONLY_CONTEXT")
        expect(JSON.stringify(received)).not.toContain("SECRET_FILE_CONTENT")
        const input = (yield* database.db
          .select()
          .from(SessionInputTable)
          .where(eq(SessionInputTable.session_id, target.id))
          .all()).find((item) => item.id.startsWith("msg_cross_"))!
        expect(input.promoted_seq).not.toBeNull()
        const targetContext = yield* sessions.context(target.id)
        expect(targetContext.find((item) => item.id === input.id)?.metadata?.origin).toMatchObject({
          kind: "cross-session-message",
          rootSessionID: source.id,
        })
        if (scenario === "retry") {
          const assistant = context.find((item) => item.type === "assistant" && item.content.includes(part!))!
          const sender = {
            sessionID: source.id,
            assistantMessageID: assistant.id,
            toolCallID: "cross-send",
            agent: source.agent!,
          }
          expect((yield* peers.send({ sender, to: address.value, message })).inputID).toBe(input.id)
          yield* execution.wait(target.id)
          expect(receiverRequests()).toHaveLength(1)
          expect(
            (yield* peers.send({ sender, to: address.value, message: "CHANGED" }).pipe(Effect.flip)).message,
          ).toContain("already")
          expect((yield* peers.wake({ sessionID: target.id, inputID: input.id }).pipe(Effect.flip)).message).toContain(
            "status",
          )
          expect(
            (yield* peers
              .send({
                sender: { ...sender, assistantMessageID: SessionMessage.ID.create() },
                to: address.value,
                message,
              })
              .pipe(Effect.flip)).message,
          ).toContain("source")
          expect(
            (yield* peers.send({ sender, to: address.value, message: "x".repeat(1_000_001) }).pipe(Effect.flip))
              .message,
          ).toContain("limit")
          expect(receiverRequests()).toHaveLength(1)
        }
        if (scenario === "hold-notice-retry") {
          yield* Effect.sync(() => failedWakes.count).pipe(
            Effect.repeat({ until: (count) => count > 0 }),
            Effect.timeout("5 seconds"),
          )
          yield* peers.open(source.id)
          yield* execution.wait(source.id)
          const notices = (yield* sessions.context(source.id)).filter(
            (item) =>
              item.metadata?.origin &&
              typeof item.metadata.origin === "object" &&
              Reflect.get(item.metadata.origin, "kind") === "cross-session-status",
          )
          expect(notices).toHaveLength(1)
          yield* peers.reconcile(target.id)
          yield* execution.wait(target.id)
          expect(
            receiverRequests().filter((item) => JSON.stringify(item.messages).includes("PEER_PAYLOAD")),
          ).toHaveLength(1)
          expect((yield* sessions.context(source.id)).filter((item) => item.id === notices[0]!.id)).toHaveLength(1)
        }
        if (scenario === "new-user-turn") {
          yield* sessions.prompt({
            sessionID: source.id,
            prompt: Prompt.make({ text: "EXPLICIT_USER_REPEAT" }),
            resume: false,
          })
          yield* sessions.resume(source.id)
          yield* execution.wait(target.id)
          expect(
            receiverRequests().filter((item) => JSON.stringify(item.messages).includes("PEER_PAYLOAD")),
          ).toHaveLength(2)
        }
      }).pipe(Effect.ensuring(Deferred.succeed(targetGate, undefined)), Effect.provide(layer))
    }).pipe(Effect.scoped, Effect.runPromise)
  },
  60000,
)
