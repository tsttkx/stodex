import type { createOpencodeClient } from "@opencode-ai/sdk/v2"

/** A lightweight list is never an authoritative replacement for fork history. */
export async function completeSessionMetadata(
  client: ReturnType<typeof createOpencodeClient>,
  sessionID: string,
  metadata: Record<string, unknown>,
) {
  const current = metadata.forkTranscript
  // Lightweight lists retain querySource for Task/Team classification, but
  // only a snapshot with messages carries the inherited conversation.
  if (current && typeof current === "object" && "messages" in current && Array.isArray(current.messages)) return metadata
  const session = await client.session.get({ sessionID }, { throwOnError: true })
  const transcript = session.data.metadata?.forkTranscript
  if (transcript !== undefined) return { ...metadata, forkTranscript: transcript }
  return Object.hasOwn(metadata, "forkTranscript")
    ? Object.fromEntries(Object.entries(metadata).filter(([key]) => key !== "forkTranscript"))
    : metadata
}
