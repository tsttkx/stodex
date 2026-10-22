import { expect, test } from "bun:test"
import { formatWorkflowNotification } from "./workflow-notification-format"

test("large blueprints become phase summaries without changing stored source text", () => {
  const tasks = Array.from({ length: 81 }, (_, i) => `t-${i}: Task ${i}（阶段 ${i < 27 ? 1 : 2}）`).join("；")
  const source = `蓝图已发布：exam3，修订 1，81 个任务。\n范围：五道题\n阶段：1. Research；2. Production\n任务：${tasks}\n执行状态：paused。`
  const result = formatWorkflowNotification(source)
  expect(result).toContain("| 1. Research | 27 |")
  expect(result).toContain("| 2. Production | 54 |")
  expect(result).toContain("执行状态：paused。")
  expect(result).toContain("`/workflow`")
  expect(result).not.toContain("Task 80")
  expect(source).toContain("Task 80")
})
test("unknown phase references are not silently omitted", () => {
  const source = "蓝图已发布：example\n阶段：1. Research\n任务：t-001: Task（阶段 2）"
  expect(formatWorkflowNotification(source)).toBe(source)
})
test("Markdown stays intact and plain-text questions get readable paragraphs", () => {
  expect(formatWorkflowNotification("- C:\\Users\\PC\\AppData\\Local\\Temp\\*")).toBe(
    "- `C:\\Users\\PC\\AppData\\Local\\Temp\\*`",
  )
  expect(formatWorkflowNotification("| A | B |\n| --- | --- |\n| 1 | 2 |")).toBe("| A | B |\n| --- | --- |\n| 1 | 2 |")
  expect(formatWorkflowNotification("工作流状态：paused\n- 问题一\n- 问题二\n答复：确认")).toBe(
    "工作流状态：paused\n\n- 问题一\n- 问题二\n\n答复：确认",
  )
})
