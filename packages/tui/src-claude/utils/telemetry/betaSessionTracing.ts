// Telemetry is not enabled by Stodex. Reuse the CCB-compatible no-op/reset
// surface so Claude's compaction cleanup remains intact without exporting data.
export * from '../../../src-ccb/utils/telemetry/betaSessionTracing.js'
