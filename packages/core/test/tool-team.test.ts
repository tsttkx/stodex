import { describe, expect, test } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { AgentV2 } from "../src/agent"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { AbsolutePath } from "../src/schema"
import { Global } from "../src/global"
import { Location } from "../src/location"
import { SessionSchema } from "../src/session/schema"
import { SessionExecution } from "../src/session/execution"
import { SessionStore } from "../src/session/store"
import { TeamStore } from "../src/team-store"
import { TaskStore } from "../src/task-store"
import { ToolRegistry } from "../src/tool/registry"
import { Tool } from "../src/tool/tool"
import { TeamCreateTool } from "../src/tool/team"
import { TeamDeleteTool } from "../src/tool/team-delete"
import { SendMessageTool } from "../src/tool/send-message"
import { ToolOutputStore } from "../src/tool-output-store"
import { tmpdir } from "./fixture/tmpdir"
import { location } from "./fixture/location"
import { settleTool, toolIdentity } from "./lib/tool"

const sessionID = SessionSchema.ID.make("ses_team_tools")
const workerSessionID = SessionSchema.ID.make("ses_team_worker")
const messagingAgent = Effect.gen(function* () {
  const agents = yield* AgentV2.Service
  yield* agents.transform(
    Effect.fn(function* (draft) {
      draft.update(AgentV2.ID.make("build"), (agent) => {
        agent.permissions = [{ action: "SendMessage", resource: "*", effect: "allow" }]
      })
    }),
  )
})

const sessionStore = Layer.succeed(
  SessionStore.Service,
  SessionStore.Service.of({
    get: (id) =>
      Effect.succeed(id === sessionID || id === workerSessionID ? ({ id } as SessionSchema.Info) : undefined),
    permissions: () => Effect.succeed([]),
    context: () => Effect.succeed([]),
    runnerContext: () => Effect.succeed([]),
    message: () => Effect.succeed(undefined),
    forkTranscript: () => Effect.succeed(undefined),
  }),
)

