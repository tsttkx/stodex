#!/usr/bin/env bun

import path from "path"
import { rename } from "fs/promises"
import { Schema } from "effect"
import { ModelsDev } from "../src/models-dev"

const dataPath = path.join(import.meta.dirname, "../data/models-dev.json")
const metadataPath = path.join(import.meta.dirname, "../data/models-dev.meta.json")
const sourceUrl = `${process.env.OPENCODE_MODELS_URL || "https://models.dev"}/api.json`
const check = process.argv.includes("--check")
const fromIndex = process.argv.indexOf("--from")
const sourcePath = fromIndex === -1 ? undefined : process.argv[fromIndex + 1]
if (fromIndex !== -1 && !sourcePath) throw new Error("--from requires a local models.dev JSON path")
const text = check
  ? await Bun.file(dataPath).text()
  : sourcePath
    ? await Bun.file(path.resolve(sourcePath)).text()
  : await fetch(sourceUrl, { headers: { "User-Agent": "stodex-models-snapshot" } }).then((response) => {
      if (!response.ok) throw new Error(`Failed to download models.dev: HTTP ${response.status}`)
      return response.text()
    })
const raw: unknown = JSON.parse(text)
const catalog = Schema.decodeUnknownSync(Schema.Record(Schema.String, ModelsDev.Provider))(raw)
const providers = Object.entries(catalog)
const provider = providers.find(([id, item]) => id !== item.id)
if (provider) throw new Error(`Provider key '${provider[0]}' does not match id '${provider[1].id}'`)
const model = providers.flatMap(([providerID, item]) =>
  Object.entries(item.models).flatMap(([id, value]) =>
    id === value.id ? [] : [{ providerID, key: id, id: value.id }],
  ),
)[0]
if (model) throw new Error(`Model key '${model.providerID}/${model.key}' does not match id '${model.id}'`)
if (providers.length === 0) throw new Error("Model catalog is empty")

const content = check ? text : `${JSON.stringify(raw, null, 2)}\n`
const metadata = {
  schemaVersion: 1,
  sourceUrl,
  hash: new Bun.CryptoHasher("sha256").update(JSON.stringify(raw)).digest("hex"),
  providerCount: providers.length,
  modelCount: providers.reduce((count, [, item]) => count + Object.keys(item.models).length, 0),
  fetchedAt: new Date().toISOString(),
}

if (check) {
  const current = await Bun.file(metadataPath).json()
  for (const key of ["schemaVersion", "sourceUrl", "hash", "providerCount", "modelCount"] as const) {
    if (current[key] !== metadata[key]) throw new Error(`models.dev metadata mismatch: ${key}`)
  }
  console.log(`Validated ${metadata.providerCount} providers and ${metadata.modelCount} models`)
  process.exit(0)
}

const suffix = `${process.pid}.${Date.now()}.tmp`
await Bun.write(`${dataPath}.${suffix}`, content)
await Bun.write(`${metadataPath}.${suffix}`, `${JSON.stringify(metadata, null, 2)}\n`)
await rename(`${dataPath}.${suffix}`, dataPath)
await rename(`${metadataPath}.${suffix}`, metadataPath)
console.log(`Updated ${metadata.providerCount} providers and ${metadata.modelCount} models from ${sourcePath ?? sourceUrl}`)
