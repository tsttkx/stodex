import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

async function runTool(input: {
  tool: "github-pr-search" | "github-triage"
  args: Record<string, unknown>
  total?: number
  issue?: string
  token?: string
}) {
  const root = await mkdtemp(path.join(tmpdir(), "stodex-github-tools-"))
  try {
    const source = pathToFileURL(path.resolve(import.meta.dir, `../../../.opencode/tool/${input.tool}.ts`)).href
    // Execute the real tool in a child whose only network function is this fixture.
    // It must never submit assignments or queries to a real GitHub account.
    await Bun.write(path.join(root, "input.json"), JSON.stringify(input))
    await Bun.write(
      path.join(root, "run.ts"),
      `
const input = await Bun.file("input.json").json()
const requests = []
globalThis.fetch = async (value, options = {}) => {
  const url = new URL(String(value))
  if (url.origin !== "https://api.github.com") throw new Error("Unexpected network origin")
  requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), method: options.method ?? "GET", body: options.body })
  if (url.pathname === "/search/issues") {
    const size = Number(url.searchParams.get("per_page"))
    const page = Number(url.searchParams.get("page"))
    if (!Number.isInteger(size) || size < 1 || size > 100 || !Number.isInteger(page) || page < 1 || size * (page - 1) >= 1000) {
      return new Response("Invalid search page", { status: 422 })
    }
    return Response.json({ total_count: input.total, items: Array.from({ length: Math.min(input.total, 1000) }, (_, i) => ({ title: "PR " + (i + 1), html_url: "https://example.com/pull/" + (i + 1) })).slice((page - 1) * size, page * size) })
  }
  if (url.pathname.endsWith("/assignees") && options.method === "POST") return Response.json({})
  throw new Error("Unexpected request")
}
const definition = (await import(${JSON.stringify(source)})).default
try {
  const args = Object.fromEntries(Object.entries(definition.args).map(([key, schema]) => [key, schema.parse(input.args[key])]))
  const output = await definition.execute(args, {})
  console.log(JSON.stringify({ output, requests }))
} catch (error) {
  console.log(JSON.stringify({ error: String(error), requests }))
}
`,
    )
    const child = Bun.spawn([process.execPath, path.join(root, "run.ts")], {
      cwd: root,
      env: {
        ...process.env,
        GITHUB_TOKEN: input.token ?? "fixture-token",
        ISSUE_NUMBER: input.issue ?? "",
        RECORD: "false",
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ code, stderr }, stdout).toEqual({ code: 0, stderr: "" })
    return JSON.parse(stdout) as {
      output?: string
      error?: string
      requests: { path: string; query: Record<string, string>; method: string; body?: string }[]
    }
  } finally {
    if (path.dirname(root) !== path.resolve(tmpdir()) || !path.basename(root).startsWith("stodex-github-tools-"))
      throw new Error(`Unexpected fixture path: ${root}`)
    await rm(root, { recursive: true, force: true })
  }
}

for (const scenario of [
  { total: 18, offset: 0, limit: 10 },
  { total: 18, offset: 3, limit: 5 },
  { total: 500, offset: 95, limit: 20 },
  { total: 500, offset: 200, limit: 100 },
  { total: 1500, offset: 999, limit: 20 },
  { total: 18, offset: 30, limit: 10 },
  { total: 0, offset: 0, limit: 10 },
]) {
  test(`PR search returns the requested slice ${JSON.stringify(scenario)}`, async () => {
    const result = await runTool({
      tool: "github-pr-search",
      args: { query: "test fix", ...scenario },
      total: scenario.total,
    })
    expect(result.error).toBeUndefined()
    expect(
      [...result.output!.matchAll(/https:\/\/example.com\/pull\/(\d+)/g)].map((match) => Number(match[1])),
    ).toEqual(
      Array.from(
        { length: Math.max(0, Math.min(scenario.limit, scenario.total - scenario.offset, 1000 - scenario.offset)) },
        (_, i) => scenario.offset + i + 1,
      ),
    )
    expect(result.requests.length).toBeLessThanOrEqual(2)
    expect(
      result.requests.every(
        (request) =>
          request.method === "GET" && request.query.q === "test fix repo:anomalyco/opencode type:pr state:open",
      ),
    ).toBe(true)
  })
}

for (const args of [
  { limit: 0 },
  { limit: -1 },
  { limit: 101 },
  { limit: 1.5 },
  { offset: -1 },
  { offset: 0.5 },
  { offset: 1000 },
]) {
  test(`PR search rejects invalid pagination before making requests ${JSON.stringify(args)}`, async () => {
    const result = await runTool({ tool: "github-pr-search", args: { query: "test", ...args }, total: 2000 })
    expect(result.error).toBeString()
    expect(result.requests).toEqual([])
  })
}

for (const issue of ["", "0", "-3", "12junk", "1.5", "9007199254740993"]) {
  test(`triage rejects invalid issue numbers before assigning: ${JSON.stringify(issue)}`, async () => {
    const result = await runTool({ tool: "github-triage", args: { team: "tui" }, issue })
    expect(result.error).toBeString()
    expect(result.requests).toEqual([])
  })
}

test("triage requires a token before assigning", async () => {
  const result = await runTool({ tool: "github-triage", args: { team: "tui" }, issue: "12", token: "" })
  expect(result.error).toBeString()
  expect(result.requests).toEqual([])
})

test("triage assigns the exact issue to a configured team member", async () => {
  const result = await runTool({ tool: "github-triage", args: { team: "tui" }, issue: "12" })
  expect(result.error).toBeUndefined()
  expect(result.requests).toHaveLength(1)
  expect(result.requests[0]).toMatchObject({ method: "POST", path: "/repos/anomalyco/opencode/issues/12/assignees" })
  expect(["kommander", "simonklee"]).toContain(JSON.parse(result.requests[0]!.body!).assignees[0])
})
