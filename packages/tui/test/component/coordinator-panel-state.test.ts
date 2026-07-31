import { describe, expect, test } from "bun:test"
import { blockedAnnotation } from "../../src/component/coordinator-panel-state"

describe("coordinator panel state", () => {
  // 只读约束针对**控制动作**（批准/重试/澄清/取消），不针对纯视图交互：
  // 展开、收起、hover 高亮不改变任何执行状态，只决定本地显示多少行。
  test("keeps the pipeline panel free of control actions", async () => {
    const source = await Bun.file(new URL("../../src/component/coordinator-panel.tsx", import.meta.url)).text()

    expect(source).not.toContain("DialogPrompt")
    expect(source).not.toContain("DialogConfirm")
    expect(source).not.toContain("DialogAlert")
    expect(source).not.toContain("coordinator.control")
    expect(source).not.toContain("blockedAction")
  })

  test("keeps the expand affordance on the title with a hidden scrollbar", async () => {
    const source = await Bun.file(new URL("../../src/component/coordinator-panel.tsx", import.meta.url)).text()

    // 标题行是唯一展开入口；不额外渲染「可展开」提示文字
    expect(source).toContain("onMouseOver")
    expect(source).toContain("onMouseUp")
    // 展开区滚轮可滚，但不显示滚动条
    expect(source).toContain("verticalScrollbarOptions={{ visible: false }}")
    // 拖选文本不应触发折叠
    expect(source).toContain("getSelectedText()")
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
