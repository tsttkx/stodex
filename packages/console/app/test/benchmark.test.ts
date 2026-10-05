import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test"
import { sqlite, database } from "../../core/test/fixture/benchmark"
const queries = new Map<string, (...args: string[]) => Promise<unknown>>()
let submit: typeof import("../src/routes/bench/submission").POST
const result = {
  averageScore: 0.5,
  tasks: [
    {
      averageScore: 0.5,
      averageDuration: 0,
      averageUsage: { input: 0, output: 0, cost: 0 },
      task: { id: "constructor", source: { repo: "fixture/repo", from: "abc", to: "def" } },
      runs: [
        {
          task: "constructor",
          model: "fixture",
          agent: "fixture",
          score: { final: 0.5, base: 1, penalty: 0.5 },
          scoreDetails: [],
        },
      ],
      extra: "preserve raw result",
    },
  ],
}

beforeAll(async () => {
  await mock.module("@opencode-ai/console-resource", () => ({
    Resource: { Database: { host: "unused.invalid", username: "fixture", password: "fixture" } },
  }))
  await mock.module("drizzle-orm/planetscale-serverless", () => ({ drizzle: () => database }))
  await mock.module("@solidjs/router", () => ({
    query: (callback: (...args: string[]) => Promise<unknown>, name: string) => {
      queries.set(name, callback)
      return callback
    },
    A: () => null,
    createAsync: () => undefined,
    useParams: () => ({}),
    useLocation: () => ({}),
  }))
  submit = (await import("../src/routes/bench/submission")).POST
  await import("../src/routes/bench/index")
  await import("../src/routes/bench/[id]")
})
beforeEach(() => sqlite.exec("DELETE FROM benchmark"))
afterAll(() => {
  sqlite.close()
  mock.restore()
})

function request(body: unknown, raw = false) {
  return submit({
    request: new Request("https://console.example.test/bench/submission", {
      method: "POST",
      body: raw ? String(body) : JSON.stringify(body),
    }),
  } as Parameters<typeof submit>[0])
}

test("valid results can be submitted, listed and inspected without losing raw fields", async () => {
  expect((await request({ model: "fixture", agent: "fixture", result: JSON.stringify(result) })).status).toBe(200)
  const rows = (await queries.get("benchmarks.list")!()) as {
    id: string
    taskScores: { id: string; score: number }[]
  }[]
  expect(rows).toHaveLength(1)
  expect(rows[0].taskScores).toEqual([{ id: "constructor", score: 0.5 }])
  expect(JSON.parse((await queries.get("benchmark.task.detail")!(rows[0].id, "constructor")) as string)).toEqual(
    result.tasks[0],
  )
})

test.each([
  null,
  { model: {}, agent: "fixture", result: JSON.stringify(result) },
  { model: " ", agent: "fixture", result: JSON.stringify(result) },
  { model: "x".repeat(65), agent: "fixture", result: JSON.stringify(result) },
  ...[
    "garbage",
    "null",
    "{}",
    '{"averageScore":"bad","tasks":[]}',
    JSON.stringify({ ...result, tasks: [{ averageScore: 1, task: { id: "one" } }] }),
    JSON.stringify({ ...result, tasks: [{ ...result.tasks[0], runs: [{ score: { final: "bad" } }] }] }),
  ].map((result) => ({ model: "fixture", agent: "fixture", result })),
])("invalid submission %j never reaches durable storage", async (body) => {
  const response = await request(body)
  expect(response.status).toBe(400)
  expect(sqlite.query("SELECT count(*) AS count FROM benchmark").get()).toEqual({ count: 0 })
})

test("malformed request JSON returns a validation response", async () => {
  expect((await request("{", true)).status).toBe(400)
})

test.each(["garbage", "null", "{}", '{"averageScore":1,"tasks":null}'])(
  "historical invalid result %s does not break other records",
  async (invalid) => {
    sqlite
      .query("INSERT INTO benchmark (id, model, agent, result) VALUES (?, ?, ?, ?)")
      .run("bad", "fixture", "fixture", invalid)
    sqlite
      .query("INSERT INTO benchmark (id, model, agent, result) VALUES (?, ?, ?, ?)")
      .run("good", "fixture", "fixture", JSON.stringify(result))
    expect(await queries.get("benchmarks.list")!()).toMatchObject([{ id: "good", averageScore: 0.5 }])
    expect(await queries.get("benchmark.task.detail")!("bad", "constructor")).toBeNull()
  },
)

test("task IDs that match object prototype properties remain ordinary scores", async () => {
  await request({
    model: "fixture",
    agent: "fixture",
    result: JSON.stringify({
      ...result,
      tasks: ["__proto__", "constructor", "toString"].map((id) => ({
        ...result.tasks[0],
        task: { ...result.tasks[0].task, id },
      })),
    }),
  })
  const rows = (await queries.get("benchmarks.list")!()) as { taskScores: { id: string; score: number }[] }[]
  expect(rows[0].taskScores.map((score) => score.id).sort()).toEqual(["__proto__", "constructor", "toString"].sort())
})
