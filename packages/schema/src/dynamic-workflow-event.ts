export * as DynamicWorkflowEvent from "./dynamic-workflow-event"

import { Schema } from "effect"
import { define, inventory } from "./event"

const Updated = define({
  type: "dynamic-workflow.updated",
  schema: {
    directory: Schema.String,
    runId: Schema.String,
  },
})

export const Event = { Updated, Definitions: inventory(Updated) }
