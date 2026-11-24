import type { Workbench } from "@stodex-ai/schema/workbench"

export const groups = [
  { label: "core", kinds: ["agent", "llm", "knowledge", "output"] },
  { label: "understanding", kinds: ["classifier"] },
  { label: "logic", kinds: ["condition", "iteration", "loop"] },
  { label: "transform", kinds: ["code", "template", "aggregate", "document", "assign", "extract"] },
  { label: "tools", kinds: ["http", "list"] },
] as const

export const workflowTools = [
  { id: "workspace_read", label: ["读取资料空间", "Read workspace"] },
  { id: "workspace_write", label: ["写入资料空间", "Write workspace"] },
  { id: "read", label: ["读取文件", "Read file"] },
  { id: "webfetch", label: ["读取网页", "Fetch web page"] },
] as const

const paths = {
  start: "m3 11 9-7 9 7v9h-6v-5H9v5H3Z",
  agent: "M4 8h16v11H4Zm5 4h.01m6 0h.01M9 16h6m-3-8V4m-2 0h4",
  llm: "m12 3 2.4 6.6L21 12l-6.6 2.4L12 21l-2.4-6.6L3 12l6.6-2.4Z",
  knowledge: "M12 6C9 4 6 4 3 5v13c4-1 7-1 9 1 2-2 5-2 9-1V5c-3-1-6-1-9 1Zm0 0v13",
  output: "M8 21V3m0 0h11l-3 4 3 4H8M4 21h8",
  classifier: "M3 6h3v12H3Zm7 0h3v12h-3Zm7 0h4v12h-4Z",
  condition: "M4 12h5c4 0 3-6 7-6h4m-4-3 4 3-4 3m-7 3c4 0 3 6 7 6h4m-4-3 4 3-4 3",
  iteration: "m16 3 4 4-4 4m4-4H8a4 4 0 0 0-4 4m4 10-4-4 4-4m-4 4h12a4 4 0 0 0 4-4",
  loop: "M8 8h9a4 4 0 0 1 0 8H7a4 4 0 0 1 0-8m4-3L8 8l3 3",
  code: "m8 7-5 5 5 5m8-10 5 5-5 5m-3-13-2 16",
  template: "M4 5h16v14H4Zm4 0v14m4-10h5m-5 5h5",
  aggregate: "M4 5h3l4 7-4 7H4m9-7h7m-3-3 3 3-3 3",
  document: "M6 3h8l4 4v14H6Zm8 0v5h4m-9 4h6m-6 4h6",
  assign: "M4 8h16M4 16h16m-5-12 3 4-3 4",
  extract: "M4 7h16M4 12h16m-16 5h8m5-2v6m-3-3h6",
  http: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM3 12h18m-9-9c4 4 4 14 0 18-4-4-4-14 0-18",
  list: "M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01",
  tool: "m14 7 3 3 4-4a6 6 0 0 1-7 8L7 21l-4-4 7-7a6 6 0 0 1 8-7Z",
  copy: "M8 7h11v14H8ZM5 17H3V3h11v2",
  close: "m6 6 12 12M18 6 6 18",
  chevron: "m9 6 6 6-6 6",
  check: "m5 12 4 4L19 6",
  play: "m8 4 13 8-13 8Z",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 6v6l4 3",
  valid: "M6 4h12v16H6ZM9 12l2 2 4-4",
  monitor: "M3 19h18M5 15l4-6 4 3 5-7",
  api: "M3 4h18v16H3Zm4 5 3 3-3 3m6 0h4",
  hand: "M6 11V8a1.5 1.5 0 0 1 3 0V5a1.5 1.5 0 0 1 3 0v4-5a1.5 1.5 0 0 1 3 0v5-2a1.5 1.5 0 0 1 3 0v7a7 7 0 0 1-13 4l-3-5a1.5 1.5 0 0 1 2-2l2 2",
  cursor: "m5 3 14 10-6 1-3 6Z",
  undo: "m9 5-5 5 5 5m-5-5h10a5 5 0 0 1 0 10",
  redo: "m15 5 5 5-5 5m5-5H10a5 5 0 0 0 0 10",
  fit: "M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6",
  layout: "M3 4h18v16H3Zm6 0v16",
  zoomIn: "M18 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 5 5M8 10h6m-3-3v6",
  zoomOut: "M18 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 5 5M8 10h6",
  send: "M12 20V4M5 11l7-7 7 7",
} as const

export function WorkflowIcon(props: { name: keyof typeof paths }) {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d={paths[props.name]} />
    </svg>
  )
}

export function workflowPorts(node: Workbench.Node): { id: string | undefined; text?: string }[] {
  if (node.kind === "output") return []
  const configured = node.config?.branches?.map((branch) => ({ id: branch.id, text: branch.label }))
  const normal = node.kind === "condition"
    ? configured
      ? [...configured, { id: "else" }]
      : [{ id: "yes" }, { id: "no" }]
    : node.kind === "classifier" ? configured ?? [] : [{ id: undefined }]
  return node.config?.error === "branch" ? [...normal, { id: "error" }] : normal
}

export const newRule = (): Workbench.Rule => ({ input: "task", operator: "contains", value: "" })
export function seedConfig(kind: Workbench.NodeKind): Workbench.NodeConfig | undefined {
  switch (kind) {
    case "condition":
      return { branches: [{ id: "yes", label: "IF", match: "all", rules: [newRule()] }] }
    case "classifier":
      return { branches: ["A", "B"].map((label) => ({ id: `class-${label.toLowerCase()}`, label, match: "all", rules: [] })) }
    case "http": return { http: { method: "GET" } }
    case "iteration": return { input: "task", parallel: false }
    case "loop": return { input: "task", count: 3 }
    case "assign": return { input: "task", variable: "value", operation: "set" }
    case "list": return { input: "task", method: "slice", offset: 0, limit: 10 }
  }
}
