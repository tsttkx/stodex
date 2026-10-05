import type { Session } from "@opencode-ai/sdk/v2"

export type ResumeSessionMetadata = {
  firstPrompt?: string
  messageCount: number
}

export function claudeSessionDisplayTitle(session: Pick<Session, "id" | "title" | "metadata">, firstPrompt?: string) {
  const title = session.title.trim()
  if (session.metadata?.manualTitle === session.title) return title
  const opaque = title === session.id || /^ses_[A-Za-z0-9_-]+$/.test(title) || /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(title)
  if (!isDefaultSessionTitle(title) && !opaque) return title
  return firstPrompt?.trim() || (isGenericSessionTitle(title) ? title : "")
}

export function claudeFirstPromptTitle(prompt: string) {
  const firstLine = prompt.split("\n")[0]?.trim() ?? ""
  if (!firstLine) return ""
  return firstLine.slice(0, 50) + (prompt.length > 50 ? "…" : "")
}

export function isDefaultSessionTitle(title: string) {
  return /^(?:New session|Child session) - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(title) || isGenericSessionTitle(title)
}

function isGenericSessionTitle(title: string) {
  return /^(?:Start a friendly conversation|Start a new conversation|Start coding session|Awaiting coding task|\/exit)$/i.test(title.trim())
}

export function resumePromptText(parts: readonly { type: string; text?: string; synthetic?: boolean; ignored?: boolean }[]) {
  const texts = parts.filter((part) => part.type === "text" && !part.synthetic && !part.ignored)
    .map((part) => part.text?.trim() ?? "")
    .filter((text) => text && !text.startsWith("/") && !/^<(?:local-command-stdout|command-message|command-name|bash-input)>/.test(text))
  return texts.find((text) => !/^(?:[a-z]|h(?:i+|e+l+o*|ey+)|你好|您好)[!！.。\s]*$/i.test(text)) ?? texts[0]
}
