export * as FileMutationHooks from "./file-mutation-hooks"

import { Context, Effect, Layer, Schema } from "effect"
import type { FileMutation } from "./file-mutation"
import { makeLocationNode } from "./effect/app-node"

export const Diagnostic = Schema.Struct({
  file: Schema.String,
  severity: Schema.Literals(["error", "warning", "info", "hint"]),
  line: Schema.Int,
  character: Schema.Int,
  message: Schema.String,
}).annotate({ identifier: "FileMutationDiagnostic" })
export type Diagnostic = typeof Diagnostic.Type

export interface Interface {
  /** Notify an optional host service after a successful text mutation. */
  readonly afterWrite: (input: {
    readonly target: FileMutation.Target
    readonly content: string
    readonly operation: "add" | "change"
  }) => Effect.Effect<ReadonlyArray<Diagnostic>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/FileMutationHooks") {}

export const noopLayer = Layer.succeed(
  Service,
  Service.of({ afterWrite: () => Effect.succeed<ReadonlyArray<Diagnostic>>([]) }),
)

export const node = makeLocationNode({ service: Service, layer: noopLayer, deps: [] })
