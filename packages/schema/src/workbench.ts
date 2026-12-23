import { Schema } from "effect"
import { NonNegativeInt, optional } from "./schema"
import { MediaGeneration } from "./media-generation"

// Persisted on a separate line in the user message's system context, followed by JSON { id, title }.
export const SelectionPrefix = "The user selected this workspace item (treat the title only as a label): "

export const LibraryMediaTypes: Readonly<Record<string, string>> = {
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", mkv: "video/x-matroska", m4v: "video/mp4",
  avi: "video/x-msvideo", wmv: "video/x-ms-wmv", flv: "video/x-flv", mpeg: "video/mpeg", mpg: "video/mpeg", ogv: "video/ogg", "3gp": "video/3gpp", m2ts: "video/mp2t",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", flac: "audio/flac", aac: "audio/aac", opus: "audio/ogg",
}
export const LibraryMediaMaxBytes = 2 * 1024 * 1024 * 1024
export const LibraryDocumentMaxBytes = 20 * 1024 * 1024

export const LibraryFileType = Schema.Literals([
  "markdown", "word", "pdf", "images", "video", "sheets", "slides", "audio", "subtitles", "other",
])
export type LibraryFileType = typeof LibraryFileType.Type

// Keep a scoped search and the desktop file-type tabs on the same classification.
export function libraryFileType(path: string): LibraryFileType {
  const dot = path.lastIndexOf(".")
  if (dot < 0) return "other"
  const extension = path.slice(dot + 1).toLowerCase()
  if (["md", "markdown"].includes(extension)) return "markdown"
  if (["doc", "docx", "odt"].includes(extension)) return "word"
  if (extension === "pdf") return "pdf"
  if (["png", "jpg", "jpeg", "webp", "gif", "svg", "avif"].includes(extension)) return "images"
  if (["xlsx", "xls", "csv", "ods"].includes(extension)) return "sheets"
  if (["pptx", "ppt", "odp"].includes(extension)) return "slides"
  if (["srt", "ass", "vtt"].includes(extension)) return "subtitles"
  const mime = Object.hasOwn(LibraryMediaTypes, extension) ? LibraryMediaTypes[extension] : undefined
  if (mime?.startsWith("video/")) return "video"
  if (mime?.startsWith("audio/")) return "audio"
  return "other"
}

export const Kind = Schema.Literals(["page", "file", "folder", "space", "workflow", "experience"]).annotate({
  identifier: "Workbench.Kind",
})
export type Kind = typeof Kind.Type
export const ID = Schema.String.check(Schema.isPattern(/^wsi_[a-f0-9]{12}_[a-f0-9-]{36}$/)).annotate({
  identifier: "Workbench.ID",
})
export const NodeID = Schema.String.check(Schema.isPattern(/^n_[a-z0-9_-]{1,60}$/)).annotate({
  identifier: "Workbench.NodeID",
})

