export * as TeamCreateTool from "./team"

import { Effect, Layer, Schema } from "effect"
import { Location } from "../location"
import { SessionStore } from "../session/store"
import { TeamStore } from "../team-store"
import { TaskStore } from "../task-store"
import { makeLocationNode } from "../effect/app-node"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "TeamCreate"
export const Input = Schema.Struct({
  team_name: Schema.String,
  description: Schema.String.pipe(Schema.optional),
  agent_type: Schema.String.pipe(Schema.optional),
})
export const Output = Schema.Struct({
  team_name: Schema.String,
  team_file_path: Schema.String,
  lead_agent_id: Schema.String,
})

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const teams = yield* TeamStore.Service
    const sessions = yield* SessionStore.Service
    const tasks = yield* TaskStore.Service
    const location = yield* Location.Service
    yield* tools.register({
      [name]: Tool.make({
        description: "Create a durable local team for coordinating multiple agents.",
        searchHint: "create a multi-agent swarm team",
        shouldDefer: true,
        input: Input,
        output: Output,
        execute: (input, context) =>
          Effect.gen(function* () {
            const session = yield* sessions.get(context.sessionID)
            if (!session) return yield* Effect.fail(new Tool.Failure({ message: "Session not found" }))
            const existing = yield* teams.findBySession(context.sessionID)
            if (existing)
              return yield* Effect.fail(
                new Tool.Failure({
                  message:
                    existing.leadSessionID === context.sessionID
                      ? `Already leading team "${existing.name}". Use TeamDelete before creating another team.`
                      : `Session is already a member of team "${existing.name}". Teammates cannot create nested teams.`,
                }),
              )
            const requested = input.team_name.trim()
            if (!requested) return yield* Effect.fail(new Tool.Failure({ message: "team_name is required" }))
            const name = `team-lead@${requested}`
            const created = yield* teams.create({
              name: requested,
              description: input.description,
              leadAgentId: name,
              leadSessionID: context.sessionID,
              leadAgentType: input.agent_type ?? "team-lead",
              model: session.model ? `${session.model.providerID}/${session.model.id}` : undefined,
              cwd: location.directory,
            })
            yield* tasks.removeList(created.info.name)
            return {
              team_name: created.info.name,
              team_file_path: created.path,
              lead_agent_id: `team-lead@${created.info.name}`,
            }
          }).pipe(
            Effect.mapError((error) =>
              error instanceof Tool.Failure ? error : new Tool.Failure({ message: String(error) }),
            ),
          ),
      }),
    })
  }).pipe(Effect.orDie),
)

export const node = makeLocationNode({
  name: "tool/team",
  layer,
  deps: [ToolRegistry.node, TeamStore.node, TaskStore.node, SessionStore.node, Location.node],
})
