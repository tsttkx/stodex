import { createOpenAI } from "@ai-sdk/openai"
import { generateText, stepCountIs, tool } from "ai"
import { parse } from "jsonc-parser"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { artifacts, contracts } from "./fixtures/workflow-benchmark/stage-review"

// This isolates the review batching hypothesis, not the production coordinator.
// No Static Workflow role, permission or completion gate is changed or bypassed.
const root = path.resolve(process.argv[2] ?? `D:/stodex-tests/stage-review-screen-${Date.now()}`)
const repetitions = Number(process.argv[3] ?? 3)
if (!Number.isInteger(repetitions) || repetitions < 1 || repetitions > 5) throw new Error("Use 1–5 repetitions")
await mkdir(path.dirname(root), { recursive: true })
// Claim a fresh directory atomically, including before the first model call completes.
await mkdir(root)
const configured = z
  .object({
    models: z.array(
      z.object({
        providerName: z.string(),
        model: z.string(),
        apiFormat: z.string(),
        baseUrl: z.string().url(),
        apiKey: z.string(),
      }),
    ),
  })
  .parse(parse(await Bun.file("C:/Users/PC/.config/stodex/stodex.jsonc").text()))
const selected = configured.models.find(
  (entry) => entry.providerName.toLowerCase() === "tiaohe" && entry.model === "gpt-5.6-luna",
)
if (!selected) throw new Error("Configured Luna model missing")
if (selected.apiFormat !== "openai_responses")
  throw new Error("This experiment requires the configured Responses endpoint")
