import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

const source = path.resolve(import.meta.dir, "../../../script/github/close-issues.ts")
const issue = (number: number) => ({
  number,
  updated_at: "2000-01-01T00:00:00Z",
  author_association: "NONE",
  user: { login: "contributor" },
})

for (const scenario of [
  {
    name: "closes every stale issue across a shrinking paginated result",
    issues: Array.from({ length: 225 }, (_, index) => issue(index + 1)),
    expected: Array.from({ length: 225 }, (_, index) => index + 1),
  },
  {
    name: "leaves pull requests open",
    issues: [
      { ...issue(1), pull_request: { url: "https://api.github.com/repos/anomalyco/opencode/pulls/1" } },
      issue(2),
    ],
    expected: [2],
  },
  {
    name: "passes exempt pages, preserves team and bot issues, and stops at fresh issues",
    issues: [
      ...Array.from({ length: 100 }, (_, index) => ({ ...issue(index + 1), author_association: "MEMBER" })),
      { ...issue(101), author_association: "OWNER" },
      { ...issue(102), user: { login: "Fixture-Maintainer" } },
      { ...issue(103), user: { login: "opencode-agent[bot]" } },
      { ...issue(104), user: null },
      issue(105),
      { ...issue(106), updated_at: "2999-01-01T00:00:00Z" },
    ],
    expected: [104, 105],
  },
  { name: "handles an empty repository", issues: [], expected: [] },
]) {
  test(scenario.name, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "stodex-close-issues-"))
    try {
      await Bun.write(path.join(root, "script/github/close-issues.ts"), Bun.file(source))
      await Bun.write(path.join(root, ".github/TEAM_MEMBERS"), "fixture-maintainer\n")
      await Bun.write(path.join(root, "issues.json"), JSON.stringify(scenario.issues))
      // The CLI owns its fetch calls. A child-only interceptor prevents real GitHub writes
      // while running the unmodified entrypoint against a mutable paginated response.
      await Bun.write(
        path.join(root, "network.ts"),
        `import { writeFileSync } from "node:fs"
const issues = await Bun.file("issues.json").json()
const actions = []
const closed = new Set()
process.on("exit", () => writeFileSync("actions.json", JSON.stringify(actions)))
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(String(input))
  if (url.origin !== "https://api.github.com") throw new Error("Unexpected network origin")
  const method = options.method ?? "GET"
  if (method === "GET" && url.pathname === "/repos/anomalyco/opencode/issues") {
    const page = Number(url.searchParams.get("page"))
    const size = Number(url.searchParams.get("per_page"))
    return Response.json(issues.filter(issue => !closed.has(issue.number)).slice((page - 1) * size, page * size))
  }
  const match = url.pathname.match(/^\\/repos\\/anomalyco\\/opencode\\/issues\\/(\\d+)(\\/comments)?$/)
  if (!match || !["POST", "PATCH"].includes(method)) throw new Error("Unexpected GitHub request")
  const number = Number(match[1])
  const body = JSON.parse(options.body)
  actions.push({ method, number, body })
  if (method === "PATCH") closed.add(number)
  return Response.json({})
}
await Bun.write("actions.json", "[]")
`,
      )
      const child = Bun.spawn(
        [
          process.execPath,
          "--preload",
          path.join(root, "network.ts"),
          path.join(root, "script/github/close-issues.ts"),
        ],
        {
          cwd: root,
          env: { ...process.env, GITHUB_TOKEN: "fixture-token", RECORD: "false" },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect({ code, stderr }, stdout).toEqual({ code: 0, stderr: "" })
      const actions = (await Bun.file(path.join(root, "actions.json")).json()) as {
        method: string
        number: number
        body: Record<string, unknown>
      }[]
      expect(actions.filter((action) => action.method === "PATCH").map((action) => action.number)).toEqual(
        scenario.expected,
      )
      expect(actions.filter((action) => action.method === "POST").map((action) => action.number)).toEqual(
        scenario.expected,
      )
      expect(
        actions
          .filter((action) => action.method === "PATCH")
          .every((action) => action.body.state === "closed" && action.body.state_reason === "not_planned"),
      ).toBe(true)
    } finally {
      if (path.dirname(root) !== path.resolve(tmpdir()) || !path.basename(root).startsWith("stodex-close-issues-"))
        throw new Error(`Unexpected fixture path: ${root}`)
      await rm(root, { recursive: true, force: true })
    }
  })
}
