import { formatJsonOutput } from "./json-output"

const prefix = "工作流结果通知（模型未能生成说明，以下为系统记录）："

// This reserved part is emitted by the runner, including in saved transcripts.
// Ordinary assistant Markdown must never be interpreted as this system record.
export function workflowResultDisplay(partID: string, text: string) {
  if (partID !== "workflow-notification-fallback" || !text.startsWith(prefix + "\n\n")) return
  const body = text.slice(prefix.length + 2)
  const separator = body.indexOf("\n\n")
  if (separator < 0) return { summary: text, text: "", code: undefined }
  const summary = prefix + "\n\n" + body.slice(0, separator)
  const result = body.slice(separator + 2)
  return { summary, text: result, code: formatJsonOutput(result)?.markdown }
}