describe("Claude Team tools", () => {
  test.each(["research team", "existing"])("returns the persisted lead identity for %s", async (requested) => {
    await using tmp = await tmpdir()
    const ref = Location.Ref.make({ directory: AbsolutePath.make(tmp.path) })
    const layer = AppNodeBuilder.build(
      LayerNode.group([
        AgentV2.node,
        ToolRegistry.node,
        ToolRegistry.toolsNode,
        TeamStore.node,
        TeamCreateTool.node,
        SendMessageTool.node,
      ]),
      [
        [Global.node, Global.layerWith({ data: tmp.path, state: tmp.path, config: tmp.path })],
        [Location.node, Layer.succeed(Location.Service, Location.Service.of(location(ref)))],
        [SessionStore.node, sessionStore],
        [SessionExecution.node, SessionExecution.noopLayer],
        [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
      ],
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* messagingAgent
        const teams = yield* TeamStore.Service
        const registry = yield* ToolRegistry.Service
        if (requested === "existing")
          yield* teams.create({
            name: requested,
            leadAgentId: "other-lead",
            leadSessionID: "ses_other_lead",
            leadAgentType: "general",
            cwd: tmp.path,
          })
        const result = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          call: { type: "tool-call", id: "create-team", name: "TeamCreate", input: { team_name: requested } },
        })
        expect(result.result.type).not.toBe("error")
        const output = Schema.decodeUnknownSync(TeamCreateTool.Output)(result.output?.structured)
        const saved = yield* teams.get(output.team_name)
        if (!saved) throw new Error("Created team is missing")
        expect(output.team_name).not.toBe(requested)
        expect(output.lead_agent_id).toBe(saved.leadAgentId)
        expect(saved.members.find((member) => member.agentId === output.lead_agent_id)?.sessionID).toBe(sessionID)
        const disk = yield* Effect.promise(() => Bun.file(output.team_file_path).json())
        expect(disk.leadAgentId).toBe(output.lead_agent_id)
        yield* teams.addMember({
          teamName: output.team_name,
          member: {
            agentId: "worker",
            name: "worker",
            agentType: "general",
            sessionID: workerSessionID,
            cwd: tmp.path,
            joinedAt: Date.now(),
            status: "active",
          },
        })
        const deliveries: string[] = []
        const sent = yield* settleTool(registry, {
          sessionID: workerSessionID,
          ...toolIdentity,
          sendTeamMessage: (input) =>
            Effect.sync(() => {
              deliveries.push(input.targetSessionID)
              return { inputID: "delivered" }
            }),
          call: {
            type: "tool-call",
            id: "message-lead",
            name: "SendMessage",
            input: { to: output.lead_agent_id, summary: "ready", message: "Ready for work" },
          },
        })
        expect(Schema.decodeUnknownSync(SendMessageTool.Output)(sent.output?.structured).success).toBe(true)
        expect(deliveries).toEqual([sessionID])
      }).pipe(Effect.scoped, Effect.provide(layer)),
    )
  })

  test("creates one team, dispatches SendMessage callbacks, and rejects duplicate leadership", async () => {
    await using tmp = await tmpdir()
    const ref = Location.Ref.make({ directory: AbsolutePath.make(tmp.path) })
    const deliveries: Parameters<NonNullable<Tool.Context["sendTeamMessage"]>>[0][] = []
    const sendTeamMessage: NonNullable<Tool.Context["sendTeamMessage"]> = (input) =>
      Effect.sync(() => {
        deliveries.push(input)
        return { inputID: `message-${deliveries.length}` }
      })
    const layer = AppNodeBuilder.build(
      LayerNode.group([
        AgentV2.node,
        ToolRegistry.node,
        ToolRegistry.toolsNode,
        TeamStore.node,
        TeamCreateTool.node,
        SendMessageTool.node,
        TaskStore.node,
      ]),
      [
        [Global.node, Global.layerWith({ data: tmp.path, state: tmp.path, config: tmp.path })],
        [Location.node, Layer.succeed(Location.Service, Location.Service.of(location(ref)))],
        [SessionStore.node, sessionStore],
        [SessionExecution.node, SessionExecution.noopLayer],
        [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
      ],
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* messagingAgent
        const registry = yield* ToolRegistry.Service
        const teams = yield* TeamStore.Service
        const created = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          sendTeamMessage,
          call: { type: "tool-call", id: "team-create", name: "TeamCreate", input: { team_name: "alpha" } },
        })
        expect(Schema.decodeUnknownSync(TeamCreateTool.Output)(created.output?.structured).team_name).toBe("alpha")
        yield* teams.addMember({
          teamName: "alpha",
          member: {
            agentId: "worker-1",
            name: "worker-1",
            agentType: "general",
            sessionID: workerSessionID,
            cwd: tmp.path,
            joinedAt: Date.now(),
            status: "active",
          },
        })
        const sent = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          sendTeamMessage,
          call: {
            type: "tool-call",
            id: "send-message",
            name: "SendMessage",
            input: { to: workerSessionID, summary: "inspect parser", message: "Please inspect the parser" },
          },
        })
        expect(Schema.decodeUnknownSync(SendMessageTool.Output)(sent.output?.structured)).toMatchObject({
          message: "Message sent to worker-1's inbox",
          target: "worker-1",
        })
        expect(deliveries).toMatchObject([{ targetSessionID: workerSessionID, message: "Please inspect the parser" }])
        const shutdown = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          sendTeamMessage,
          call: {
            type: "tool-call",
            id: "shutdown-request",
            name: "SendMessage",
            input: { to: "worker-1", message: { type: "shutdown_request", reason: "finished" } },
          },
        })
        const shutdownOutput = Schema.decodeUnknownSync(SendMessageTool.Output)(shutdown.output?.structured)
        expect(shutdownOutput.request_id).toMatch(/^shutdown-/)
        expect(deliveries[1]?.type).toBe("shutdown_request")
        expect(JSON.parse(deliveries[1]!.message)).toMatchObject({
          type: "shutdown_request",
          requestId: shutdownOutput.request_id,
        })
        expect((yield* teams.list()).map((team) => team.leadSessionID)).toEqual([sessionID])
        const duplicate = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          sendTeamMessage,
          call: { type: "tool-call", id: "team-create-2", name: "TeamCreate", input: { team_name: "beta" } },
        })
        expect(duplicate.result.type).toBe("error")
      }).pipe(Effect.scoped, Effect.provide(layer)),
    )
  })

  test("broadcast excludes sender and TeamDelete waits for stopped members", async () => {
    await using tmp = await tmpdir()
    const ref = Location.Ref.make({ directory: AbsolutePath.make(tmp.path) })
    const deliveries: Parameters<NonNullable<Tool.Context["sendTeamMessage"]>>[0][] = []
    const sendTeamMessage: NonNullable<Tool.Context["sendTeamMessage"]> = (input) =>
      Effect.sync(() => {
        deliveries.push(input)
        return { inputID: `message-${deliveries.length}` }
      })
    const layer = AppNodeBuilder.build(
      LayerNode.group([
        AgentV2.node,
        ToolRegistry.node,
        ToolRegistry.toolsNode,
        TeamStore.node,
        TeamCreateTool.node,
        TeamDeleteTool.node,
        SendMessageTool.node,
        TaskStore.node,
      ]),
      [
        [Global.node, Global.layerWith({ data: tmp.path, state: tmp.path, config: tmp.path })],
        [Location.node, Layer.succeed(Location.Service, Location.Service.of(location(ref)))],
        [SessionStore.node, sessionStore],
        [SessionExecution.node, SessionExecution.noopLayer],
        [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
      ],
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* messagingAgent
        const registry = yield* ToolRegistry.Service
        const teams = yield* TeamStore.Service
        const tasks = yield* TaskStore.Service
        yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          sendTeamMessage,
          call: { type: "tool-call", id: "team-create", name: "TeamCreate", input: { team_name: "alpha" } },
        })
        yield* teams.addMember({
          teamName: "alpha",
          member: {
            agentId: "worker-1",
            name: "worker-1",
            agentType: "general",
            sessionID: workerSessionID,
            cwd: tmp.path,
            joinedAt: Date.now(),
            status: "stopped",
          },
        })
        yield* tasks.create({
          listID: "alpha",
          subject: "cleanup me",
          description: "team task",
          status: "pending",
          blocks: [],
          blockedBy: [],
        })
        yield* teams.addMember({
          teamName: "alpha",
          member: {
            agentId: "worker-2",
            name: "worker-2",
            agentType: "general",
            sessionID: "ses_team_worker_2",
            cwd: tmp.path,
            joinedAt: Date.now(),
            status: "active",
          },
        })
        const broadcast = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          sendTeamMessage,
          call: {
            type: "tool-call",
            id: "broadcast",
            name: "SendMessage",
            input: { to: "*", summary: "status update", message: "Status update" },
          },
        })
        expect(Schema.decodeUnknownSync(SendMessageTool.Output)(broadcast.output?.structured).recipients).toEqual([
          "worker-2",
        ])
        expect(deliveries.map((delivery) => delivery.targetSessionID)).toEqual([
          SessionSchema.ID.make("ses_team_worker_2"),
        ])
        const deleted = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          sendTeamMessage,
          call: { type: "tool-call", id: "team-delete", name: "TeamDelete", input: {} },
        })
        expect(Schema.decodeUnknownSync(TeamDeleteTool.Output)(deleted.output?.structured).success).toBe(false)
        yield* teams.setMemberStatus({ teamName: "alpha", agentId: "worker-2", status: "stopped" })
        const removed = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          sendTeamMessage,
          call: { type: "tool-call", id: "team-delete-2", name: "TeamDelete", input: {} },
        })
        expect(Schema.decodeUnknownSync(TeamDeleteTool.Output)(removed.output?.structured).success).toBe(true)
        expect(yield* teams.get("alpha")).toBeUndefined()
        expect(yield* tasks.list("alpha")).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(layer)),
    )
  })

  test("approved shutdown interrupts the approving child session after the message callback accepts delivery", async () => {
    await using tmp = await tmpdir()
    const ref = Location.Ref.make({ directory: AbsolutePath.make(tmp.path) })
    const deliveries: Parameters<NonNullable<Tool.Context["sendTeamMessage"]>>[0][] = []
    const sendTeamMessage: NonNullable<Tool.Context["sendTeamMessage"]> = (input) =>
      Effect.sync(() => {
        deliveries.push(input)
        return { inputID: `message-${deliveries.length}` }
      })
    const interrupted: SessionSchema.ID[] = []
    const execution = SessionExecution.Service.of({
      summarize: () => Effect.die("unused"),
      active: Effect.succeed(new Set<SessionSchema.ID>()),
      resume: () => Effect.void,
      wait: () => Effect.void,
      compact: () => Effect.void,
      shell: () => Effect.void,
      wake: () => Effect.void,
      interrupt: (id) => Effect.sync(() => void interrupted.push(id)),
    })
    const layer = AppNodeBuilder.build(
      LayerNode.group([
        AgentV2.node,
        ToolRegistry.node,
        ToolRegistry.toolsNode,
        TeamStore.node,
        TeamCreateTool.node,
        SendMessageTool.node,
      ]),
      [
        [Global.node, Global.layerWith({ data: tmp.path, state: tmp.path, config: tmp.path })],
        [Location.node, Layer.succeed(Location.Service, Location.Service.of(location(ref)))],
        [SessionStore.node, sessionStore],
        [SessionExecution.node, Layer.succeed(SessionExecution.Service, execution)],
        [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
      ],
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* messagingAgent
        const registry = yield* ToolRegistry.Service
        const teams = yield* TeamStore.Service
        yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          sendTeamMessage,
          call: { type: "tool-call", id: "team-create", name: "TeamCreate", input: { team_name: "alpha" } },
        })
        yield* teams.addMember({
          teamName: "alpha",
          member: {
            agentId: workerSessionID,
            name: "worker-1",
            agentType: "general",
            sessionID: workerSessionID,
            cwd: tmp.path,
            joinedAt: Date.now(),
            status: "active",
          },
        })
        const result = yield* settleTool(registry, {
          sessionID: workerSessionID,
          ...toolIdentity,
          sendTeamMessage,
          call: {
            type: "tool-call",
            id: "shutdown-response",
            name: "SendMessage",
            input: {
              to: "team-lead",
              message: { type: "shutdown_response", request_id: "shutdown-1", approve: true },
            },
          },
        })
        expect(Schema.decodeUnknownSync(SendMessageTool.Output)(result.output?.structured).success).toBe(true)
        yield* Effect.sleep("10 millis")
        expect(interrupted).toEqual([workerSessionID])
        expect(deliveries).toMatchObject([{ targetSessionID: sessionID, type: "shutdown_response" }])
      }).pipe(Effect.scoped, Effect.provide(layer)),
    )
  })
})
