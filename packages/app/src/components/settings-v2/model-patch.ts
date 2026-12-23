import type { Config, ProviderConfig } from "@stodex-ai/sdk/v2/client"

type Endpoint = NonNullable<Config["models"]>[number]

export const legacyFormat = {
  openai_chat: "@ai-sdk/openai-compatible",
  openai_responses: "@ai-sdk/openai",
  anthropic_messages: "@ai-sdk/anthropic",
}
export const localID = (name: string) => (name.trim() || "OpenAI Compatible").toLocaleLowerCase("en-US")

// A single provider name can cover several independent connections. Never borrow a key
// from whichever model happens to be listed first.
export function modelConnections(entries: Endpoint[], provider?: ProviderConfig) {
  const base = provider?.options?.baseURL ?? provider?.api
  const key = provider?.options?.apiKey
  const matches = entries.filter((entry) =>
    (!base || entry.baseUrl === base) &&
    (!provider?.npm || legacyFormat[entry.apiFormat] === provider.npm) &&
    (!key || entry.apiKey === key),
  )
  const first = matches[0]
  return matches.every((entry) =>
    entry.baseUrl === first.baseUrl &&
    entry.apiFormat === first.apiFormat &&
    entry.catalogProvider === first.catalogProvider &&
    entry.apiKey === first.apiKey,
  ) ? matches : []
}

export function modelPatch(
  config: Config,
  providerID: string,
  definitions: NonNullable<ProviderConfig["models"]>,
  conflict = "Cannot determine a unique connection for this provider.",
): Config {
  const provider = { [providerID]: { models: definitions } }
  const entries = config.models ?? []
  const matches = entries.filter((item) => localID(item.providerName) === providerID)
  if (!matches.length) return { provider }
  const connection = modelConnections(matches, config.provider?.[providerID])[0]

  // Explicit model endpoints replace the provider catalog. Keep new IDs in both representations.
  const models = entries.map((item) => {
    if (!matches.includes(item) || !Object.hasOwn(definitions, item.model)) return item
    const context = definitions[item.model].limit?.context
    return context && context !== item.contextWindow ? { ...item, contextWindow: context } : item
  })
  for (const [model, definition] of Object.entries(definitions)) {
    if (matches.some((item) => item.model === model)) continue
    if (!connection) throw new Error(conflict)
    if (models.some((item) => localID(item.providerName) === providerID && item.model.trim().toLowerCase() === model.toLowerCase()))
      throw new Error("A model with this ID already exists with different capitalization.")
    models.push({
      providerName: connection.providerName,
      catalogProvider: connection.catalogProvider,
      apiFormat: connection.apiFormat,
      baseUrl: connection.baseUrl,
      apiKey: connection.apiKey,
      model,
      ...(definition.limit && { contextWindow: definition.limit.context }),
      ...(definition.thinking && { effort: definition.thinking.efforts }),
    })
  }
  return models.length === entries.length && models.every((item, index) => item === entries[index])
    ? { provider }
    : { provider, models }
}
