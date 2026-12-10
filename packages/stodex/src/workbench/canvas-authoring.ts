import { Schema } from "effect"
import { Workbench } from "@stodex-ai/schema/workbench"

// Authoring tools should report misspelled configuration keys instead of saving
// a graph in which the model's requested settings silently disappeared.
export const CanvasFields = {
  title: Schema.String,
  description: Schema.String,
  data: Workbench.Workflow.annotate({ parseOptions: { onExcessProperty: "error" } }),
}
export const CanvasNodeChanges = Schema.Array(Schema.Struct({
  id: Workbench.NodeID,
  kind: Schema.optional(Workbench.NodeKind),
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  prompt: Schema.optional(Schema.String),
  agent: Schema.optional(Schema.String),
  config: Schema.optional(Schema.Record(Schema.String, Schema.Json).annotate({
    description: "Changed configuration keys. Objects merge recursively, arrays replace the old array, and null removes a key. When changing the node kind, supply the complete configuration for the new kind.",
  })),
}).annotate({ parseOptions: { onExcessProperty: "error" } })).check(Schema.isMinLength(1), Schema.isMaxLength(64))
export const canvasConfigurationHelp =
  'config.maxTokens is optional and is the TOTAL output + reasoning token budget across ALL turns of that node, not a per-response limit. Workflows have no automatic cumulative token cap. Unless the user requests a node budget, omit maxTokens; do not invent a cap such as 16000 for a desktop task. If the user requests no limit, remove existing node caps with nodeChanges config:{maxTokens:null}. Preserve explicit user budgets otherwise and explain any configured cap when reporting the saved workflow. ' +
  'Use call_model with action:"list" for configured provider/model IDs, tasks and media_controls. Use ToolSearch to find registered tools and their parameters. On an Agent node set config.allowedTools to exact tool names (omit to inherit; [] allows no ordinary tools); a Tool node selects one config.tool. ' +
  'For Code nodes put source in node.prompt and map names in config.references, e.g. {"plot":"n_start.plot"}. JavaScript reads inputs.plot (or const { plot } = inputs), JavaScript-main calls main(inputs), and Python uses def main(plot). config.input is a variable path, never source code. Use an Agent for desktop, filesystem, command or network work.'

/** Apply edits by globally unique node ID, including loop and iteration bodies. */
export function changeCanvasNodes(workflow: Workbench.Workflow, changes: typeof CanvasNodeChanges.Type): Workbench.Workflow {
  const pending = new Map(changes.map(change => [change.id, change]))
  if (pending.size !== changes.length) throw new Error("Specify each node ID only once in nodeChanges")
  const edit = (nodes: readonly Workbench.Node[]) => nodes.map(node => {
    const change = pending.get(node.id)
    if (!change) return node
    pending.delete(node.id)
    const retype = change.kind !== undefined && change.kind !== node.kind
    if (retype && !change.config) throw new Error(`${node.id}: supply the new kind's complete config ({} if empty) when changing kind`)
    if (Object.keys(change).every(key => key === "id" || key === "config") && !Object.keys(change.config ?? {}).length)
      throw new Error(`${node.id}: supply a node property or configuration key to change`)
    if (!change.config) return { ...node, ...change, config: node.config }
    for (const key of Object.keys(change.config))
      if (!Object.hasOwn(Workbench.NodeConfig.fields, key)) throw new Error(`${node.id}: unknown node configuration key "${key}"`)
    const config = Schema.decodeUnknownResult(Workbench.NodeConfig)(retype ? change.config : mergeNodeConfig(node.config, change.config), { onExcessProperty: "error" })
    if (config._tag === "Failure") throw new Error(`${node.id}.config: ${config.failure.message}`)
    return { ...node, ...change, config: config.success }
  })
  const nodes = edit(workflow.nodes)
  const scopes = workflow.scopes && Object.fromEntries(Object.entries(workflow.scopes).map(([id, graph]) => [id, {
    ...graph, nodes: edit(graph.nodes),
  }]))
  if (pending.size) throw new Error("Unknown canvas node ID: " + [...pending.keys()].join(", "))
  return { ...workflow, nodes, ...(scopes && { scopes }) }
}

function mergeNodeConfig(previous: unknown, patch: Schema.Json): unknown {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return patch
  const source: Record<string, unknown> = previous && typeof previous === "object" && !Array.isArray(previous) ? Object.fromEntries(Object.entries(previous)) : {}
  return Object.fromEntries([
    ...Object.entries(source).filter(([key]) => !Object.hasOwn(patch, key)),
    ...Object.entries(patch).filter(([, value]) => value !== null).map(([key, value]) => [key, mergeNodeConfig(source[key], value)]),
  ])
}
