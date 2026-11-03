import { Schema } from "effect"
import { WORKFLOW_DIR_NAME } from "@stodex-ai/workflow-engine/named"

export const Parameters = Schema.Struct({
  script: Schema.optional(Schema.String).annotate({ description: "Self-contained JavaScript workflow source" }),
  name: Schema.optional(Schema.String).annotate({
    description: `Named workflow from ${WORKFLOW_DIR_NAME}`,
  }),
  scriptPath: Schema.optional(Schema.String).annotate({ description: "Workflow script path inside the project" }),
  args: Schema.optional(Schema.Unknown).annotate({ description: "JSON value exposed to the script as args" }),
  resumeFromRunId: Schema.optional(Schema.String).annotate({ description: "Resume a previous run from its journal" }),
  description: Schema.optional(Schema.String).annotate({ description: "Short invocation description" }),
  title: Schema.optional(Schema.String).annotate({
    description:
      "English Workflow name for legacy scripts without meta.name. For scripts with meta, use the same name; put the summary in description.",
  }),
  maxConcurrency: Schema.optional(Schema.Number).annotate({
    description: "Maximum concurrent agent calls, from 1 to 16. Defaults to 3",
  }),
})