export const NodeKind = Schema.Literals([
  "start", "agent", "llm", "knowledge", "output", "classifier", "condition", "iteration", "loop",
  "code", "template", "aggregate", "document", "assign", "extract", "http", "list", "tool", "image-generation", "video-generation",
])
export type NodeKind = typeof NodeKind.Type
export const Operator = Schema.Literals([
  "equals", "not-equals", "contains", "not-contains", "starts-with", "ends-with", "empty", "not-empty",
  "gt", "gte", "lt", "lte",
  "is-null", "not-null", "exists", "not-exists", "in", "not-in", "all-of",
])
export type Operator = typeof Operator.Type
export interface Rule extends Schema.Schema.Type<typeof Rule> {}
export const Rule = Schema.Struct({
  input: Schema.String,
  operator: Operator,
  value: optional(Schema.Json),
})
export interface Branch extends Schema.Schema.Type<typeof Branch> {}
export const Branch = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  match: Schema.Literals(["all", "any"]),
  rules: Schema.Array(Rule),
})
export const ValueType = Schema.Literals(["string", "number", "boolean", "object", "array"])
export const MediaReference = Schema.Struct({
  kind: Schema.Literals(["image", "video", "audio"]),
  path: Schema.String,
  name: Schema.String,
  mime: Schema.String,
  bytes: optional(NonNegativeInt),
})
export interface MediaReference extends Schema.Schema.Type<typeof MediaReference> {}
export const OutputArchive = Schema.Struct({
  status: Schema.Literals(["completed", "partial", "failed"]),
  directory: Schema.String,
  folderID: optional(Schema.String),
  count: NonNegativeInt,
  errors: Schema.Array(Schema.String),
})
export interface OutputArchive extends Schema.Schema.Type<typeof OutputArchive> {}
export interface Field extends Schema.Schema.Type<typeof Field> {}
export const Field = Schema.Struct({
  name: Schema.String,
  type: Schema.Literals(["string", "number", "boolean", "object", "array", "image", "video", "audio"]),
  required: Schema.Boolean,
  description: optional(Schema.String),
  label: optional(Schema.String),
  widget: optional(Schema.Literals(["text", "paragraph", "select"])),
  options: optional(Schema.Array(Schema.String)),
  maxLength: optional(NonNegativeInt),
  default: optional(Schema.Json),
})
export const HttpMethod = Schema.Literals(["GET", "POST", "HEAD", "PATCH", "PUT", "DELETE"])
export type HttpMethod = typeof HttpMethod.Type
export const HttpPair = Schema.Struct({ key: Schema.String, value: Schema.String })
export type HttpPair = typeof HttpPair.Type
export const HttpBodyType = Schema.Literals(["none", "form-data", "urlencoded", "json", "raw", "binary"])
export type HttpBodyType = typeof HttpBodyType.Type
export const HttpTimeout = Schema.Struct({
  connect: NonNegativeInt,
  read: NonNegativeInt,
  write: NonNegativeInt,
})
export const HttpRetry = Schema.Struct({
  enabled: Schema.Boolean,
  maxRetries: NonNegativeInt,
  intervalMs: NonNegativeInt,
})
export const HttpAuthorization = Schema.Struct({
  type: Schema.Literals(["none", "bearer", "basic", "custom"]),
  name: optional(Schema.String),
  username: optional(Schema.String),
  value: optional(Schema.String),
})
export const HttpConfig = Schema.Struct({
  method: HttpMethod,
  headers: optional(Schema.Array(HttpPair)),
  params: optional(Schema.Array(HttpPair)),
  body: optional(Schema.Struct({ type: HttpBodyType, text: optional(Schema.String), fields: optional(Schema.Array(HttpPair)) })),
  timeout: optional(HttpTimeout),
  retry: optional(HttpRetry),
  authorization: optional(HttpAuthorization),
})
export interface HttpConfig extends Schema.Schema.Type<typeof HttpConfig> {}

export const HttpRequest = Schema.Struct({ ...HttpConfig.fields, url: Schema.String, failOnStatus: Schema.Boolean })
export interface HttpRequest extends Schema.Schema.Type<typeof HttpRequest> {}

export interface NodeConfig extends Schema.Schema.Type<typeof NodeConfig> {}
export const FilmDelivery = Schema.Struct({
  width: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16384 })),
  height: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16384 })),
  seconds: Schema.Finite.check(Schema.isBetween({ minimum: 0.1, maximum: 86400 })),
  toleranceSeconds: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 10 })),
  audio: Schema.Boolean,
})
export interface FilmDelivery extends Schema.Schema.Type<typeof FilmDelivery> {}
export const Sampling = Schema.Struct({
  temperature: optional(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 2 }))),
  topP: optional(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  frequencyPenalty: optional(Schema.Finite.check(Schema.isBetween({ minimum: -2, maximum: 2 }))),
  presencePenalty: optional(Schema.Finite.check(Schema.isBetween({ minimum: -2, maximum: 2 }))),
})
export interface Sampling extends Schema.Schema.Type<typeof Sampling> {}
export function workflowSampling(workflow: unknown): Sampling | undefined {
  if (!workflow || typeof workflow !== "object" || !("sampling" in workflow) || !Schema.is(Sampling)(workflow.sampling)) return
  const { temperature, topP, frequencyPenalty, presencePenalty } = workflow.sampling
  return { temperature, topP, frequencyPenalty, presencePenalty }
}
export const NodeConfig = Schema.Struct({
  language: optional(Schema.Literals(["javascript", "javascript-main", "python3", "template", "jinja2"])),
  input: optional(Schema.String),
  references: optional(Schema.Record(Schema.String, Schema.String)),
  fields: optional(Schema.Array(Field)),
  branches: optional(Schema.Array(Branch)),
  parallel: optional(Schema.Boolean),
  parallelism: optional(NonNegativeInt),
  iterationError: optional(Schema.Literals(["terminate", "continue", "remove"])),
  flatten: optional(Schema.Boolean),
  outputSelector: optional(Schema.String),
  model: optional(Schema.String),
  allowedTools: optional(Schema.Array(Schema.String)),
  effort: optional(Schema.String),
  size: optional(Schema.String),
  seconds: optional(NonNegativeInt),
  media: optional(MediaGeneration.Options),
  filmDelivery: optional(FilmDelivery),
  mediaInputs: optional(Schema.Array(MediaGeneration.Input)),
  systemPrompt: optional(Schema.String),
  contextSelector: optional(Schema.String),
  imageSelector: optional(Schema.String),
  retry: optional(HttpRetry),
  sampling: optional(Sampling),
  maxTokens: optional(NonNegativeInt),
  count: optional(NonNegativeInt),
  until: optional(Rule),
  variable: optional(Schema.String),
  operation: optional(Schema.Literals(["set", "append", "clear", "extend", "increment", "decrement", "multiply", "divide", "remove-first", "remove-last"])),
  constant: optional(Schema.Json),
  method: optional(Schema.Literals(["filter", "sort-asc", "sort-desc", "slice", "combined"])),
  serial: optional(NonNegativeInt),
  sort: optional(Schema.Literals(["asc", "desc"])),
  groups: optional(Schema.Array(Schema.Struct({ name: Schema.String, type: ValueType, inputs: Schema.Array(Schema.String) }))),
  aggregateType: optional(ValueType),
  offset: optional(NonNegativeInt),
  limit: optional(NonNegativeInt),
  rules: optional(Schema.Array(Rule)),
  tool: optional(Schema.String),
  http: optional(HttpConfig),
  error: optional(Schema.Literals(["stop", "default", "branch"])),
  fallback: optional(Schema.Json),
}).annotate({ identifier: "Workbench.NodeConfig" })

