import type { Model, ModelV2Info, ProviderConfig } from "@stodex-ai/sdk/v2/client"
import { taskFor } from "@stodex-ai/schema/model"

type Definition = NonNullable<ProviderConfig["models"]>[string]

export function modelTask(stored?: Definition, catalog?: Model) {
  return taskFor(stored?.compat?.stodexTask,
    stored?.modalities?.output?.includes("video") ?? catalog?.capabilities?.output?.video,
    stored?.modalities?.output?.includes("image") ?? catalog?.capabilities?.output?.image)
}

export function runtimeModelTask(model: Pick<ModelV2Info, "compat" | "capabilities">) {
  return taskFor(model.compat?.stodexTask, model.capabilities.output.includes("video"), model.capabilities.output.includes("image"))
}
