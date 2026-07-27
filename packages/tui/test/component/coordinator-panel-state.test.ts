import { describe, expect, test } from "bun:test"
import {
  blockedAction,
  blockedAnnotation,
  clarificationFeedback,
  retryFeedback,
} from "../../src/component/coordinator-panel-state"

describe("coordinator panel state", () => {
  test("does not claim invalid_spec was thawed when clarification only records context", () => {
    const task = { id: "t-010", status: "blocked", blockedCode: "invalid_spec" as const }

    expect(clarificationFeedback(task, { ok: true, status: "blocked" })).toEqual({
      message: "t-010 已记录说明；规格越界需 Architect 修订任务图后才能继续",
      variant: "warning",
    })
    expect(blockedAnnotation(task)).toBe("规格越界 · 点击处理")
    expect(blockedAction(task)).toBe("repair_spec")
  })

  test("keeps the successful thaw message for ordinary blocked tasks", () => {
    const task = { id: "t-001", status: "blocked" }

    expect(clarificationFeedback(task, { ok: true, status: "waiting" })).toEqual({
      message: "t-001 已解冻",
      variant: "success",
    })
    expect(blockedAnnotation(task)).toBe("待补充信息 · 点击处理")
    expect(blockedAction(task)).toBe("clarify")
  })

  test.each([
    ["needs_input", "待补充信息 · 点击处理", "clarify"],
    ["infrastructure", "运行环境异常 · 点击重试", "retry"],
    ["production_failed", "生产失败 · 点击重试", "retry"],
    ["missing_output", "缺产物 · 点击重试", "retry"],
    ["unchanged_output", "产物未更新 · 点击重试", "retry"],
    ["missing_evidence", "缺验证记录 · 点击重试", "retry"],
    ["review_failed", "审查失败 · 点击重试", "retry"],
    ["dependency_cancelled", "依赖已取消 · 查看原因", "inspect"],
  ] as const)("maps %s to its real recovery action", (blockedCode, annotation, action) => {
    const task = { id: "t-002", status: "blocked", blockedCode }
    expect(blockedAnnotation(task)).toBe(annotation)
    expect(blockedAction(task)).toBe(action)
  })

  test("reports a manual retry as a new queue admission", () => {
    const task = { id: "t-004", status: "blocked", blockedCode: "missing_output" }
    expect(retryFeedback(task, { ok: true, status: "waiting" })).toEqual({
      message: "t-004 已重新排队",
      variant: "success",
    })
  })
})