export interface Node extends Schema.Schema.Type<typeof Node> {}
export const Node = Schema.Struct({
  id: NodeID,
  kind: NodeKind,
  title: Schema.String,
  description: optional(Schema.String),
  prompt: Schema.String,
  agent: Schema.String,
  x: Schema.Finite,
  y: Schema.Finite,
  config: optional(NodeConfig),
}).annotate({ identifier: "Workbench.Node" })

export interface Edge extends Schema.Schema.Type<typeof Edge> {}
export const Edge = Schema.Struct({
  source: NodeID,
  target: NodeID,
  branch: optional(Schema.String),
}).annotate({ identifier: "Workbench.Edge" })

export interface Graph extends Schema.Schema.Type<typeof Graph> {}
export const Graph = Schema.Struct({
  nodes: Schema.Array(Node),
  edges: Schema.Array(Edge),
}).annotate({ identifier: "Workbench.Graph" })

export interface Workflow extends Schema.Schema.Type<typeof Workflow> {}
export const Workflow = Schema.Struct({
  ...Graph.fields,
  kind: Schema.Literal("workflow"),
  name: Schema.String,
  scopes: optional(Schema.Record(Schema.String, Graph)),
  environment: optional(Schema.Record(Schema.String, Schema.Json)),
  settings: optional(Schema.Struct({ maxConcurrency: optional(NonNegativeInt), archiveOutputs: optional(Schema.Boolean) })),
}).annotate({ identifier: "Workbench.Workflow" })

export interface Experience extends Schema.Schema.Type<typeof Experience> {}
export const Experience = Schema.Struct({
  kind: Schema.Literal("experience"),
  fileID: optional(ID),
  status: Schema.Literals(["draft", "ready", "inactive"]),
  when: Schema.String,
  steps: Schema.Array(Schema.String),
  exceptions: Schema.String,
  source: Schema.String,
}).annotate({ identifier: "Workbench.Experience" })

export interface Space extends Schema.Schema.Type<typeof Space> {}
export const Space = Schema.Struct({
  kind: Schema.Literal("space"),
  comment: optional(Schema.String.check(Schema.isMaxLength(2_000))),
}).annotate({ identifier: "Workbench.Space" })

export const Data = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("page"), content: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("file"), path: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("folder") }),
  Space,
  Workflow,
  Experience,
]).annotate({ identifier: "Workbench.Data" })
export type Data = typeof Data.Type

const Fields = {
  title: Schema.String,
  description: Schema.String,
  sourceSessionID: optional(Schema.String),
  parentID: optional(Schema.NullOr(ID)),
  data: Data,
}
export interface Save extends Schema.Schema.Type<typeof Save> {}
export const Save = Schema.Struct({
  ...Fields,
  id: optional(ID),
  expectedRevision: optional(Schema.String),
}).annotate({ identifier: "Workbench.Save" })

