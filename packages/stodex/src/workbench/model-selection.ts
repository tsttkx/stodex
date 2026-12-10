import { Catalog } from "@stodex-ai/core/catalog"
import { SessionStore } from "@stodex-ai/core/session/store"
import { Tool } from "@stodex-ai/core/tool/tool"
import { taskFor } from "@stodex-ai/schema/model"
import type { Workbench } from "@stodex-ai/schema/workbench"
import { Effect } from "effect"

/** Use the same location catalog and host-relative model IDs as the node runner. */
export function checkCanvasModels(graph: Workbench.Workflow, context: Tool.Context, catalog: Catalog.Interface, sessions: SessionStore.Interface) {
  return Effect.gen(function* () {
    const nodes = [graph, ...Object.values(graph.scopes ?? {})].flatMap(scope => scope.nodes)
      .filter(node => (node.kind === "agent" || node.kind === "llm") && node.config?.model)
    if (!nodes.length) return
    const available = yield* catalog.model.available()
    let provider = context.model?.providerID
    if (!provider && nodes.some(node => !node.config!.model!.includes("/"))) {
      const assistant = yield* sessions.message(context.assistantMessageID)
      provider = (assistant?.message.type === "assistant" ? assistant.message.model : undefined)?.providerID ??
        (yield* sessions.get(context.sessionID))?.model?.providerID
    }
    const issues = nodes.flatMap(node => {
      const id = node.config!.model!
      const model = available.find(model => id.includes("/") ? model.providerID + "/" + model.id === id :
        model.id === id && (!provider || model.providerID === provider))
      if (!model) return [`${node.id} (${node.title}): model "${id}" is not enabled for this project.`]
      const task = taskFor(model.compat?.stodexTask, model.capabilities.output.includes("video"), model.capabilities.output.includes("image"))
      return task === "chat" ? [] : [`${node.id} (${node.title}): "${id}" is a ${task} model; this node requires a chat model.`]
    })
    if (issues.length) return yield* new Tool.Failure({ message: issues.join("\n") +
      '\nUse call_model(action="list", query="chat") and set config.model to an exact returned provider/model ID, or omit it to inherit.' })
  })
}
