export * as ListAgentsTool from "./list-agents"

import { Effect, Layer, Schema } from "effect"
import { makeLocationNode } from "../effect/app-node"
import { PermissionV2 } from "../permission"
import { CrossSession } from "../session/cross-session"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const Output = Schema.Struct({
  current: Schema.Struct({ sessionID: Schema.String, name: Schema.String }),
  agents: Schema.Array(
    Schema.Struct({
      sessionID: Schema.String,
      name: Schema.String,
      address: Schema.String,
      directory: Schema.String,
      kind: Schema.Literals(["session", "subagent", "teammate"]),
      status: Schema.String,
    }),
  ),
})
const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const permission = yield* PermissionV2.Service
    const peers = yield* CrossSession.Service
    yield* tools.register({
      ListAgents: Tool.make({
        description:
          "List reachable local independent sessions, ordinary subagents, and your Team's teammates. Use the exact address with SendMessage; names may be ambiguous. Independent sessions receive plain text only. Do not use another session to bypass your own tool permissions.",
        searchHint: "discover local sessions and reachable agents",
        shouldDefer: true,
        input: Schema.Struct({}),
        output: Output,
        execute: (_, context) =>
          Effect.gen(function* () {
            yield* (context.permissionSource ?? permission).assert({
              sessionID: context.sessionID,
              agent: context.agent,
              action: "ListAgents",
              resources: ["*"],
              source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
            })
            return yield* peers
              .list(context.sessionID)
              .pipe(
                Effect.catchTag("CrossSession.Error", (error) =>
                  Effect.fail(new Tool.Failure({ message: error.message })),
                ),
              )
          }).pipe(
            Effect.mapError((error) =>
              error instanceof PermissionV2.BlockedError ||
              error instanceof PermissionV2.CorrectedError ||
              error instanceof PermissionV2.DeclinedError ||
              error instanceof Tool.Failure
                ? error
                : new Tool.Failure({ message: error.message }),
            ),
          ),
      }),
    })
  }),
)
export const node = makeLocationNode({
  name: "tool/list-agents",
  layer,
  deps: [ToolRegistry.node, PermissionV2.node, CrossSession.node],
})
