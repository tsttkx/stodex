import { z } from "zod"

const Usage = z.looseObject({ input: z.number(), output: z.number(), cost: z.number() })
const Result = z.looseObject({
  averageScore: z.number(),
  tasks: z.array(
    z.looseObject({
      averageScore: z.number(),
      averageDuration: z.number().optional(),
      averageUsage: Usage.optional(),
      model: z.string().optional(),
      agent: z.string().optional(),
      summary: z.string().optional(),
      task: z.looseObject({
        id: z.string(),
        source: z.looseObject({ repo: z.string(), from: z.string(), to: z.string() }),
        prompts: z.array(z.looseObject({ commit: z.string(), prompt: z.string() })).optional(),
      }),
      runs: z
        .array(
          z.looseObject({
            task: z.string(),
            model: z.string(),
            agent: z.string(),
            score: z.looseObject({ final: z.number(), base: z.number(), penalty: z.number() }),
            scoreDetails: z.array(
              z.looseObject({
                criterion: z.string(),
                weight: z.number(),
                average: z.number(),
                variance: z.number().optional(),
                judges: z
                  .array(z.looseObject({ score: z.number(), rationale: z.string(), judge: z.string() }))
                  .optional(),
              }),
            ),
            usage: Usage.optional(),
            duration: z.number().optional(),
          }),
        )
        .optional(),
    }),
  ),
})

export type BenchmarkTask = z.infer<typeof Result>["tasks"][number]

export function parseBenchmark(input: string) {
  try {
    const parsed = Result.safeParse(JSON.parse(input))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}
