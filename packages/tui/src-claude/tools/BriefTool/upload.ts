export type BriefUploadContext = {
  replBridgeEnabled: boolean
  signal?: AbortSignal
}

/** Stodex retains local attachments; the Claude-hosted upload service is disabled. */
export async function uploadBriefAttachment(
  _fullPath: string,
  _size: number,
  _ctx: BriefUploadContext,
): Promise<undefined> {
  return undefined
}