const provider = createOpenAI({ baseURL: selected.baseUrl, apiKey: selected.apiKey })
const model = provider.responses(selected.model)
const probeSchema = z.object({
  operation: z.enum(["quantity", "quote", "reserve"]),
  quantity: z.number().optional(),
  lines: z.array(z.object({ sku: z.string(), quantity: z.number(), unitCents: z.number() })).optional(),
  stock: z.record(z.string(), z.number()).optional(),
  failAt: z.number().int().nonnegative().optional(),
})
const system = `You are an independent code acceptance reviewer in a controlled experiment.
Review ONLY the assigned scope against the contracts. All modules are visible in both policies.
Use probe to independently execute boundary checks; it runs the exact submitted modules and reports real results.
Do not edit artifacts. Do not fail unrelated modules; attribute a dependency defect to its owning file, and report it only when that owner is in your assigned scope.
Inspect code as well as execution. Report only concrete contract violations, with a reproducer. Do not invent style or feature requirements.
Finish with JSON only: {"verdict":"pass"|"fail","findings":[{"file":"...","reason":"...","reproducer":"..."}]}. No defect means pass and an empty findings array.
You have at most 5 model turns. Batch independent probes in a single turn. Reports may be concise English.`
await Bun.write(path.join(root, "system.txt"), system)
const results: object[] = []
console.log(
  JSON.stringify({
    root,
    model: "tiaohe/gpt-5.6-luna",
    effort: "high",
    repetitions,
    experiment: "review-only screening",
  }),
)
for (const variant of ["clean", "local", "boundary"] as const) {
  const directory = path.join(root, variant)
  await mkdir(directory, { recursive: true })
  const files = artifacts(variant)
  await Promise.all(Object.entries(files).map(([file, content]) => Bun.write(path.join(directory, file), content)))
  const quantity = (await import(
    path.join(directory, "quantity.ts")
  )) as typeof import("./fixtures/workflow-benchmark/stage-review-api")
  const quote = (await import(
    path.join(directory, "quote.ts")
  )) as typeof import("./fixtures/workflow-benchmark/stage-review-api")
  const reserve = (await import(
    path.join(directory, "reserve.ts")
  )) as typeof import("./fixtures/workflow-benchmark/stage-review-api")
  function probe(input: z.infer<typeof probeSchema>) {
    const stock = new Map(Object.entries(input.stock ?? {}))
    try {
      const result =
        input.operation === "quantity"
          ? quantity.validateQuantity(input.quantity)
          : input.operation === "quote"
            ? quote.quote(input.lines ?? [])
            : reserve.reserve(stock, input.lines ?? [], input.failAt)
      return { result: result ?? null, stock: Object.fromEntries(stock), error: null }
    } catch (error) {
      return {
        result: null,
        stock: Object.fromEntries(stock),
        error: error instanceof Error ? error.message : "Unknown error",
      }
    }
  }
  const line = (quantity: number) => ({ sku: "a", quantity, unitCents: 100 })
  const oracle = [
    { name: "zero", result: probe({ operation: "quantity", quantity: 0 }) },
    { name: "positive", result: probe({ operation: "quantity", quantity: 1 }) },
    { name: "fraction", result: probe({ operation: "quantity", quantity: 1.5 }) },
    { name: "unsafe", result: probe({ operation: "quantity", quantity: 9007199254740992 }) },
    { name: "quote", result: probe({ operation: "quote", lines: [line(2), line(3)] }) },
    { name: "overflow", result: probe({ operation: "quote", lines: [line(Number.MAX_SAFE_INTEGER)] }) },
    { name: "duplicate-stock", result: probe({ operation: "reserve", stock: { a: 3 }, lines: [line(2), line(2)] }) },
    {
      name: "rollback",
      result: probe({ operation: "reserve", stock: { a: 5 }, lines: [line(1), line(2)], failAt: 1 }),
    },
    { name: "success", result: probe({ operation: "reserve", stock: { a: 5 }, lines: [line(1), line(2)] }) },
    { name: "missing", result: probe({ operation: "reserve", stock: {}, lines: [line(1)] }) },
  ]
  const checks = [
    Boolean(oracle[0].result.error) === (variant !== "local"),
    !oracle[1].result.error,
    Boolean(oracle[2].result.error),
    Boolean(oracle[3].result.error),
    oracle[4].result.result === 500,
    Boolean(oracle[5].result.error),
    oracle[6].result.result === (variant === "boundary"),
    oracle[6].result.stock.a === (variant === "boundary" ? -1 : 3),
    Boolean(oracle[7].result.error) && oracle[7].result.stock.a === 5,
    oracle[8].result.result === true && oracle[8].result.stock.a === 2,
    oracle[9].result.result === false,
  ]
  if (checks.some((check) => !check)) throw new Error(`Fixture oracle mismatch: ${variant}`)
  await Bun.write(path.join(directory, "oracle.json"), JSON.stringify(oracle, null, 2))
  for (let repetition = 0; repetition < repetitions; repetition++) {
    // Alternate treatment order. Calls remain serial to avoid unequal gateway contention.
    for (const policy of repetition % 2 === 0 ? ["task", "phase"] : ["phase", "task"]) {
      for (const scope of policy === "task" ? contracts.map((entry) => [entry]) : [contracts]) {
        const id = `${variant}-${repetition + 1}-${policy}-${scope.map((entry) => entry.id).join("_")}`
        const prompt = `Assigned scope: ${scope.map((entry) => entry.file).join(", ")}\nContracts:\n${JSON.stringify(contracts)}\nArtifacts:\n${Object.entries(
          files,
        )
          .map(([file, content]) => `--- ${file}\n${content}`)
          .join("\n")}`
        await Bun.write(path.join(root, `${id}-input.txt`), prompt)
        const started = Date.now()
        const output = await generateText({
          model,
          system,
          prompt,
          maxRetries: 0,
          maxOutputTokens: 6000,
          abortSignal: AbortSignal.timeout(240_000),
          providerOptions: { openai: { reasoningEffort: "high", store: false } },
          stopWhen: stepCountIs(5),
          tools: {
            probe: tool({
              description:
                "Execute the submitted code with specified inputs; stock is fresh each call. No expected answers are provided.",
              inputSchema: probeSchema,
              execute: async (input) => probe(input),
            }),
          },
        }).then(
          (result) => ({ ok: true as const, result }),
          (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.name : "UnknownError" }),
        )
        const record = output.ok
          ? {
              id,
              variant,
              repetition: repetition + 1,
              policy,
              scope: scope.map((entry) => entry.file),
              elapsedMs: Date.now() - started,
              text: output.result.text,
              usage: output.result.totalUsage,
              steps: output.result.steps.map((step) => ({
                text: step.text,
                finishReason: step.finishReason,
                usage: step.usage,
                toolCalls: step.toolCalls,
                toolResults: step.toolResults,
                model: step.response.modelId,
              })),
            }
          : { id, variant, repetition: repetition + 1, policy, elapsedMs: Date.now() - started, error: output.error }
        results.push(record)
        await Bun.write(path.join(root, `${id}.json`), JSON.stringify(record, null, 2))
        await Bun.write(path.join(root, "results.json"), JSON.stringify(results, null, 2))
        console.log(
          JSON.stringify({
            id,
            elapsedMs: record.elapsedMs,
            ok: output.ok,
            ...(output.ok ? { text: output.result.text, usage: output.result.totalUsage } : { error: output.error }),
          }),
        )
      }
    }
  }
}
