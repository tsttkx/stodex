export * as GoalTool from "./goal"

import { Effect, Layer, Schema } from "effect"
import { Goal } from "@opencode-ai/schema/goal"
import { makeLocationNode } from "../effect/app-node"
import { SessionGoal } from "../session/goal"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "GoalTool"
export const Input = Schema.Struct({
  action: Schema.optional(Schema.Literals(["get", "update"])),
  status: Schema.optional(Schema.Literals(["complete", "blocked"])),
  reason: Schema.optional(Schema.String),
})

const layer = Layer.effectDiscard(Effect.gen(function* () {
  const tools = yield* Tools.Service
  const goals = yield* SessionGoal.Service
  yield* tools.register({
    [name]: Tool.make({
      description: "Get or update the active /goal. Only mark complete after proving every requirement achieved. Mark blocked only after the same blocker persists for three consecutive goal turns. Updates require a reason. Only the user can set, pause, resume, replace or clear goals.",
      searchHint: "get or update the active goal (complete/blocked)",
      shouldDefer: true,
      input: Input,
      output: Goal.Result,
      toModelOutput: ({ output }) => [{ type: "text", text: `${output.message}\n${Goal.formatStatus(output.goal)}` }],
      execute: (input, context) => Effect.gen(function* () {
        const action = input.action ?? (input.status ? "update" : "get")
        if (action === "get") return yield* goals.command(context.sessionID, { arguments: "status" })
        if (!input.status || !input.reason?.trim()) return yield* new Tool.Failure({ message: "Updating a goal requires status (complete or blocked) and a reason." })
        return yield* goals.update(context.sessionID, input.status, input.reason)
      }),
    }),
  })
}).pipe(Effect.orDie))

export const node = makeLocationNode({ name: "tool/goal", layer, deps: [ToolRegistry.node, SessionGoal.node] })
