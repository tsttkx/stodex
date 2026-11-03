import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { EventV2Bridge } from "@/event-v2-bridge"
import type { LSPClient } from "./client"
import { Config } from "@/config/config"
import { Effect, Context, Schema } from "effect"
import { NonNegativeInt } from "@stodex-ai/core/schema"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { LspEvent } from "@stodex-ai/schema/lsp-event"

export const Event = LspEvent

const Position = Schema.Struct({
  line: NonNegativeInt,
  character: NonNegativeInt,
})

export const Range = Schema.Struct({
  start: Position,
  end: Position,
}).annotate({ identifier: "Range" })
export type Range = typeof Range.Type

export const Symbol = Schema.Struct({
  name: Schema.String,
  kind: NonNegativeInt,
  location: Schema.Struct({
    uri: Schema.String,
    range: Range,
  }),
}).annotate({ identifier: "Symbol" })
export type Symbol = typeof Symbol.Type

export const DocumentSymbol = Schema.Struct({
  name: Schema.String,
  detail: Schema.optional(Schema.String),
  kind: NonNegativeInt,
  range: Range,
  selectionRange: Range,
}).annotate({ identifier: "DocumentSymbol" })
export type DocumentSymbol = typeof DocumentSymbol.Type

export const Status = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  root: Schema.String,
  status: Schema.Literals(["connected", "error"]),
}).annotate({ identifier: "LSPStatus" })
export type Status = typeof Status.Type

export type LocInput = { file: string; line: number; character: number }

export interface Interface {
  readonly init: () => Effect.Effect<void>
  readonly status: () => Effect.Effect<Status[]>
  readonly hasClients: (file: string) => Effect.Effect<boolean>
  readonly touchFile: (input: string, diagnostics?: "document" | "full") => Effect.Effect<void>
  readonly diagnostics: () => Effect.Effect<Record<string, LSPClient.Diagnostic[]>>
  readonly hover: (input: LocInput) => Effect.Effect<any>
  readonly definition: (input: LocInput) => Effect.Effect<any[]>
  readonly references: (input: LocInput) => Effect.Effect<any[]>
  readonly implementation: (input: LocInput) => Effect.Effect<any[]>
  readonly documentSymbol: (uri: string) => Effect.Effect<(DocumentSymbol | Symbol)[]>
  readonly workspaceSymbol: (query: string) => Effect.Effect<Symbol[]>
  readonly prepareCallHierarchy: (input: LocInput) => Effect.Effect<any[]>
  readonly incomingCalls: (input: LocInput) => Effect.Effect<any[]>
  readonly outgoingCalls: (input: LocInput) => Effect.Effect<any[]>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/LSP") {}

export * as Diagnostic from "./diagnostic"

export const node = LayerNode.deferred({
  service: Service,
  deps: [Config.node, RuntimeFlags.node, FSUtil.node, EventV2Bridge.node],
  load: async () => {
    const { node } = await import("./lsp-runtime")
    return node
  },
  proxy: (service) =>
    Service.of({
      init: (...args) => service.pipe(Effect.flatMap((lsp) => lsp.init(...args))),
      status: (...args) => service.pipe(Effect.flatMap((lsp) => lsp.status(...args))),
      hasClients: (...args) => service.pipe(Effect.flatMap((lsp) => lsp.hasClients(...args))),
      touchFile: (...args) => service.pipe(Effect.flatMap((lsp) => lsp.touchFile(...args))),
      diagnostics: (...args) => service.pipe(Effect.flatMap((lsp) => lsp.diagnostics(...args))),
      hover: (...args) => service.pipe(Effect.flatMap((lsp) => lsp.hover(...args))),
      definition: (...args) => service.pipe(Effect.flatMap((lsp) => lsp.definition(...args))),
      references: (...args) => service.pipe(Effect.flatMap((lsp) => lsp.references(...args))),
      implementation: (...args) => service.pipe(Effect.flatMap((lsp) => lsp.implementation(...args))),
      documentSymbol: (...args) => service.pipe(Effect.flatMap((lsp) => lsp.documentSymbol(...args))),
      workspaceSymbol: (...args) => service.pipe(Effect.flatMap((lsp) => lsp.workspaceSymbol(...args))),
      prepareCallHierarchy: (...args) => service.pipe(Effect.flatMap((lsp) => lsp.prepareCallHierarchy(...args))),
      incomingCalls: (...args) => service.pipe(Effect.flatMap((lsp) => lsp.incomingCalls(...args))),
      outgoingCalls: (...args) => service.pipe(Effect.flatMap((lsp) => lsp.outgoingCalls(...args))),
    }),
})

export * as LSP from "./lsp"
