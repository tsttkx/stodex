import type { GlobalSession, Session } from "@stodex-ai/sdk/v2"
import { createStodexClient } from "@stodex-ai/sdk/v2/client"
import type { TuiInput } from "./types"
import { isDefaultSessionTitle, isSessionTitlePrompt } from "@stodex-ai/core/util/session-title"
export { isDefaultSessionTitle } from "@stodex-ai/core/util/session-title"

export type ResumeSessionQuery = { search?: string; cursor?: number; cursorID?: string }
export type ResumeSession = Session & Pick<GlobalSession, "fileSize">
export type ResumeSessionPage = { sessions: ResumeSession[]; next?: { cursor: number; cursorID?: string } }

export async function loadResumeSessions(
  input: Pick<TuiInput, "url" | "headers" | "fetch" | "directory">,
  query: ResumeSessionQuery,
  signal: AbortSignal,
): Promise<ResumeSessionPage> {
  const headers = new Headers(input.headers)
  headers.delete("x-stodex-directory")
  const client = createStodexClient({ baseUrl: input.url, headers, fetch: input.fetch })
  const response = await client.experimental.session.list(
    { roots: true, hasConversation: "true", limit: 100, ...query, directory: input.directory ?? process.cwd() },
    { signal, throwOnError: true },
  )
  const value = response.response.headers.get("x-next-cursor")
  const cursor = value === null ? undefined : Number(value)
  const cursorID = response.response.headers.get("x-next-cursor-id") || undefined
  const next =
    cursor !== undefined &&
    Number.isFinite(cursor) &&
    (query.cursor === undefined ||
      cursor < query.cursor ||
      (cursor === query.cursor && !!cursorID && !!query.cursorID && cursorID < query.cursorID))
      ? { cursor, cursorID }
      : undefined
  return { sessions: (response.data ?? []).filter((session) => !session.parentID && !session.time.archived), next }
}

export type ResumeSessionMetadata = {
  firstPrompt?: string
  messageCount?: number
}

export async function loadResumeSessionTitle(
  input: Pick<TuiInput, "url" | "headers" | "fetch" | "directory">,
  sessionID: string,
  signal: AbortSignal,
): Promise<ResumeSessionMetadata> {
  const client = createStodexClient({ baseUrl: input.url, headers: input.headers, fetch: input.fetch, directory: input.directory })
  const response = await client.v2.session.messages({ sessionID, limit: 20, order: "asc" }, { signal, throwOnError: true })
  const firstPrompt = resumePromptText(response.data.data.flatMap(message =>
    message.type === "user" && message.metadata?.taskNotification !== true
      ? [{ type: "text", text: message.text || message.files?.[0]?.name }]
      : [],
  ))
  return firstPrompt ? { firstPrompt: claudeFirstPromptTitle(firstPrompt) } : {}
}

export function claudeSessionDisplayTitle(session: Pick<Session, "id" | "title" | "metadata">, firstPrompt?: string) {
  const title = session.title.trim()
  if (session.metadata?.manualTitle === session.title) return title
  const opaque =
    title === session.id ||
    /^ses_[A-Za-z0-9_-]+$/.test(title) ||
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(title)
  if (!isDefaultSessionTitle(title) && !opaque) return title
  return firstPrompt && isSessionTitlePrompt(firstPrompt) ? firstPrompt.trim() : ""
}

export function claudeFirstPromptTitle(prompt: string) {
  const firstLine = prompt.split("\n")[0]?.trim() ?? ""
  if (!firstLine) return ""
  return firstLine.slice(0, 50) + (prompt.length > 50 ? "…" : "")
}

export function resumePromptText(
  parts: readonly { type: string; text?: string; synthetic?: boolean; ignored?: boolean }[],
) {
  const texts = parts
    .filter((part) => part.type === "text" && !part.synthetic && !part.ignored)
    .map((part) => part.text?.trim() ?? "")
    .filter(
      (text) =>
        text &&
        !text.startsWith("/") &&
        !/^<(?:local-command-stdout|command-message|command-name|bash-input)>/.test(text),
    )
  return texts.find(isSessionTitlePrompt)
}
