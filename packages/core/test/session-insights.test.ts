import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { generateInsightsUsageReport } from "../src/session/insights"
import { generateInsightsHtmlReport } from "../src/session/insights-report"
import { tmpdir } from "./fixture/tmpdir"

test("shared insights retains the CLI default report and exact report template", async () => {
  await using directory = await tmpdir()
  const questions: { prompt: string; limit: number }[] = []
  const result = await generateInsightsUsageReport({
    sessions: [],
    dataDirectory: directory.path,
    query: async (prompt, limit) => {
      questions.push({ prompt, limit })
      return "{}"
    },
  })
  expect(result.htmlPath).toBe(path.join(directory.path, "report.html"))
  expect(await readFile(result.htmlPath, "utf8")).toBe(generateInsightsHtmlReport(result.data, result.insights))
  expect(questions).toHaveLength(8)
  expect(questions.every((question) => question.limit === 8192)).toBe(true)
  expect(result.data.total_sessions_scanned).toBe(0)
})

test("Web report output isolation reuses analysis without overwriting the CLI report", async () => {
  await using directory = await tmpdir()
  await writeFile(path.join(directory.path, "report.html"), "existing CLI report")
  await mkdir(path.join(directory.path, "web-reports"))
  const reportPath = path.join(directory.path, "web-reports", "session-report.html")
  const result = await generateInsightsUsageReport({
    sessions: [],
    dataDirectory: directory.path,
    reportPath,
    query: async () => "{}",
  })
  expect(result.htmlPath).toBe(reportPath)
  expect(await readFile(reportPath, "utf8")).toBe(generateInsightsHtmlReport(result.data, result.insights))
  expect(await readFile(path.join(directory.path, "report.html"), "utf8")).toBe("existing CLI report")
})
