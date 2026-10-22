import { Effect, Option, Schema } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { Session } from "@/session/session"
import { PartID } from "@/session/schema"
import { Tool } from "./tool"
import { submitCoordinatorReviewDecision, coordinatorSessionScope, getCoordinatorExecution } from "./coordinator-state"
import { harvestToolExecutions } from "./coordinator-evidence"

const ReviewVerdictParams = Schema.Struct({
  verdict: Schema.Literals(["pass", "fail", "invalid_spec", "insufficient_context"]).annotate({
    description:
      "pass when this task satisfies its scope; fail for defects in this task; invalid_spec for an impossible specification; insufficient_context when a light review needs full inspection.",
  }),
  reasons: Schema.optional(Schema.Union([Schema.Array(Schema.String), Schema.String])).annotate({
    description:
      "One concise reason or a list of reasons. Required for fail, invalid_spec, and insufficient_context; omit details already present in the report.",
  }),
  report: Schema.optional(Schema.String).annotate({
    description:
      "Complete final audit report, including acceptance checks, independent verification and required domain sections. Supplying it publishes the report and ends this reviewer turn after successful submission, without another model call. Omit only for legacy clients that send a separate final reply.",
  }),
})

const decodeJsonReasons = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))

function normalizeReasons(reasons: string | readonly string[]) {
  if (typeof reasons !== "string") return [...reasons]
  const decoded = decodeJsonReasons(reasons)
  if (Option.isSome(decoded)) return [...decoded.value]
  return [reasons]
}

type ReviewVerdictMetadata = {
  verdict: "pass" | "fail" | "invalid_spec" | "insufficient_context"
  taskID: string
  dispatchKey: string
  sessionTurnBoundary?: boolean
  reviewReportPartID?: string
}

export const CoordinatorReviewVerdictTool = Tool.define(
  "coordinator_review_verdict",
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    return {
      description:
        "Submit the reviewer decision through the durable coordinator protocol. This records a decision for the current reviewer job; it never directly advances task state.",
      parameters: ReviewVerdictParams,
      execute: (params: Schema.Schema.Type<typeof ReviewVerdictParams>, ctx: Tool.Context<ReviewVerdictMetadata>) =>
        Effect.gen(function* () {
          ctx.abort.throwIfAborted()
          const report = params.report?.trim()
          if (report === "") throw new Error("The audit report must not be empty")
          const instance = yield* InstanceState.context
          const scope = coordinatorSessionScope(instance.directory, ctx.sessionID)
          const execution = scope ? getCoordinatorExecution(instance.directory, scope.execution_id) : null
          if (execution && scope?.task_id && (params.verdict === "pass" || params.verdict === "fail")) {
            const { checkReviewSubmission } = yield* Effect.promise(() => import("./coordinator"))
            const transcript = yield* sessions.messages({ sessionID: ctx.sessionID }).pipe(Effect.orDie)
            const evidence = harvestToolExecutions(transcript.flatMap((message) => message.parts))
            const checked = checkReviewSubmission(
              execution,
              scope.task_id,
              ctx.sessionID,
              report ??
                transcript
                  .flatMap((message) =>
                    message.info.role === "assistant"
                      ? message.parts.flatMap((part) => (part.type === "text" ? [part.text] : []))
                      : [],
                  )
                  .at(-1) ??
                "",
              params.verdict === "pass" ? "PASS" : "FAIL",
              evidence,
            )
            if (!checked.ok)
              throw new Error(
                `尚未接受审查结论：${checked.reason}。在当前会话补齐所缺验证或报告后重新提交，保留已完成的检查，不要整轮重做。`,
              )
          }
          const decision = submitCoordinatorReviewDecision({
            project_directory: instance.directory,
            session_id: ctx.sessionID,
            verdict: params.verdict,
            reasons: normalizeReasons(params.reasons ?? []),
          })
          const reportPartID = report ? PartID.ascending() : undefined
          if (report) {
            // Publish the reviewer's own report, not a synthesized PASS. The
            // coordinator still validates evidence and artifacts after the job ends.
            yield* sessions.updatePart({
              id: reportPartID!,
              sessionID: ctx.sessionID,
              messageID: ctx.messageID,
              type: "text",
              text: report,
            })
          }
          return {
            title: `coordinator_review_verdict: ${decision.verdict}`,
            metadata: {
              verdict: decision.verdict,
              taskID: decision.task_id,
              dispatchKey: decision.dispatch_key,
              ...(report ? { sessionTurnBoundary: true, reviewReportPartID: reportPartID } : {}),
            },
            output: report
              ? `已记录 ${decision.task_id} 的结构化审查结论：${decision.verdict}，并发布审计报告。本轮审查结束，调度器仍将校验证据与产物。`
              : `已记录 ${decision.task_id} 的结构化审查结论：${decision.verdict}。最终报告仅作为审计附件。`,
          }
        }),
    } satisfies Tool.DefWithoutID<typeof ReviewVerdictParams, ReviewVerdictMetadata>
  }),
)
