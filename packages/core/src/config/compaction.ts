export * as ConfigCompaction from "./compaction"

import { Schema } from "effect"
import { NonNegativeInt } from "../schema"

export class Keep extends Schema.Class<Keep>("ConfigV2.Compaction.Keep")({
  tokens: NonNegativeInt.pipe(Schema.optional),
}) {}

export class TimeBasedMicrocompact extends Schema.Class<TimeBasedMicrocompact>(
  "ConfigV2.Compaction.TimeBasedMicrocompact",
)({
  enabled: Schema.Boolean.pipe(Schema.optional),
  gapThresholdMinutes: NonNegativeInt.pipe(Schema.optional),
  keepRecent: NonNegativeInt.pipe(Schema.optional),
}) {}

export class Info extends Schema.Class<Info>("ConfigV2.Compaction")({
  auto: Schema.Boolean.pipe(Schema.optional),
  prune: Schema.Boolean.pipe(Schema.optional),
  keep: Keep.pipe(Schema.optional),
  buffer: NonNegativeInt.pipe(Schema.optional),
  time_based_microcompact: TimeBasedMicrocompact.pipe(Schema.optional),
}) {}
