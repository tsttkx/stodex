import { expect, test } from "bun:test"
import type { Workbench } from "@stodex-ai/schema/workbench"
import { workflowCardHeight, workflowNodeSummary } from "./workflow-node-summary"

function card(node: Partial<Workbench.Node> & Pick<Workbench.Node, "kind">) {
  return workflowNodeSummary({ id: "n_step", title: "处理", prompt: "", agent: "general", x: 340, y: 20, ...node }, true)
}

test("start rows retain original keys and put types and optionality into accessible hints", () => {
  const summary = card({ kind: "start", description: "学生代码和参考图", config: { fields: [
    { name: "student_code", label: "学生代码", required: true, type: "string", widget: "paragraph" },
    { name: "cover", label: "封面", required: false, type: "image" },
  ] } })
  expect(summary.rows).toEqual([
    { kind: "field", value: "student_code", required: "必填", icon: "text-align-start", tooltip: "student_code · 学生代码 · 多行文本 · 必填" },
    { kind: "field", value: "cover", required: undefined, icon: "image", tooltip: "cover · 封面 · 图片 · 选填" },
  ])
  expect(summary.description).toBe("学生代码和参考图")
  expect(workflowCardHeight(summary, 1)).toBe(115)
})

test("HTTP shows only method, safe URL, enabled retries and description", () => {
  const summary = card({ kind: "http", prompt: "https://account:private@test.invalid/v1/facts?token=private#part",
    description: "读取要点", config: { references: { payload: "n_code.payload" }, http: { method: "POST",
      headers: [{ key: "X-Api-Key", value: "private-header" }], body: { type: "json", text: "{{payload}}" },
      retry: { enabled: true, maxRetries: 3, intervalMs: 1000 } } } })
  expect(summary).toEqual({ description: "读取要点", rows: [
    { kind: "http", label: "POST", value: "https://test.invalid/v1/facts" }, { kind: "retry", value: "失败时重试 3 次" },
  ] })
  expect(card({ kind: "http", prompt: "https://example.invalid", config: {
    http: { method: "POST", retry: { enabled: false, maxRetries: 5, intervalMs: 0 } },
  } }).rows).toHaveLength(1)
  expect(card({ kind: "http", prompt: "{{task.url}}" }).rows[0]).toEqual({ kind: "http", value: "{{task.url}}", label: "GET" })
})

test("ordinary nodes show one short description, and only configured retries add a row", () => {
  const kinds: Workbench.NodeKind[] = ["agent", "llm", "knowledge", "output", "classifier", "condition",
    "iteration", "loop", "code", "template", "aggregate", "document", "assign", "extract", "list", "tool",
    "image-generation", "video-generation"]
  for (const kind of kinds) {
    expect(card({ kind, description: "整理课程脚本", prompt: "private-source", config: {
      model: "provider/model", references: { payload: "start.x" }, input: "image.path", size: "1280x720", seconds: 6,
    } })).toEqual({ rows: [], description: "整理课程脚本" })
  }
  expect(card({ kind: "code", prompt: "pass", config: { language: "python3",
    retry: { enabled: true, maxRetries: 2, intervalMs: 100 } } })).toEqual({
      description: "运行 Python 脚本", rows: [{ kind: "retry", value: "失败时重试 2 次" }],
    })
  expect(card({ kind: "llm", prompt: "Bearer abcdefghij\nDetails" }).description).toBe("•••")
})

test("bounds include tall starting forms and every branch port before the first paint", () => {
  const summary = card({ kind: "start", config: { fields: Array.from({ length: 24 }, (_, i) =>
    ({ name: "field" + i, required: true, type: "string" as const })) } })
  expect(workflowCardHeight(summary, 1)).toBeGreaterThan(570)
  expect(workflowCardHeight(card({ kind: "condition" }), 12)).toBeGreaterThan(24 + 11 * 25)
})
