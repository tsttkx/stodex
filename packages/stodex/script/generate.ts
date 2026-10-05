import path from "path"

const dir = path.resolve(import.meta.dirname, "..")

process.chdir(dir)

export const modelsData = await Bun.file(
  process.env.MODELS_DEV_API_JSON ?? path.resolve(import.meta.dirname, "../../core/data/models-dev.json"),
).text()
console.log("Loaded bundled models.dev snapshot")
