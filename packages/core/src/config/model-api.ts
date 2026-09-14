export * as ConfigModelAPI from "./model-api"

import { Schema } from "effect"
import { PositiveInt } from "../schema"
import { contextBudget } from "@opencode-ai/schema/context-budget"

export const ApiFormat = Schema.Literals(["openai_chat", "openai_responses", "anthropic_messages"])
export type ApiFormat = typeof ApiFormat.Type

export const Effort = Schema.Literals(["none", "minimal", "low", "medium", "high", "xhigh", "max"])

export class Info extends Schema.Class<Info>("Config.ModelAPI")({
  providerName: Schema.String,
  catalogProvider: Schema.String,
  model: Schema.String,
  apiFormat: ApiFormat,
  baseUrl: Schema.String,
  apiKey: Schema.String,
  effort: Schema.Array(Effort).pipe(Schema.optional),
  contextWindow: PositiveInt.pipe(Schema.optional).annotate({
    description: "Context window size in tokens. Omit to use the model catalog default.",
  }),
  autoCompactTokens: PositiveInt.pipe(Schema.optional).annotate({
    description: "Current context token count that triggers automatic compaction. Omit to use the existing compaction strategy.",
  }),
}) {}

export function limits(input: Info, defaults: { context: number; input?: number; output: number }) {
  const limit = { ...defaults, context: input.contextWindow ?? defaults.context }
  if (input.autoCompactTokens === undefined) return limit
  const maximum = contextBudget(limit.context, undefined, limit.input).threshold
  if (input.autoCompactTokens > maximum) {
    throw new Error(
      `Model ${providerID(input)}/${input.model}: autoCompactTokens must be at most ${maximum} tokens for contextWindow ${limit.context}, leaving compaction headroom and respecting the input limit`,
    )
  }
  return limit
}

export function name(input: Info) {
  return input.providerName.trim() || "OpenAI Compatible"
}

export function providerID(input: Info) {
  return name(input).toLocaleLowerCase("en-US")
}

export function identity(input: Info) {
  return `${providerID(input)}\u0000${input.model.trim().toLocaleLowerCase("en-US")}`
}

export function deduplicate(input: readonly Info[]) {
  return [
    ...input
      .reduce((result, item) => {
        result.delete(identity(item))
        return result.set(identity(item), item)
      }, new Map<string, Info>())
      .values(),
  ]
}

export function packageName(format: ApiFormat) {
  if (format === "openai_chat") return "@ai-sdk/openai-compatible"
  if (format === "openai_responses") return "@ai-sdk/openai"
  return "@ai-sdk/anthropic"
}

export function requestBody(format: ApiFormat) {
  if (format !== "openai_responses") return {}
  return {
    store: false,
    include: ["reasoning.encrypted_content"],
    reasoning: { summary: "auto" },
  }
}

export function variantBody(format: ApiFormat, effort: string) {
  if (format === "anthropic_messages") return { output_config: { effort } }
  if (format === "openai_responses")
    return {
      store: false,
      include: ["reasoning.encrypted_content"],
      reasoning: { effort, summary: "auto" },
    }
  return { reasoning_effort: effort }
}
