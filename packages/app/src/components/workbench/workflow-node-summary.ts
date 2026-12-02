import type { Workbench } from "@stodex-ai/schema/workbench"

export type NodeSummaryRow = {
  kind: "field" | "http" | "retry"
  value: string
  label?: string
  required?: string
  icon?: ReturnType<typeof fieldIcon>
  tooltip?: string
}
export type NodeSummary = { rows: NodeSummaryRow[]; description: string }

function endpoint(value: string) {
  return value.replace(/(https?:\/\/)[^/\s@]+@/gi, "$1").replace(/[?#](?!\}\})[^\s]*/g, "")
}

function summaryText(value: string) {
  return value.replace(/https?:\/\/[^\s]+/gi, endpoint)
    .replace(/\b(?:data:[^,\s]+;base64,)[\w+/=-]+/gi, "…")
    .replace(/\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, "•••")
    .replace(/(["']?(?:api[_-]?key|access[_-]?token|password|secret|authorization)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&}]+)/gi, "$1•••")
    .replace(/\b(?:sk-|gh[pousr]_)[a-z\d_-]{12,}/gi, "•••").trim()
}

function fieldIcon(field: Workbench.Field) {
  if (field.widget === "paragraph") return "text-align-start" as const
  if (field.widget === "select") return "chevrons-up-down" as const
  return ({
    string: "scan-text", number: "table-2", boolean: "circle-check", object: "code-xml",
    array: "list", image: "image", video: "circle-play", audio: "circle-play",
  } as const)[field.type]
}

export function workflowNodeSummary(node: Workbench.Node, zh: boolean): NodeSummary {
  const cfg = node.config ?? {}
  const rows: NodeSummaryRow[] = []
  if (node.kind === "start") {
    for (const field of cfg.fields ?? []) {
      const type = zh ? {
        string: field.widget === "paragraph" ? "多行文本" : "文本", number: "数字", boolean: "布尔", object: "对象",
        array: "数组", image: "图片", video: "视频", audio: "音频",
      }[field.type] : field.type
      const required = field.required ? zh ? "必填" : "Required" : undefined
      rows.push({
        kind: "field", value: field.name, required, icon: fieldIcon(field),
        tooltip: [field.name, field.label !== field.name && field.label, type, required || (zh ? "选填" : "Optional")]
          .filter(Boolean).join(" · "),
      })
    }
  }
  if (node.kind === "http") {
    rows.push({ kind: "http", label: cfg.http?.method ?? "GET",
      value: summaryText(endpoint(node.prompt)) || (cfg.http ? zh ? "未填写地址" : "URL not set" : cfg.input || "task") })
  }
  const retry = node.kind === "http" && cfg.http?.retry?.enabled ? cfg.http.retry : cfg.retry
  if (retry?.enabled && retry.maxRetries > 0) rows.push({
    kind: "retry", value: zh ? `失败时重试 ${retry.maxRetries} 次` : `Retry ${retry.maxRetries} on failure`,
  })
  const description = summaryText(node.description || shortDescription(node, zh)).split(/\r?\n/).find(Boolean) ?? ""
  return { rows, description }
}

function shortDescription(node: Workbench.Node, zh: boolean) {
  const cfg = node.config
  switch (node.kind) {
    case "code": return cfg?.language === "python3" ? zh ? "运行 Python 脚本" : "Run Python script"
      : zh ? "运行 JavaScript 脚本" : "Run JavaScript"
    case "http":
    case "start": return ""
    case "output": return zh ? "返回上游结果" : "Return preceding results"
    case "condition": return cfg?.branches?.length ? zh ? "按条件选择分支" : "Choose a matching branch" : node.prompt
    case "iteration":
    case "loop": return cfg?.input || ""
    case "assign": return cfg?.variable || ""
    case "aggregate": return cfg?.groups?.length ? zh ? "按组选择可用的值" : "Pick the first available value in each group" : ""
    case "template": return cfg?.language === "jinja2" ? zh ? "渲染 Jinja2 模板" : "Render Jinja2 template"
      : zh ? "填充文本模板" : "Fill text template"
    case "list": return cfg?.input || ""
    case "tool": return node.prompt || cfg?.tool || ""
    default: return node.prompt || cfg?.model || ""
  }
}

export function workflowCardHeight(summary: NodeSummary, ports: number) {
  const content = 48 + (summary.rows.length ? 3 + summary.rows.reduce((height, row) =>
    height + (row.kind === "http" ? 34 : 20) + 2, 0) : 0) + (summary.description ? 20 : 0)
  return Math.max(48, ports > 0 ? 38 + (ports - 1) * 25 : 0, content)
}
