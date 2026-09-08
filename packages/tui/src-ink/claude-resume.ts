import type { Session } from "@opencode-ai/sdk/v2"

export type ResumeSessionMetadata = {
  firstPrompt?: string
  messageCount: number
}

export function claudeSessionDisplayTitle(session: Pick<Session, "id" | "title">, firstPrompt?: string) {
  const title = session.title.trim()
  const opaque = title === session.id || /^ses_[A-Za-z0-9_-]+$/.test(title) || /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(title)
  if (!isDefaultSessionTitle(title) && !opaque) return title
  return firstPrompt?.trim() ?? ""
}

export function claudeFirstPromptTitle(prompt: string) {
  const firstLine = prompt.split("\n")[0]?.trim() ?? ""
  if (!firstLine) return ""
  return firstLine.slice(0, 50) + (prompt.length > 50 ? "…" : "")
}

export function isDefaultSessionTitle(title: string) {
  return /^(?:New session|Child session) - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(title)
}
