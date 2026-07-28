import { Effect, Option, Schema } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { Tool } from "./tool"
import { submitCoordinatorReviewDecision } from "./coordinator-state"

const ReviewVerdictParams = Schema.Struct({
  verdict: Schema.Literals(["pass", "fail", "invalid_spec", "insufficient_context"]).annotate({
    description:
      "pass when this task satisfies its scope; fail for defects in this task; invalid_spec for an impossible specification; insufficient_context when a light review needs full inspection.",
  }),
  reasons: Schema.Union([Schema.Array(Schema.String), Schema.String]).annotate({
    description:
      "One concise reason or a list of reasons. Required for fail, invalid_spec, and insufficient_context; omit details already present in the report.",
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
}

export const CoordinatorReviewVerdictTool = Tool.define(
  "coordinator_review_verdict",
  Effect.succeed({
    description:
      "Submit the reviewer decision through the durable coordinator protocol. This records a decision for the current reviewer job; it never directly advances task state.",
    parameters: ReviewVerdictParams,
    execute: (params: Schema.Schema.Type<typeof ReviewVerdictParams>, ctx: Tool.Context<ReviewVerdictMetadata>) =>
      Effect.gen(function* () {
        const instance = yield* InstanceState.context
        const decision = submitCoordinatorReviewDecision({
          project_directory: instance.directory,
          session_id: ctx.sessionID,
          verdict: params.verdict,
          reasons: normalizeReasons(params.reasons),
        })
        return {
          title: `coordinator_review_verdict: ${decision.verdict}`,
          metadata: {
            verdict: decision.verdict,
            taskID: decision.task_id,
            dispatchKey: decision.dispatch_key,
          },
          output: `已记录 ${decision.task_id} 的结构化审查结论：${decision.verdict}。最终报告仅作为审计附件。`,
        }
      }),
  } satisfies Tool.DefWithoutID<typeof ReviewVerdictParams, ReviewVerdictMetadata>),
)