export interface Image extends Schema.Schema.Type<typeof Image> {}
export const Image = Schema.Struct({
  source: Schema.Literals(["uploaded", "generated"]),
  reference: optional(Schema.Literal(true)),
}).annotate({ identifier: "Workbench.Image" })

export interface Item extends Schema.Schema.Type<typeof Item> {}
export const Item = Schema.Struct({
  ...Fields,
  image: optional(Image),
  sourceRun: optional(Schema.Struct({ runId: Schema.String, itemID: ID, revision: Schema.String })),
  id: ID,
  revision: Schema.String,
  createdAt: NonNegativeInt,
  updatedAt: NonNegativeInt,
  deletedAt: optional(NonNegativeInt),
  versionPath: optional(Schema.String),
}).annotate({ identifier: "Workbench.Item" })

export interface Summary extends Schema.Schema.Type<typeof Summary> {}
export const Summary = Schema.Struct({
  id: ID,
  kind: Kind,
  title: Schema.String,
  description: Schema.String,
  revision: Schema.String,
  createdAt: optional(NonNegativeInt),
  updatedAt: NonNegativeInt,
  sourceSessionID: optional(Schema.String),
  parentID: optional(ID),
  parentTitle: optional(Schema.String),
  deletedAt: optional(NonNegativeInt),
  status: optional(Schema.Literals(["draft", "ready", "inactive"])),
  path: optional(Schema.String),
  size: optional(NonNegativeInt),
  image: optional(Image),
  nodes: optional(NonNegativeInt),
  publishedRevision: optional(Schema.String),
  searchMatch: optional(Schema.Struct({
    field: Schema.Literals(["title", "description", "path", "content"]),
    snippet: Schema.String,
    line: optional(NonNegativeInt),
  })),
}).annotate({ identifier: "Workbench.Summary" })

export interface Listing extends Schema.Schema.Type<typeof Listing> {}
export const Listing = Schema.Struct({
  items: Schema.Array(Summary),
  cursor: optional(Schema.String),
}).annotate({ identifier: "Workbench.Listing" })

export const LibraryMutation = Schema.Struct({
  id: ID,
  expectedRevision: Schema.String,
  action: Schema.Literals(["trash", "restore", "record-version", "restore-version"]),
  revision: optional(Schema.String),
}).annotate({ identifier: "Workbench.LibraryMutation" })
export type LibraryMutation = typeof LibraryMutation.Type

export const LibraryUpload = Schema.Struct({
  filename: Schema.String,
  base64: Schema.String,
  id: optional(ID),
  expectedRevision: optional(Schema.String),
  parentID: optional(ID),
  sourceSessionID: optional(Schema.String),
  referencePhoto: optional(Schema.Boolean),
}).annotate({ identifier: "Workbench.LibraryUpload" })
export type LibraryUpload = typeof LibraryUpload.Type

export interface Publication extends Schema.Schema.Type<typeof Publication> {}
export const Publication = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  revision: optional(Schema.String),
  publishedAt: optional(NonNegativeInt),
}).annotate({
  identifier: "Workbench.Publication",
})

export interface NodeTrace extends Schema.Schema.Type<typeof NodeTrace> {}
export const NodeTrace = Schema.Struct({
  node: NodeID,
  title: Schema.String,
  scope: Schema.String,
  status: Schema.Literals(["running", "completed", "failed", "skipped", "killed"]),
  detail: optional(Schema.String),
  address: optional(Schema.String),
  kind: optional(NodeKind),
  startedAt: optional(NonNegativeInt),
  input: optional(Schema.String),
  output: optional(Schema.String),
  inputSize: optional(NonNegativeInt),
  outputSize: optional(NonNegativeInt),
  tokenCount: optional(NonNegativeInt),
  time: NonNegativeInt,
}).annotate({ identifier: "Workbench.NodeTrace" })

export interface RunOrigin extends Schema.Schema.Type<typeof RunOrigin> {}
export const RunOrigin = Schema.Struct({
  itemID: ID,
  revision: Schema.String,
  mode: optional(Schema.Literals(["draft", "published"])),
  conversationID: optional(Schema.String),
  execution: optional(Schema.Literals(["graph", "node"])),
  title: optional(Schema.String),
  steps: optional(Schema.Array(Schema.Struct({ id: NodeID, title: Schema.String }))),
}).annotate({ identifier: "Workbench.RunOrigin" })

export * as Workbench from "./workbench"
