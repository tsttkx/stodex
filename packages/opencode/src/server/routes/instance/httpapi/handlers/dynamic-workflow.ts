import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { InstanceState } from "@/effect/instance-state"
import { InstanceHttpApi } from "../api"

export const dynamicWorkflowHandlers = HttpApiBuilder.group(
  InstanceHttpApi,
  "dynamicWorkflow",
  (handlers) => handlers
    .handle("state", () =>
      Effect.gen(function* () {
        const { getDynamicWorkflowRuntime } = yield* Effect.promise(() => import("@/dynamic-workflow/runtime"))
        const runtime = getDynamicWorkflowRuntime((yield* InstanceState.context).directory)
        return {
          runs: yield* Effect.promise(() => runtime.listRuns()),
          named: yield* Effect.promise(() => runtime.listNamed()),
        }
      }),
    )
    .handle("named", () =>
      Effect.gen(function* () {
        const { getDynamicWorkflowRuntime } = yield* Effect.promise(() => import("@/dynamic-workflow/runtime"))
        const runtime = getDynamicWorkflowRuntime((yield* InstanceState.context).directory)
        return yield* Effect.promise(() => runtime.listNamed())
      }),
    )
    .handle("control", (ctx) =>
      Effect.gen(function* () {
        const { getDynamicWorkflowRuntime } = yield* Effect.promise(() => import("@/dynamic-workflow/runtime"))
        const runtime = getDynamicWorkflowRuntime((yield* InstanceState.context).directory)
        if (ctx.payload.action === "kill_agent") {
          if (ctx.payload.agentId === undefined) return { ok: false, reason: "kill_agent requires agentId" }
          return runtime.control({ action: "kill_agent", runId: ctx.payload.runId, agentId: ctx.payload.agentId })
        }
        return runtime.control({ action: "kill", runId: ctx.payload.runId })
      }),
    ),
)
