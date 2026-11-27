import type { Reporter, TestCase, TestResult, TestStep } from "@playwright/test/reporter"
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"

// Capture the driver and verification steps separately. A click returning does not mean the file has been saved.
export default class WorkbenchTimingReporter implements Reporter {
  private readonly directory = process.env.STODEX_TIMING_REPORT ?? "test-results/workbench-timings"
  private readonly cases: { file: string; name: string; status: string; durationMs: number; retry: number }[] = []
  private readonly steps: string[][] = []

  onBegin() {
    mkdirSync(this.directory, { recursive: true })
    writeFileSync(join(this.directory, "steps.csv"), "\uFEFF测试文件,场景,重试次数,开始时间 UTC,步骤类型,动作或检查,耗时 ms,步骤结果,位置\r\n")
  }

  onStepEnd(test: TestCase, result: TestResult, step: TestStep) {
    if (!["pw:api", "expect", "test.step"].includes(step.category)) return
    this.steps.push([
      basename(test.location.file), test.title, String(result.retry), step.startTime.toISOString(),
      step.category, step.title, String(step.duration), step.error ? "failed" : "ok",
      step.location ? basename(step.location.file) + ":" + step.location.line : "",
    ])
  }

  onTestEnd(test: TestCase, result: TestResult) {
    this.cases.push({
      file: basename(test.location.file), name: test.title, status: result.status,
      durationMs: result.duration, retry: result.retry,
    })
    const csv = this.steps.splice(0).map(row => row.map(value => '"' + value.replaceAll('"', '""') + '"').join(",")).join("\r\n")
    if (csv) appendFileSync(join(this.directory, "steps.csv"), csv + "\r\n")
    writeFileSync(join(this.directory, "scenarios.json"), JSON.stringify(this.cases, null, 2))
  }
}
