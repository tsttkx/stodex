import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import type { Workbench } from "@stodex-ai/schema/workbench"

export const groups = [
  { label: "core", kinds: ["agent", "llm", "knowledge", "output"] },
  { label: "mediaGroup", kinds: ["image-generation", "video-generation"] },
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

const glyphs = {
  start: "house",
  agent: "bot",
  llm: "sparkles",
  "image-generation": "image",
  "video-generation": "circle-play",
  upload: "upload",
  download: "download",
  knowledge: "book-open",
  output: "flag",
  classifier: "columns-3",
  condition: "split",
  iteration: "repeat-2",
  loop: "repeat",
  code: "code-xml",
  template: "panels-top-left",
  aggregate: "list-collapse",
  document: "file-text",
  assign: "variable",
  extract: "list-plus",
  http: "globe",
  list: "list",
  tool: "wrench",
  copy: "reply-copy",
  close: "x",
  chevron: "chevron-right",
  check: "check",
  play: "play",
  pause: "circle-pause",
  stop: "circle-stop",
  clock: "clock",
  valid: "clipboard-check",
  monitor: "chart-no-axes-combined",
  api: "square-terminal",
  hand: "hand",
  cursor: "mouse-pointer-2",
  undo: "undo-2",
  redo: "redo-2",
  fit: "maximize",
  layout: "panel-left",
  zoomIn: "zoom-in",
  zoomOut: "zoom-out",
  send: "arrow-up",
} as const

export function WorkflowIcon(props: { name: keyof typeof glyphs }) {
  return <InterfaceIcon name={glyphs[props.name]} size={17} />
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
