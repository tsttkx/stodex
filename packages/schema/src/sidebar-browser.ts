import { Schema } from "effect"

const size = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4096 }))
const point = Schema.Finite.check(Schema.isBetween({ minimum: -16384, maximum: 16384 }))
export const BrowserAction = Schema.Union([
  Schema.Struct({ type: Schema.Literal("navigate"), url: Schema.String.check(Schema.isMaxLength(16384)) }),
  Schema.Struct({ type: Schema.Literals(["back", "forward", "reload", "copy"]) }),
  Schema.Struct({ type: Schema.Literal("resize"), width: size, height: size }),
  Schema.Struct({
    type: Schema.Literals(["move", "down", "up"]),
    x: point,
    y: point,
    button: Schema.Literals(["left", "middle", "right"]),
    clicks: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
  }),
  Schema.Struct({ type: Schema.Literal("wheel"), x: point, y: point, dx: point, dy: point }),
  Schema.Struct({ type: Schema.Literals(["keydown", "keyup"]), key: Schema.String.check(Schema.isMaxLength(40)) }),
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String.check(Schema.isMaxLength(65536)) }),
])
export type BrowserAction = typeof BrowserAction.Type
export type BrowserNotice =
  | { type: "location"; url: string; title: string; back: boolean; forward: boolean }
  | { type: "error" | "copy"; text: string }
