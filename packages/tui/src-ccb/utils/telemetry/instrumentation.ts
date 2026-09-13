import type { Meter } from '@opentelemetry/api'

// Copied initialization and logout callers share Stodex's disabled telemetry
// boundary. Environment settings must not start exporters or register providers.
export function bootstrapTelemetry(): void {}

export function isTelemetryEnabled(): false {
  return false
}

export async function initializeTelemetry(): Promise<Meter | undefined> {
  return undefined
}

export async function flushTelemetry(): Promise<void> {}

export function parseExporterTypes(value: string | undefined): string[] {
  return (value || '')
    .trim()
    .split(',')
    .filter(Boolean)
    .map(t => t.trim())
    .filter(t => t !== 'none')
}
