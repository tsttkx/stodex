import { beforeAll, expect, mock, test } from "bun:test"
import { Effect } from "effect"
import type { ModelStatMetric } from "./model"

let home: typeof import("./home")
let model: typeof import("./model")
let dailyRows: Record<string, unknown>[] = []
let providerRows: Record<string, unknown>[] = []

beforeAll(async () => {
  mock.module("@planetscale/database", () => ({
    Client: class {
      async execute(query: string) {
        if (query.includes("from model_stat")) return { rows: dailyRows }
        if (query.includes("from provider_stat")) return { rows: providerRows }
        if (query.includes("from geo_stat")) return { rows: [] }
        throw new Error(`Unexpected stats query: ${query}`)
      }
    },
  }))
  mock.module("sst/resource", () => ({
    Resource: {
      App: { stage: "test" },
      StatsDatabase: { url: "mysql://fixture:fixture@localhost/unused" },
      StatsSyncConfig: { dataset: "fixture" },
      InferenceEvent: {
        catalog: "fixture",
        database: "fixture",
        table: "fixture",
        workgroup: "fixture",
        region: "fixture",
      },
    },
  }))
  home = await import("./home")
  model = await import("./model")
})

function row(provider: string, name: string, tokens: number): ModelStatMetric {
  return {
    periodKey: "2026-09-16",
    updatedAt: new Date("2026-09-17T00:00:00Z"),
    tier: "Go",
    provider,
    model: name,
    sessions: 1,
    uniqueUsers: 1,
    inputTokens: tokens,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    totalTokens: tokens,
    inputCostMicrocents: tokens,
    outputCostMicrocents: 0,
    totalCostMicrocents: tokens,
  }
}

function compare(rows: ModelStatMetric[], first: [string, string], second: [string, string]) {
  return Effect.runPromise(
    home.getStatsModelComparisonData(...first, ...second).pipe(
      Effect.provideService(
        model.ModelStatRepo,
        model.ModelStatRepo.of({
          listDaily: () => Effect.succeed(rows),
          upsert: () => Effect.void,
          deleteRetiredDimensions: () => Effect.void,
        }),
      ),
    ),
  )
}

test("model comparison keeps providers distinct for the same model name", async () => {
  const data = await compare(
    [row("provider-a", "shared", 100), row("provider-b", "shared", 400)],
    ["provider-a", "shared"],
    ["provider-b", "shared"],
  )
  expect(data.models[0]).toMatchObject({ provider: "provider-a", totals: { tokens: 100 } })
  expect(data.models[1]).toMatchObject({ provider: "provider-b", totals: { tokens: 400 } })
})

test("model names matching object prototype keys retain their rank and totals", async () => {
  const data = await compare(
    [row("custom", "__proto__", 100), row("custom", "constructor", 400)],
    ["custom", "__proto__"],
    ["custom", "constructor"],
  )
  expect(data.models[0]).toMatchObject({ model: "__proto__", rank: 2, totals: { tokens: 100 } })
  expect(data.models[1]).toMatchObject({ model: "constructor", rank: 1, totals: { tokens: 400 } })
})

test("unknown providers named after prototype properties have text labels", async () => {
  const data = await compare([row("constructor", "shared", 100)], ["constructor", "shared"], ["missing", "shared"])
  expect(data.models[0]).toMatchObject({ provider: "constructor", author: "Constructor", totals: { tokens: 100 } })
  expect(data.models[1]).toBeNull()
})

test("provider aliases retain their matching statistics", async () => {
  const data = await compare(
    [row("moonshotai", "shared", 100), row("other", "shared", 400)],
    ["moonshot", "shared"],
    ["other", "shared"],
  )
  expect(data.models[0]).toMatchObject({
    provider: "moonshotai",
    author: "Moonshot",
    tokenShare: 20,
    totals: { tokens: 100 },
  })
  expect(data.models[1]).toMatchObject({ provider: "other", tokenShare: 80, totals: { tokens: 400 } })
})

