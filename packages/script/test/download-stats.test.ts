import { expect, test } from "bun:test"
import path from "node:path"

for (const scenario of [
  "valid",
  "new-year",
  "http-error",
  "network-error",
  "missing-downloads",
  "negative",
  "fractional",
  "string",
  "late-error",
  "overflow",
]) {
  test(`download stats preserve data and use bounded complete dates: ${scenario}`, async () => {
    const source = await Bun.file(path.resolve(import.meta.dir, "../../../script/stats.ts")).text()
    const body = new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(source)
    const ranges: Array<{ start: string; end: string }> = []
    const writes: Array<{ file: string; text: string }> = []
    const events: Array<{ properties: { count: number; source: string } }> = []
    const commands: string[][] = []
    const now = Date.UTC(2024, scenario === "new-year" ? 0 : 2, 1, 12)
    class Clock extends Date {
      constructor(value: number | string = now) {
        super(value)
      }
      static override now() {
        return now
      }
    }
    const fetch = async (input: string, init?: RequestInit) => {
      const url = new URL(input)
      if (url.hostname === "api.github.com") return Response.json([])
      if (url.hostname === "us.i.posthog.com") {
        events.push(JSON.parse(String(init?.body)))
        return Response.json({})
      }
      const match = url.pathname.match(/^\/downloads\/range\/(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2})\/opencode-ai$/)
      if (url.hostname !== "api.npmjs.org" || !match) throw new Error(`Unexpected request: ${input}`)
      const start = match[1]!
      const end = match[2]!
      ranges.push({ start, end })
      if (Date.parse(end) - Date.parse(start) > 548 * 86_400_000)
        return new Response("range exceeds 18 months", { status: 400 })
      if (scenario === "http-error" || (scenario === "late-error" && ranges.length === 2))
        return new Response("fixture API failure", { status: 503 })
      if (scenario === "network-error") throw new Error("fixture disconnected")
      if (scenario === "missing-downloads") return Response.json({ start, end, package: "opencode-ai" })
      const downloads =
        scenario === "overflow"
          ? Number.MAX_SAFE_INTEGER
          : scenario === "negative"
            ? -1
            : scenario === "fractional"
              ? 1.5
              : scenario === "string"
                ? "100"
                : 100
      return Response.json({ start, end, package: "opencode-ai", downloads: [{ downloads, day: end }] })
    }
    // Execute the whole real script with local data and inert I/O. Never write the
    // workspace STATS.md, launch a formatter, call GitHub/npm, or send analytics.
    const run = new Function("fetch", "Bun", "Date", "process", "console", `return (async () => {${body}})()`)
    const error = await run(
      fetch,
      {
        file: () => ({ text: async () => "# Download Stats\n\n| Date | GitHub Downloads | npm Downloads | Total |\n" }),
        write: async (file: string, text: string) => {
          writes.push({ file, text })
          return text.length
        },
        spawn: (args: string[]) => {
          commands.push(args)
          return { exited: Promise.resolve(0) }
        },
      },
      Clock,
      { env: { POSTHOG_KEY: "fixture-only" } },
      { log() {}, warn() {} },
    ).then(
      () => undefined,
      (error: unknown) => error,
    )
    if (scenario !== "valid" && scenario !== "new-year") {
      expect(error).toBeInstanceOf(Error)
      expect(writes).toEqual([])
      expect(events).toEqual([])
      expect(commands).toEqual([])
      return
    }
    expect(error).toBeUndefined()
    expect(ranges).toEqual([
      { start: "2020-01-01", end: "2020-12-31" },
      { start: "2021-01-01", end: "2021-12-31" },
      { start: "2022-01-01", end: "2022-12-31" },
      { start: "2023-01-01", end: "2023-12-31" },
      ...(scenario === "new-year" ? [] : [{ start: "2024-01-01", end: "2024-02-29" }]),
    ])
    expect(writes).toHaveLength(1)
    expect(writes[0]?.text).toContain(scenario === "new-year" ? "400" : "500")
    expect(events.map((event) => event.properties)).toEqual([
      { count: 0, source: "github" },
      { count: scenario === "new-year" ? 400 : 500, source: "npm" },
    ])
    expect(commands).toEqual([["bunx", "prettier", "--write", "STATS.md"]])
  })
}
