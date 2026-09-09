export * as ModelThinking from "./model-thinking"

import { Schema } from "effect"
import { optional } from "./schema"

// Wire representation of OMP catalog ThinkingConfig. No model detection here.
export const Effort = Schema.Literals(["minimal", "low", "medium", "high", "xhigh", "max"])
export const Config = Schema.Struct({
  mode: Schema.Literals(["effort", "budget", "google-level", "anthropic-adaptive", "anthropic-budget-effort"]),
  efforts: Schema.Array(Effort),
  defaultLevel: Effort.pipe(optional),
  effortMap: Schema.Record(Schema.String, Schema.String).pipe(optional),
  supportsDisplay: Schema.Boolean.pipe(optional),
  effortRouting: Schema.Record(Schema.String, Schema.String).pipe(optional),
  effortBudgets: Schema.Record(Schema.String, Schema.Number).pipe(optional),
  suppressWhenOff: Schema.Boolean.pipe(optional),
  requiresEffort: Schema.Boolean.pipe(optional),
}).annotate({ identifier: "Model.ThinkingConfig" })
export type Config = typeof Config.Type
