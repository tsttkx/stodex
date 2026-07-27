import { describe, expect, test } from "bun:test"
import { blockedAnnotation, clarificationFeedback } from "../../src/component/coordinator-panel-state"

describe("coordinator panel state", () => {
  test("does not claim invalid_spec was thawed when clarification only records context", () => {
    const task = { id: "t-010", status: "blocked", blockedCode: "invalid_spec" as const }

    expect(clarificationFeedback(task, { ok: true, status: "blocked" })).toEqual({
      message: "t-010 已记录说明；规格越界需 Architect 修订任务图后才能继续",
      variant: "warning",
    })
    expect(blockedAnnotation(task)).toBe("规格越界 · 点击补充说明")
  })

  test("keeps the successful thaw message for ordinary blocked tasks", () => {
    const task = { id: "t-001", status: "blocked" }

    expect(clarificationFeedback(task, { ok: true, status: "waiting" })).toEqual({
      message: "t-001 已解冻",
      variant: "success",
    })
    expect(blockedAnnotation(task)).toBe("待澄清 · 点击澄清")
  })
})
