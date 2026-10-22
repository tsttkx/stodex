import { spec, requireEffort, type RuntimeModel } from "./runtime"
import type { Model, ResolvedOpenAICompat } from "./catalog/types"
import {
  applyChatCompletionsReasoningParams,
  shouldDropAutoToolChoiceForReasoning,
  resolveOpenAICompatPolicy,
  resolveOpenAIOutputTokenParam,
  resolveOpenAICompletionsOutputClamp,
  resolveOpenAIResponsesOutputClamp,
  type OpenAICompletionsParams,
} from "./openai-thinking"

type Input = RuntimeModel & {
  provider: string
  omp: Readonly<Record<string, unknown>>
  output?: number
}

// The host supplies an already-resolved compat record. Never reclassify model IDs here.
function model(input: Input) {
  return {
    ...spec(input),
    provider: input.provider,
    api: "openai-completions",
    compat: input.omp,
    maxTokens: input.output ?? null,
  } as unknown as Model<"openai-completions">
}

export function chatThinking(input: Input, selected?: string, toolChoice?: unknown) {
  const current = model(input)
  const effort = requireEffort(input, selected)
  const params: Omit<OpenAICompletionsParams, "tools"> = {}
  applyChatCompletionsReasoningParams(params, current, current.compat, {
    reasoning: effort === "none" ? undefined : effort,
    disableReasoning: effort === "none",
    toolChoice,
  })
  return params
}

export function chatToolChoice<T>(input: Input, selected: string | undefined, choice: T): T | undefined {
  const current = model(input)
  const effort = requireEffort(input, selected)
  return shouldDropAutoToolChoiceForReasoning(current, current.compat, choice, {
    reasoning: effort === "none" ? undefined : effort,
    disableReasoning: effort === "none",
  })
    ? undefined
    : choice
}

export function responsesEffort(input: Input, selected?: string, toolChoice?: unknown) {
  const effort = requireEffort(input, selected)
  return resolveOpenAICompatPolicy(model(input), {
    endpoint: "responses",
    reasoning: effort === "none" ? undefined : effort,
    disableReasoning: effort === "none",
    toolChoice,
  }).reasoning.wireEffort
}

export function outputTokenParam(
  input: Input,
  field: "max_tokens" | "max_output_tokens",
  requested?: number,
  omit = false,
) {
  const current = model(input)
  const compat = input.omp as unknown as ResolvedOpenAICompat
  return resolveOpenAIOutputTokenParam({
    field: field === "max_tokens" ? (compat.maxTokensField ?? field) : field,
    maxTokens: requested ?? input.output,
    maxTokensExplicit: requested !== undefined,
    modelMaxTokens: input.output,
    omitMaxOutputTokens: omit,
    isOpenRouterHost: compat.isOpenRouterHost,
    alwaysSendMaxTokens: compat.alwaysSendMaxTokens,
    providerOutputClamp:
      field === "max_tokens"
        ? resolveOpenAICompletionsOutputClamp(current, compat)
        : resolveOpenAIResponsesOutputClamp(current),
  })
}
