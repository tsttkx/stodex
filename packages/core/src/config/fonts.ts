export * as ConfigFonts from "./fonts"

import { Schema } from "effect"

const family = Schema.optional(Schema.String.check(Schema.isMaxLength(512)))
export const Fonts = Schema.Struct({
  messageFontSize: Schema.optional(Schema.Union([Schema.Literal("default"), Schema.Int.check(Schema.isBetween({ minimum: 12, maximum: 24 }))])),
  sans: family,
  mono: family,
  terminal: family,
})