test("market buckets preserve historical UTC dates across years", async () => {
  providerRows = ["2023-12-31", "2024-01-01"].map((period_key) => ({
    period_key, updated_at: "2024-01-02T00:00:00Z", tier: "Go", provider: "custom", total_tokens: 1_000,
  }))
  dailyRows = []
  try {
    const data = await Effect.runPromise(home.getStatsHomeData())
    expect(data.market["1W"].map((day) => ({ date: day.date, start: day.start, end: day.end }))).toEqual([
      { date: "DEC 31", start: Date.UTC(2023, 11, 31), end: Date.UTC(2024, 0, 1) },
      { date: "JAN 1", start: Date.UTC(2024, 0, 1), end: Date.UTC(2024, 0, 2) },
    ])
    expect(data.market["1D"][0]?.start).toBe(Date.UTC(2024, 0, 1))
  } finally {
    providerRows = []
  }
})

test("model comparison handles a large daily history", async () => {
  const sample = row("custom", "shared", 1)
  const data = await compare(
    Array.from({ length: 1_000_000 }, () => sample),
    ["custom", "shared"],
    ["missing", "shared"],
  )
  expect(data.models[0]).toMatchObject({ provider: "custom", totals: { tokens: 1_000_000 } })
  expect(data.models[1]).toBeNull()
}, 10_000)

test("model and lab usage retain period dates when historical data is refreshed later", async () => {
  dailyRows = ["2023-12-31", "2024-01-01"].map((period_key) => ({
    period_key, updated_at: "2026-10-01T00:00:00Z", tier: "Go", provider: "custom", model: "shared", total_tokens: 1_000,
  }))
  try {
    for (const data of [
      await Effect.runPromise(home.getStatsLabData("custom")),
      await Effect.runPromise(home.getStatsModelData("shared", "custom")),
    ]) {
      expect(data?.updatedAt).toBe("2026-10-01T00:00:00.000Z")
      expect(data?.usage.map((point) => point.start)).toEqual([Date.UTC(2023, 11, 31), Date.UTC(2024, 0, 1)])
    }
  } finally {
    dailyRows = []
  }
})

test("home leaderboard follows the selected time range", async () => {
  dailyRows = [
    { period_key: "2026-09-10", model: "older", total_tokens: 10_000_000_000 },
    { period_key: "2026-09-16", model: "recent", total_tokens: 2_000_000_000 },
  ].map((item) => ({ ...item, updated_at: "2026-09-17T00:00:00Z", tier: "Go", provider: "custom" }))
  const data = await Effect.runPromise(home.getStatsHomeData())
  expect(data.leaderboard.Go["1D"].map((item) => item.model)).toEqual(["recent"])
  expect(data.leaderboard.Go["1W"].map((item) => item.model)).toEqual(["older", "recent"])
  expect(data.leaderboard.Go["1D"][0].tokens).toBe(2)
  expect(data.leaderboard.Go["1W"][0].tokens).toBe(10)
})

test("home and provider pages handle a large daily history", async () => {
  const sample = {
    period_key: "2026-09-16", updated_at: "2026-09-17T00:00:00Z", tier: "Go",
    provider: "custom", model: "shared", sessions: 1, total_tokens: 1_000,
  }
  dailyRows = Array.from({ length: 1_000_000 }, () => sample)
  try {
    const overview = await Effect.runPromise(home.getStatsHomeData())
    expect(overview.updatedAt).toBe("2026-09-17T00:00:00.000Z")
    expect(overview.leaderboard.Go["1D"][0]).toMatchObject({ model: "shared", tokens: 1 })
    const provider = await Effect.runPromise(home.getStatsLabData("custom"))
    expect(provider).toMatchObject({
      provider: "custom", updatedAt: "2026-09-17T00:00:00.000Z",
      totals: { sessions: 1_000_000, tokens: 1_000_000_000, models: 1 },
    })
  } finally {
    dailyRows = []
  }
}, 60_000)
