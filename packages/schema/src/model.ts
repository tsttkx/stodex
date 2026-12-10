export * as Model from "./model"

import { Schema } from "effect"
import { optional, PositiveInt } from "./schema"
import { Provider } from "./provider"
import { statics } from "./schema"
import { ModelThinking } from "./model-thinking"

export const ID = Schema.String.pipe(Schema.brand("ModelV2.ID"))
export type ID = typeof ID.Type

export function taskFor(task: unknown, video?: boolean, image?: boolean) {
  if (task === "image" || task === "video" || task === "chat" || task === "speech" || task === "transcription") return task
  if (video) return "video"
  if (image) return "image"
  return "chat"
}

export const VariantID = Schema.String.pipe(Schema.brand("VariantID"))
export type VariantID = typeof VariantID.Type

export const Ref = Schema.Struct({
  id: ID,
  providerID: Provider.ID,
  variant: VariantID.pipe(optional),
}).annotate({ identifier: "Model.Ref" })
export interface Ref extends Schema.Schema.Type<typeof Ref> {}

export const Family = Schema.String.pipe(Schema.brand("Family"))
export type Family = typeof Family.Type

export interface Capabilities extends Schema.Schema.Type<typeof Capabilities> {}
export const Capabilities = Schema.Struct({
  tools: Schema.Boolean,
  reasoning: Schema.Boolean.pipe(optional),
  input: Schema.Array(Schema.String),
  output: Schema.Array(Schema.String),
}).annotate({ identifier: "Model.Capabilities" })

export interface Cost extends Schema.Schema.Type<typeof Cost> {}
export const Cost = Schema.Struct({
  tier: Schema.Struct({
    type: Schema.Literal("context"),
    size: Schema.Int,
  }).pipe(optional),
  input: Schema.Finite,
  output: Schema.Finite,
  cache: Schema.Struct({
    read: Schema.Finite,
    write: Schema.Finite,
  }),
}).annotate({ identifier: "Model.Cost" })

export const Api = Schema.Union([
  Schema.Struct({
    id: ID,
    ...Provider.AISDK.fields,
  }),
  Schema.Struct({
    id: ID,
    ...Provider.Native.fields,
  }),
])
  .pipe(Schema.toTaggedUnion("type"))
  .annotate({ identifier: "Model.Api" })
export type Api = typeof Api.Type

export interface EffortInfo extends Schema.Schema.Type<typeof EffortInfo> {}
export const EffortInfo = Schema.Struct({
  status: Schema.Literals(["known", "unknown", "unsupported", "disabled"]),
  source: Schema.Literals(["config", "endpoint", "catalog", "family"]),
}).annotate({ identifier: "Model.EffortInfo" })

export interface ContextInfo extends Schema.Schema.Type<typeof ContextInfo> {}
export const ContextInfo = Schema.Struct({
  source: Schema.Literals(["config", "endpoint", "catalog", "fallback"]),
}).annotate({ identifier: "Model.ContextInfo" })

export interface Info extends Schema.Schema.Type<typeof Info> {}
export const Info = Schema.Struct({
  id: ID,
  providerID: Provider.ID,
  family: Family.pipe(optional),
  name: Schema.String,
  api: Api,
  capabilities: Capabilities,
  thinking: ModelThinking.Config.pipe(optional),
  effortInfo: EffortInfo.pipe(optional),
  contextInfo: ContextInfo.pipe(optional),
  compat: Schema.Record(Schema.String, Schema.Unknown).pipe(optional),
  requestModelId: Schema.String.pipe(optional),
  omitMaxOutputTokens: Schema.Boolean.pipe(optional),
  autoCompactTokens: PositiveInt.pipe(optional),
  request: Schema.Struct({
    ...Provider.Request.fields,
    variant: Schema.String.pipe(optional),
  }),
  variants: Schema.Struct({
    id: VariantID,
    ...Provider.Request.fields,
  }).pipe(Schema.Array),
  time: Schema.Struct({
    released: Schema.Finite,
  }),
  cost: Schema.Array(Cost),
  status: Schema.Literals(["alpha", "beta", "deprecated", "active"]),
  enabled: Schema.Boolean,
  limit: Schema.Struct({
    context: Schema.Int,
    input: Schema.Int.pipe(optional),
    output: Schema.Int,
  }),
})
  .annotate({ identifier: "ModelV2.Info" })
  .pipe(
    statics((schema) => ({
      empty: (providerID: Provider.ID, modelID: ID) =>
        schema.make({
          id: modelID,
          providerID,
          name: modelID,
          api: { id: modelID, type: "native", settings: {} },
          capabilities: { tools: false, input: [], output: [] },
          request: { headers: {}, body: {} },
          variants: [],
          time: { released: 0 },
          cost: [],
          status: "active",
          enabled: true,
          limit: { context: 0, output: 0 },
        }),
    })),
  )
