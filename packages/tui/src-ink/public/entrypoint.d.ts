import type { KeybindingBlock, parseBindings } from "@anthropic/ink"
import type { Effect } from "effect"
import type { TuiInput } from "../types"

export type { TuiInput } from "../types"

export declare const run: (input: TuiInput) => Effect.Effect<void, Error>

export declare function loadBindings(overrides?: Record<string, unknown>): {
  bindings: ReturnType<typeof parseBindings>
  warnings: never[]
}

export declare function resolveBindings(overrides: Record<string, unknown>): KeybindingBlock[]
