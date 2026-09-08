export * as TeamDeleteTool from "./team-delete"

import { Effect, Layer, Schema } from "effect"
import { SessionStore } from "../session/store"
import { TaskStore } from "../task-store"
import { TeamStore } from "../team-store"
import { makeLocationNode } from "../effect/app-node"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "TeamDelete"
export const Input = Schema.Struct({})
export const Output = Schema.Struct({
  success: Schema.Boolean,
  message: Schema.String,
  team_name: Schema.String.pipe(Schema.optional),
})

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const teams = yield* TeamStore.Service
    const sessions = yield* SessionStore.Service
    const tasks = yield* TaskStore.Service
    yield* tools.register({
      [name]: Tool.make({
        description: "Clean up a durable local team and its mailbox.",
        searchHint: "disband a swarm team and clean up",
        shouldDefer: true,
        input: Input,
        output: Output,
        execute: (_input, context) =>
          Effect.gen(function* () {
            const session = yield* sessions.get(context.sessionID)
            if (!session) return { success: false, message: "Session not found" }
            const team = yield* teams.findByLeadSession(context.sessionID)
            if (!team) return { success: true, message: "No team found, nothing to clean up" }
            const result = yield* teams.delete(team.name)
            if (!result.deleted)
              return {
                success: false,
                message: `Cannot clean up team with active member(s): ${result.activeMembers.join(", ")}`,
                team_name: team.name,
              }
            yield* tasks.removeList(team.name)
            return {
              success: true,
              message: `Cleaned up team "${team.name}" and its mailbox`,
              team_name: team.name,
            }
          }),
      }),
    })
  }).pipe(Effect.orDie),
)

export const node = makeLocationNode({
  name: "tool/team-delete",
  layer,
  deps: [ToolRegistry.node, TeamStore.node, SessionStore.node, TaskStore.node],
})
