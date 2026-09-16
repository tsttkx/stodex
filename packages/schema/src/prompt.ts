import { Schema } from "effect"
import { Model } from "./model"
import { NonNegativeInt, optional } from "./schema"
import { statics } from "./schema"

export const Thinking = Schema.Union([
  Schema.Struct({ type: Schema.Literal("adaptive") }),
  Schema.Struct({ type: Schema.Literal("disabled") }),
  Schema.Struct({
    type: Schema.Literal("enabled"),
    budgetTokens: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
])
  .pipe(Schema.toTaggedUnion("type"))
  .annotate({ identifier: "Prompt.Thinking" })
export type Thinking = typeof Thinking.Type

export const Execution = Schema.Struct({
  interactive: Schema.Boolean.pipe(optional),
  maxTurns: NonNegativeInt.pipe(optional),
  maxBudgetUsd: Schema.Finite.check(Schema.isGreaterThan(0)).pipe(optional),
  taskBudget: Schema.Int.check(Schema.isGreaterThan(0)).pipe(optional),
  fallbackModel: Model.Ref.pipe(optional),
  thinking: Thinking.pipe(optional),
  effort: Schema.Literals(["low", "medium", "high", "max"]).pipe(optional),
}).annotate({ identifier: "Prompt.Execution" })
export interface Execution extends Schema.Schema.Type<typeof Execution> {}

export interface OutputFormatText extends Schema.Schema.Type<typeof OutputFormatText> {}
export const OutputFormatText = Schema.Struct({
  type: Schema.Literal("text"),
}).annotate({ identifier: "Prompt.OutputFormat.Text" })

export interface OutputFormatJsonSchema extends Schema.Schema.Type<typeof OutputFormatJsonSchema> {}
export const OutputFormatJsonSchema = Schema.Struct({
  type: Schema.Literal("json_schema"),
  schema: Schema.Record(Schema.String, Schema.Unknown).annotate({ identifier: "JSONSchema" }),
  retryCount: NonNegativeInt.pipe(optional),
}).annotate({ identifier: "Prompt.OutputFormat.JsonSchema" })

export const OutputFormat = Schema.Union([OutputFormatText, OutputFormatJsonSchema])
  .pipe(Schema.toTaggedUnion("type"))
  .annotate({ identifier: "Prompt.OutputFormat" })
export type OutputFormat = OutputFormatText | OutputFormatJsonSchema

export interface Source extends Schema.Schema.Type<typeof Source> {}
export const Source = Schema.Struct({
  start: Schema.Finite,
  end: Schema.Finite,
  text: Schema.String,
}).annotate({ identifier: "Prompt.Source" })

export interface FileAttachment extends Schema.Schema.Type<typeof FileAttachment> {}
export const FileAttachment = Schema.Struct({
  uri: Schema.String,
  mime: Schema.String,
  origin: Schema.Literals(["file", "at-mention", "mcp-resource"]).pipe(optional),
  name: Schema.String.pipe(optional),
  description: Schema.String.pipe(optional),
  blocks: Schema.Array(Schema.String).pipe(optional),
  pageCount: Schema.Finite.pipe(optional),
  fileSize: Schema.Finite.pipe(optional),
  source: Source.pipe(optional),
})
  .annotate({ identifier: "Prompt.FileAttachment" })
  .pipe(
    statics((schema) => ({
      create: (input: FileAttachment) =>
        schema.make({
          uri: input.uri,
          mime: input.mime,
          origin: input.origin,
          name: input.name,
          description: input.description,
          blocks: input.blocks,
          pageCount: input.pageCount,
          fileSize: input.fileSize,
          source: input.source,
        }),
    })),
  )

export interface AgentAttachment extends Schema.Schema.Type<typeof AgentAttachment> {}
export const AgentAttachment = Schema.Struct({
  name: Schema.String,
  source: Source.pipe(optional),
}).annotate({ identifier: "Prompt.AgentAttachment" })

export interface Prompt extends Schema.Schema.Type<typeof Prompt> {}
export interface Subtask extends Schema.Schema.Type<typeof Subtask> {}
export const Subtask = Schema.Struct({
  agent: Schema.String,
  description: Schema.String,
  prompt: Schema.String,
  model: Model.Ref.pipe(optional),
  command: Schema.String.pipe(optional),
}).annotate({ identifier: "Prompt.Subtask" })

export const Prompt = Schema.Struct({
  text: Schema.String,
  subtask: Subtask.pipe(optional),
  files: Schema.Array(FileAttachment).pipe(optional),
  agents: Schema.Array(AgentAttachment).pipe(optional),
  additionalDirectories: Schema.Array(Schema.String).pipe(optional),
  additionalDirectoryInstructions: Schema.Boolean.pipe(optional),
  format: OutputFormat.pipe(optional),
  system: Schema.String.pipe(optional),
  tools: Schema.Record(Schema.String, Schema.Boolean).pipe(optional),
  execution: Execution.pipe(optional),
})
  .annotate({ identifier: "Prompt" })
  .pipe(
    statics((schema) => ({
      equivalence: Schema.toEquivalence(schema),
      fromUserMessage: (
        input: Pick<
          Prompt,
          | "text"
          | "subtask"
          | "files"
          | "agents"
          | "additionalDirectories"
          | "additionalDirectoryInstructions"
          | "format"
          | "system"
          | "tools"
          | "execution"
        >,
      ) =>
        schema.make({
          text: input.text,
          ...(input.subtask === undefined ? {} : { subtask: input.subtask }),
          ...(input.files === undefined ? {} : { files: input.files }),
          ...(input.agents === undefined ? {} : { agents: input.agents }),
          ...(input.additionalDirectories === undefined
            ? {}
            : { additionalDirectories: input.additionalDirectories }),
          ...(input.additionalDirectoryInstructions === undefined
            ? {}
            : { additionalDirectoryInstructions: input.additionalDirectoryInstructions }),
          ...(input.format === undefined ? {} : { format: input.format }),
          ...(input.system === undefined ? {} : { system: input.system }),
          ...(input.tools === undefined ? {} : { tools: input.tools }),
          ...(input.execution === undefined ? {} : { execution: input.execution }),
        }),
    })),
  )
