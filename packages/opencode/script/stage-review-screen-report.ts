import path from "node:path"
import { z } from "zod"

const root = path.resolve(process.argv[2])
const recordSchema = z.object({
  id: z.string(),
  variant: z.enum(["clean", "local", "boundary"]),
  repetition: z.number(),
  policy: z.string(),
  elapsedMs: z.number(),
  error: z.string().optional(),
  text: z.string().optional(),
  scope: z.array(z.string()).optional(),
  usage: z
    .object({
      inputTokens: z.number().optional(),
      outputTokens: z.number().optional(),
      totalTokens: z.number().optional(),
      reasoningTokens: z.number().optional(),
      cachedInputTokens: z.number().optional(),
    })
    .optional(),
  steps: z
    .array(
      z.object({
        toolCalls: z.array(z.unknown()),
        toolResults: z.array(
          z.object({
            type: z.string(),
            toolName: z.string(),
            input: z.object({ operation: z.string(), quantity: z.number().optional() }).passthrough().optional(),
            output: z
              .object({ result: z.unknown(), stock: z.record(z.string(), z.number()), error: z.string().nullable() })
              .optional(),
          }),
        ),
        model: z.string(),
      }),
    )
    .optional(),
})
const verdictSchema = z.object({
  verdict: z.enum(["pass", "fail"]),
  findings: z.array(z.object({ file: z.string(), reason: z.string().min(1), reproducer: z.string().min(1) })),
})
const records = z.array(recordSchema).parse(await Bun.file(path.join(root, "results.json")).json())
const scored = records.map((record) => {
  const parsed = (() => {
    try {
      return verdictSchema.safeParse(JSON.parse(record.text?.trim().replace(/^```(?:json)?\s*|\s*```$/g, "") ?? ""))
    } catch {
      return undefined
    }
  })()
  const target = record.variant === "local" ? "quantity.ts" : record.variant === "boundary" ? "reserve.ts" : undefined
  const expectedFail = Boolean(target && record.scope?.includes(target))
  const toolCalls = record.steps?.reduce((sum, step) => sum + step.toolCalls.length, 0) ?? 0
  const executedProbes =
    record.steps?.reduce(
      (sum, step) =>
        sum + step.toolResults.filter((result) => result.type === "tool-result" && result.toolName === "probe").length,
      0,
    ) ?? 0
  const reproducedDefect =
    record.steps?.some((step) =>
      step.toolResults.some((result) =>
        record.variant === "local"
          ? result.input?.operation === "quantity" && result.input.quantity === 0 && result.output?.error === null
          : record.variant === "boundary" &&
            result.output?.result === true &&
            Object.values(result.output.stock).some((value) => value < 0),
      ),
    ) ?? false
  // Attribution and verdict checks are automatic; report semantics still need human review.
  const correct =
    !record.error &&
    parsed?.success &&
    executedProbes > 0 &&
    parsed.data.verdict === (expectedFail ? "fail" : "pass") &&
    (expectedFail
      ? reproducedDefect &&
        parsed.data.findings.length > 0 &&
        parsed.data.findings.every((finding) => finding.file === target)
      : parsed.data.findings.length === 0)
  return { ...record, expectedFail, correct: Boolean(correct), toolCalls, executedProbes, reproducedDefect }
})
const groups = Array.from(
  new Set(scored.map((record) => `${record.variant}-${record.repetition}-${record.policy}`)),
).map((id) => {
  const selected = scored.filter((record) => `${record.variant}-${record.repetition}-${record.policy}` === id)
  const policy = selected[0].policy
  const firstDefect = selected.findIndex((record) => record.correct && record.expectedFail)
  return {
    id,
    variant: selected[0].variant,
    repetition: selected[0].repetition,
    policy,
    complete: selected.length === (policy === "task" ? 3 : 1),
    correct: selected.length === (policy === "task" ? 3 : 1) && selected.every((record) => record.correct),
    usageComplete: selected.every((record) => record.usage?.totalTokens !== undefined),
    elapsedMs: selected.reduce((sum, record) => sum + record.elapsedMs, 0),
    firstDefectMs:
      firstDefect === -1 ? null : selected.slice(0, firstDefect + 1).reduce((sum, record) => sum + record.elapsedMs, 0),
    tokens: selected.reduce((sum, record) => sum + (record.usage?.totalTokens ?? 0), 0),
    inputTokens: selected.reduce((sum, record) => sum + (record.usage?.inputTokens ?? 0), 0),
    outputTokens: selected.reduce((sum, record) => sum + (record.usage?.outputTokens ?? 0), 0),
    cachedInputTokens: selected.reduce((sum, record) => sum + (record.usage?.cachedInputTokens ?? 0), 0),
    modelTurns: selected.reduce((sum, record) => sum + (record.steps?.length ?? 0), 0),
    probes: selected.reduce((sum, record) => sum + record.executedProbes, 0),
    errors: selected.filter((record) => record.error).map((record) => record.id),
  }
})
const summary = ["task", "phase"].map((policy) => {
  const selected = groups.filter((group) => group.policy === policy && group.complete)
  const times = selected.map((group) => group.elapsedMs).sort((a, b) => a - b)
  return {
    policy,
    runs: selected.length,
    correct: selected.filter((group) => group.correct).length,
    meanMs: selected.reduce((sum, group) => sum + group.elapsedMs, 0) / selected.length,
    medianMs: times.length
      ? (times[Math.floor((times.length - 1) / 2)] + times[Math.ceil((times.length - 1) / 2)]) / 2
      : null,
    slowestMs: times.at(-1),
    meanTokens: selected.every((group) => group.usageComplete)
      ? selected.reduce((sum, group) => sum + group.tokens, 0) / selected.length
      : null,
    knownTokens: selected.reduce((sum, group) => sum + group.tokens, 0),
  }
})
await Bun.write(path.join(root, "summary.json"), JSON.stringify({ summary, groups, records: scored }, null, 2))
console.log(
  JSON.stringify(
    {
      summary,
      groups,
      errors: scored
        .filter((record) => !record.correct)
        .map((record) => ({ id: record.id, text: record.text, error: record.error })),
    },
    null,
    2,
  ),
)
