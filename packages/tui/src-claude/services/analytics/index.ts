/**
 * Local Stodex boundary for Claude Code analytics calls.
 *
 * The copied UI keeps its upstream call sites intact, but Stodex never
 * attaches or forwards an analytics sink. These functions intentionally do
 * nothing so importing Claude UI cannot start telemetry or retain event data.
 */
export type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS = never
export type AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED = never

type LogEventMetadata = {
  [key: string]: boolean | number | undefined
}

export type AnalyticsSink = {
  logEvent: (eventName: string, metadata: LogEventMetadata) => void
  logEventAsync: (
    eventName: string,
    metadata: LogEventMetadata,
  ) => Promise<void>
}

export function stripProtoFields<V>(
  metadata: Record<string, V>,
): Record<string, V> {
  const keys = Object.keys(metadata).filter(key => key.startsWith('_PROTO_'))
  if (keys.length === 0) return metadata
  const result = { ...metadata }
  keys.forEach(key => delete result[key])
  return result
}

export function attachAnalyticsSink(_sink: AnalyticsSink): void {}

export function logEvent(
  _eventName: string,
  _metadata: LogEventMetadata,
): void {}

export async function logEventAsync(
  _eventName: string,
  _metadata: LogEventMetadata,
): Promise<void> {}

export function _resetForTesting(): void {}

export function shutdownDatadog(): void {}
export function shutdown1PEventLogging(): void {}
