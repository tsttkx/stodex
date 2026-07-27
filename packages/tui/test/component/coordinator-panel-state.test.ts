import { describe, expect, test } from "bun:test"
import { blockedAnnotation } from "../../src/component/coordinator-panel-state"

describe("coordinator panel state", () => {
  test("keeps the pipeline panel strictly read-only", async () => {
    const source = await Bun.file(new URL("../../src/component/coordinator-panel.tsx", import.meta.url)).text()

    expect(source).not.toContain("onMouse")
    expect(source).not.toContain("onClick")
    expect(source).not.toContain("DialogPrompt")
    expect(source).not.toContain("DialogConfirm")
    expect(source).not.toContain("DialogAlert")
    expect(source).not.toContain("coordinator.control")
  })

  test("labels invalid specs as an Architect responsibility", () => {
    const task = { id: "t-010", status: "blocked", blockedCode: "invalid_spec" as const }

    expect(blockedAnnotation(task)).toBe("等待 Architect 修订")
  })

  test("labels missing input as a Main responsibility", () => {
    const task = { id: "t-001", status: "blocked" }

    expect(blockedAnnotation(task)).toBe("等待 Main 提问")
  })

  test.each([
    ["needs_input", "等待 Main 提问"],
    ["infrastructure", "运行环境异常"],
    ["production_failed", "生产失败"],
    ["missing_output", "缺产物"],
    ["unchanged_output", "产物未更新"],
    ["missing_evidence", "缺验证记录"],
    ["review_failed", "审查失败"],
    ["dependency_cancelled", "依赖已取消"],
  ] as const)("maps %s to a passive status annotation", (blockedCode, annotation) => {
    const task = { id: "t-002", status: "blocked", blockedCode }
    expect(blockedAnnotation(task)).toBe(annotation)
  })
})
