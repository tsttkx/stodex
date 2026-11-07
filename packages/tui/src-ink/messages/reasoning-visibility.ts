/** Both V2 provider metadata and legacy reasoning parts can mark a block as redacted. */
export function redactedReasoning(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== "object") return false
  return ("redacted" in metadata && metadata.redacted === true) || Object.values(metadata).some(
    (value: unknown) => value !== null && typeof value === "object" && (
      ("redacted" in value && value.redacted === true) ||
      ("redactedData" in value && typeof value.redactedData === "string")
    ),
  )
}

export function redactedReasoningPart(metadata?: Record<string, unknown>) {
  return metadata?.redacted === true || redactedReasoning(metadata?.providerMetadata)
}
