export function parseWebModelCommand(text: string) {
  const match = text.trim().match(/^\/(?:model|models)(?:\s+([\s\S]*))?$/i)
  if (!match) return
  return { arguments: match[1]?.trim() ?? "" }
}

export function resolveWebModel<T extends { id: string; name: string; provider: { id: string } }>(
  models: T[],
  requested: string,
) {
  if (requested === "default") return { selection: undefined }
  const model = models.find((model) =>
    `${model.provider.id}/${model.id}` === requested ||
    model.id === requested ||
    model.name.toLowerCase() === requested.toLowerCase(),
  )
  if (!model) return { error: `Model '${requested}' is not available` }
  return { selection: { providerID: model.provider.id, modelID: model.id } }
}
