import type { createOpencodeClient } from "@opencode-ai/sdk/v2"

/** A lightweight list is never an authoritative replacement for fork history. */
export async function completeSessionMetadata(
  client: ReturnType<typeof createOpencodeClient>,
  sessionID: string,
  metadata: Record<string, unknown>,
) {
  if (Object.hasOwn(metadata, "forkTranscript")) return metadata
  const session = await client.session.get({ sessionID }, { throwOnError: true })
  const transcript = session.data.metadata?.forkTranscript
  return transcript === undefined ? metadata : { ...metadata, forkTranscript: transcript }
}
