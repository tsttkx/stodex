import { Effect, Layer } from "effect"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { SessionV2 } from "@stodex-ai/core/session"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { EffectBridge } from "@/effect/bridge"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { InstanceState } from "@/effect/instance-state"
import { InstanceHttpApi } from "../runtime-api"
import { Command } from "@/command"

export const dynamicWorkflowHandlers = HttpApiBuilder.group(InstanceHttpApi, "dynamicWorkflow", (handlers) =>
  Effect.gen(function* () {
    const commands = yield* Command.Service
    const sessions = yield* SessionV2.Service
    const locations = yield* LocationServiceMap.Service
    return handlers
      .handle("relaunch", (ctx) => Effect.gen(function* () {
        const directory = (yield* InstanceState.context).directory
        const sessionID = SessionSchema.ID.make(ctx.payload.sessionID)
        const session = yield* sessions.get(sessionID).pipe(Effect.catch(() => Effect.succeed(undefined)))
        if (!session || session.location.directory !== directory)
          return { ok: false, reason: "Workflow host session was not found in this directory" }
        const { getDynamicWorkflowRuntime } = yield* Effect.promise(() => import("@/dynamic-workflow/runtime"))
        const { relaunchDynamicWorkflow } = yield* Effect.promise(() => import("@/dynamic-workflow/relaunch"))
        const bridge = yield* EffectBridge.make()
        return yield* Effect.tryPromise({
          try: async () => ({ ok: true, ...await getDynamicWorkflowRuntime(directory).relaunch(ctx.payload,
            (input, visual) => bridge.promise(relaunchDynamicWorkflow(sessionID, input, visual).pipe(
              Effect.provide(locations.get(session.location).pipe(Layer.orDie)),
            ))) }),
          catch: (cause) => new Error(String(cause)),
        }).pipe(Effect.catch((error) => Effect.succeed({ ok: false, reason: error.message })))
      }))
      .handle("save", (ctx) =>
        Effect.gen(function* () {
          const directory = (yield* InstanceState.context).directory
          const sessionID = SessionSchema.ID.make(ctx.payload.sessionID)
          const session = yield* sessions.get(sessionID).pipe(Effect.catch(() => Effect.succeed(undefined)))
          if (!session || session.location.directory !== directory)
            return { ok: false, reason: "Workflow host session was not found in this directory" }
          const { getDynamicWorkflowRuntime } = yield* Effect.promise(() => import("@/dynamic-workflow/runtime"))
          const run = yield* Effect.promise(() => getDynamicWorkflowRuntime(directory).getRun(ctx.payload.runId))
          if (!run || run.hostSessionID !== sessionID)
            return { ok: false, reason: "Workflow was not found in this session" }
          const conflict = yield* commands.workflowNameConflict(ctx.payload.name)
          if (conflict) return { ok: false, reason: conflict }
          const { saveWorkflow } = yield* Effect.promise(() => import("@/dynamic-workflow/save"))
          const result = yield* Effect.tryPromise({
            try: async () => ({ ok: true, ...(await saveWorkflow(directory, { ...ctx.payload, kind: "dynamic" })) }),
            catch: (cause) => new Error(String(cause)),
          }).pipe(Effect.catch((error) => Effect.succeed({ ok: false, reason: error.message })))
          if (result.ok) yield* commands.refresh(ctx.payload.scope)
          return result
        }),
      )
      .handle("state", (ctx) =>
        Effect.gen(function* () {
          const directory = yield* InstanceState.directory
          const { getDynamicWorkflowState, listDynamicWorkflowNames } = yield* Effect.promise(() => import("@/dynamic-workflow/state"))
          const state = getDynamicWorkflowState(directory)
          if (ctx.query.runId) {
            yield* Effect.promise(() => state.loaded)
            const run = state.store.get(ctx.query.runId)
            return { runs: run && !run.canvas ? [run] : [], named: [] }
          }
          return yield* Effect.all({
            runs: Effect.promise(async () => (await state.listRuns()).filter((run) => !run.canvas).map((run) => ({
              ...run,
              nodeTrace: run.nodeTrace?.map(({ input, output, ...metadata }) => metadata),
            }))),
            named: Effect.promise(() => listDynamicWorkflowNames(directory)),
          }, { concurrency: "unbounded" })
        }),
      )
      .handle("named", () =>
        Effect.gen(function* () {
          const directory = yield* InstanceState.directory
          const { listDynamicWorkflowNames } = yield* Effect.promise(() => import("@/dynamic-workflow/state"))
          return yield* Effect.promise(() => listDynamicWorkflowNames(directory))
        }),
      )
      .handle("control", (ctx) =>
        Effect.gen(function* () {
          const directory = (yield* InstanceState.context).directory
          const sessionID = SessionSchema.ID.make(ctx.payload.sessionID)
          const session = yield* sessions.get(sessionID).pipe(Effect.catch(() => Effect.succeed(undefined)))
          if (!session || session.location.directory !== directory)
            return { ok: false, reason: "Workflow host session was not found in this directory" }
          const { getDynamicWorkflowRuntime } = yield* Effect.promise(() => import("@/dynamic-workflow/runtime"))
          const runtime = getDynamicWorkflowRuntime(directory)
          if (ctx.payload.action === "kill_agent" || ctx.payload.action === "restart_agent") {
            if (ctx.payload.agentId === undefined || !Number.isInteger(ctx.payload.agentId) || ctx.payload.agentId < 0)
              return { ok: false, reason: `${ctx.payload.action} requires a non-negative integer agentId` }
            return runtime.control({
              action: ctx.payload.action,
              runId: ctx.payload.runId,
              agentId: ctx.payload.agentId,
            }, sessionID)
          }
          return runtime.control({ action: ctx.payload.action, runId: ctx.payload.runId }, sessionID)
        }),
      )
  }),
)
