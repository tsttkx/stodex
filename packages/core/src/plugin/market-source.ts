import { Schema } from "effect"

export const sources = {
  stodex: { title: "Stodex", repo: "tsttkx/stodex-plugins", manifest: "marketplace.json" },
} as const
export type OfficialSource = keyof typeof sources
export const Source = Schema.String.check(Schema.isPattern(/^(?:stodex|custom-[a-f0-9]{20})$/))
export type Source = string
export const MarketDefinition = Schema.Struct({
  id: Source,
  title: Schema.String,
  location: Schema.String,
  kind: Schema.Literals(["github", "git", "local"]),
})
export type MarketDefinition = typeof MarketDefinition.Type
export const officialSource = (id: string): id is OfficialSource => Object.hasOwn(sources, id)
export const marketRepository = "https://github.com/" + sources.stodex.repo
export const Entry = Schema.Struct({
  name: Schema.String,
  displayName: Schema.optional(Schema.String),
  description: Schema.String,
  chinese: Schema.optional(Schema.String),
  category: Schema.optional(Schema.String),
  publisher: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  url: Schema.String,
  icon: Schema.optional(Schema.String),
  repository: Schema.optional(Schema.String),
  directory: Schema.optional(Schema.String),
  ref: Schema.optional(Schema.String),
  requirements: Schema.optional(Schema.Array(Schema.String)),
})
export type Entry = typeof Entry.Type
export const Catalog = Schema.Struct({
  entries: Schema.Array(Entry),
  updatedAt: Schema.optional(Schema.Int),
  error: Schema.optional(Schema.String),
  failedAt: Schema.optional(Schema.Int),
})
export const MarketLimit = Schema.Struct({
  name: Schema.String,
  reason: Schema.Literals(["app", "host", "credentials", "dependency", "runtime", "declaration"]),
  target: Schema.optional(Schema.String),
})
export type MarketLimit = typeof MarketLimit.Type
export const MarketServer = Schema.Struct({
  name: Schema.String,
  target: Schema.String,
  transport: Schema.Literals(["http", "sse", "stdio"]),
})
export const Preview = Schema.Struct({
  description: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  skills: Schema.Array(Schema.String),
  commands: Schema.Array(Schema.String),
  agents: Schema.Array(Schema.String),
  servers: Schema.optional(Schema.Array(MarketServer)),
  unavailable: Schema.optional(Schema.Array(MarketLimit)),
  requires: Schema.Array(Schema.String),
  installable: Schema.Boolean,
  revision: Schema.optional(Schema.String),
})
export type Preview = typeof Preview.Type

export function sourceSpec(source: Source, name: string) {
  return `market:${source}/${name}`
}
