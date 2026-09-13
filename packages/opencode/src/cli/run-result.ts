import type { Event, EventSessionNextStepEnded } from "@opencode-ai/sdk/v2"

type Settlement = EventSessionNextStepEnded["properties"]
type Step = { model?: string; settlement?: Settlement; ended?: boolean }

/** Account for this subscription's main session, keyed by provider turn, including mirrored/replayed events. */
export function createRunUsage(sessionID: string) {
  const steps = new Map<string, Step>()
  return {
    observe(event: Event) {
      if (event.type === "session.next.step.started" && event.properties.sessionID === sessionID) {
        const id = event.properties.assistantMessageID
        steps.set(id, { ...steps.get(id), model: event.properties.model.id })
      }
      if (event.type === "session.next.step.ended" && event.properties.sessionID === sessionID) {
        const id = event.properties.assistantMessageID
        steps.set(id, { ...steps.get(id), settlement: event.properties, ended: true })
      }
      if (event.type === "session.next.step.failed" && event.properties.sessionID === sessionID) {
        const id = event.properties.assistantMessageID
        if (!steps.has(id)) steps.set(id, {})
      }
      if (
        event.type === "message.updated" &&
        event.properties.sessionID === sessionID &&
        event.properties.info.role === "assistant"
      ) {
        const info = event.properties.info
        if (!steps.has(info.id)) steps.set(info.id, { model: info.modelID })
      }
      if (
        event.type === "message.part.updated" &&
        event.properties.part.sessionID === sessionID &&
        event.properties.part.type === "step-finish"
      ) {
        const id = event.properties.part.messageID
        // Legacy settlements contain zero-filled counters without availability metadata.
        steps.set(id, { ...steps.get(id), ended: true })
      }
    },
    turns: () => [...steps.values()].filter((step) => step.ended).length,
    summary(incomplete = false) {
      const all = [...steps.values()]
      const totals = aggregate(all)
      const models = [...new Set(all.flatMap((step) => (step.model ? [step.model] : [])))]
      const modelUsage = Object.fromEntries(
        models.flatMap((model) => {
          const total = aggregate(all.filter((step) => step.model === model))
          if (!total) return []
          return [
            [
              model,
              {
                inputTokens: total.usage.input_tokens,
                outputTokens: total.usage.output_tokens,
                cacheReadInputTokens: total.usage.cache_read_input_tokens,
                cacheCreationInputTokens: total.usage.cache_creation_input_tokens,
                ...(total.cost !== undefined ? { costUSD: total.cost } : {}),
              },
            ],
          ]
        }),
      )
      return {
        ...(!incomplete && totals ? { usage: totals.usage } : {}),
        ...(Object.keys(modelUsage).length > 0 ? { modelUsage } : {}),
      }
    },
  }
}

function aggregate(steps: readonly Step[]) {
  const settled = steps.flatMap((step) => (step.settlement ? [step.settlement] : []))
  if (
    steps.length === 0 ||
    settled.length !== steps.length ||
    !settled.every(
      (step) =>
        step.usageKnown === true &&
        [
          step.tokens.input,
          step.tokens.output,
          step.tokens.reasoning,
          step.tokens.cache.read,
          step.tokens.cache.write,
        ].every((value) => Number.isFinite(value) && value >= 0),
    )
  )
    return undefined
  const usage = settled.reduce(
    (sum, step) => ({
      input_tokens: sum.input_tokens + step.tokens.input,
      // Core stores visible output separately; Claude's count includes reasoning.
      output_tokens: sum.output_tokens + step.tokens.output + step.tokens.reasoning,
      cache_creation_input_tokens: sum.cache_creation_input_tokens + step.tokens.cache.write,
      cache_read_input_tokens: sum.cache_read_input_tokens + step.tokens.cache.read,
    }),
    { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  )
  if (!Object.values(usage).every(Number.isFinite)) return undefined
  const cost = settled.every((step) => step.costKnown === true && Number.isFinite(step.cost) && step.cost >= 0)
    ? settled.reduce((sum, step) => sum + step.cost, 0)
    : undefined
  return { usage, ...(cost !== undefined && Number.isFinite(cost) ? { cost } : {}) }
}

export function claudeRunResult(input: {
  sessionID: string
  text: string
  turns: number
  durationMs: number
  model?: string
  error?: string
  subtype?: "error_max_turns" | "error_max_budget_usd"
  accounting?: ReturnType<ReturnType<typeof createRunUsage>["summary"]>
}) {
  const isError = input.error !== undefined
  return {
    type: "result",
    subtype: input.subtype ?? (isError ? "error_during_execution" : "success"),
    duration_ms: input.durationMs,
    // Step timestamps include tools/snapshots; no independently measured API duration exists.
    is_error: isError,
    num_turns: input.turns,
    ...(isError ? { errors: [input.error] } : { result: input.text }),
    stop_reason: null,
    // Title generation, compaction and child sessions have no complete invocation settlement.
    // These main-session counters cannot establish a total_cost_usd for the whole invocation.
    ...(input.accounting?.usage ? { usage: input.accounting.usage } : {}),
    ...(input.accounting?.modelUsage ? { modelUsage: input.accounting.modelUsage } : {}),
    permission_denials: [],
    uuid: crypto.randomUUID(),
    session_id: input.sessionID,
  }
}
