import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { aggregateInsightsData, generateNarrativeInsights } from "../../tui/src-ink/claude-insights"
import { generateInsightsHtmlReport } from "../../tui/src-ink/claude-insights-report"

test("Insights report controls and model output safety in Chromium", async () => {
  const directory = await mkdtemp(join(tmpdir(), "stodex-insights-browser-"))
  try {
    const data = aggregateInsightsData([])
    const insights = await generateNarrativeInsights(data, new Map(), async () => JSON.stringify({
      areas: [{ name: "Review", description: "Parser", session_count: '<img src=x onerror="document.body.dataset.injected=1">' }],
      claude_md_additions: [{ addition: "Run tests", why: "Verify changes" }, { addition: "Check types", why: "Verify contracts" }],
    }))
    await Bun.write(join(directory, "empty.html"), generateInsightsHtmlReport(data, {}))
    await Bun.write(join(directory, "report.html"), generateInsightsHtmlReport({ ...data, message_hours: [6.75] }, insights))
    const child = Bun.spawn(["node", fileURLToPath(new URL("./insights-browser.ts", import.meta.url)), directory], { stdout: "pipe", stderr: "pipe", windowsHide: true })
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    expect({ code, stderr: code ? stderr : "", stdout: code ? stdout : "" }).toEqual({ code: 0, stderr: "", stdout: "" })
    expect(stdout).toContain("pass 2")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 60_000)
