import { Model } from "@opencode-ai/schema/model"
import { Provider } from "./provider"

/** Adapt the execution catalog to the existing TUI provider contract. */
export function projectCatalogModel(model: Model.Info, previous?: Provider.Model): Provider.Model {
  return {
    id: model.id,
    providerID: model.providerID,
    name: model.name,
    family: model.family,
    api: {
      id: model.api.id,
      npm: model.api.type === "aisdk" ? model.api.package : (previous?.api.npm ?? "@ai-sdk/openai-compatible"),
      url: model.api.url ?? previous?.api.url ?? "",
    },
    capabilities: {
      temperature: previous?.capabilities.temperature ?? false,
      reasoning: model.capabilities.reasoning ?? model.thinking !== undefined,
      attachment: model.capabilities.input.some((item) => item !== "text"),
      toolcall: model.capabilities.tools,
      interleaved: previous?.capabilities.interleaved ?? false,
      input: {
        text: model.capabilities.input.includes("text"),
        image: model.capabilities.input.includes("image"),
        audio: model.capabilities.input.includes("audio"),
        video: model.capabilities.input.includes("video"),
        pdf: model.capabilities.input.includes("pdf"),
      },
      output: {
        text: model.capabilities.output.includes("text"),
        image: model.capabilities.output.includes("image"),
        audio: model.capabilities.output.includes("audio"),
        video: model.capabilities.output.includes("video"),
        pdf: model.capabilities.output.includes("pdf"),
      },
    },
    thinking: model.thinking && structuredClone({ ...model.thinking, efforts: [...model.thinking.efforts] }),
    requestModelId: model.requestModelId,
    omitMaxOutputTokens: model.omitMaxOutputTokens,
    autoCompactTokens: model.autoCompactTokens,
    limit: { ...model.limit },
    cost: {
      input: model.cost[0]?.input ?? 0,
      output: model.cost[0]?.output ?? 0,
      cache: { ...model.cost[0]?.cache, read: model.cost[0]?.cache.read ?? 0, write: model.cost[0]?.cache.write ?? 0 },
    },
    status: model.status,
    options: {
      ...Object.fromEntries(Object.entries(model.request.body).filter(([key]) => key !== "apiKey")),
      ...(model.request.variant && model.variants.some((variant) => variant.id === model.request.variant)
        ? { effort: model.request.variant }
        : {}),
    },
    headers: {},
    release_date: model.time.released > 0 ? new Date(model.time.released).toISOString().slice(0, 10) : "",
    variants: Object.fromEntries(model.variants.map((variant) => [variant.id, { ...variant.body }])),
  }
}

export * as CatalogProjection from "./catalog-projection"
