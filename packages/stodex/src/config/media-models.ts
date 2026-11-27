export * as MediaModels from "./media-models"

import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { Schema } from "effect"
import { Flock } from "@stodex-ai/core/util/flock"

export const Task = Schema.Literals(["video", "transcription", "speech"])
const fields = {
  mode: Schema.Literals(["local", "api"]),
  baseURL: Schema.String,
  model: Schema.String,
  voice: Schema.String,
}
const Stored = Schema.Struct({ ...fields, apiKey: Schema.optional(Schema.String) })
const View = Schema.Struct({ ...fields, hasKey: Schema.Boolean })
export const Settings = Schema.Struct({ video: Schema.optional(View), transcription: View, speech: View })
export const Update = Schema.Struct({
  task: Task,
  ...fields,
  apiKey: Schema.optional(Schema.String),
  clearKey: Schema.optional(Schema.Boolean),
})
export class Error extends Schema.TaggedErrorClass<Error>()(
  "MediaModelSettingsError",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

const Document = Schema.Struct({ video: Schema.optional(Stored), transcription: Stored, speech: Stored })
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Document))
const initial = { mode: "local" as const, baseURL: "", model: "", voice: "" }
export const file = (data: string) => path.join(data, "media-models.json")

async function read(data: string): Promise<typeof Document.Type> {
  const raw = await readFile(file(data), "utf8").catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e
  })
  if (raw !== undefined) return decode(raw)
  return { transcription: { ...initial, model: "small" }, speech: initial }
}

function view(row: typeof Stored.Type) {
  return { mode: row.mode, model: row.model, baseURL: row.baseURL, voice: row.voice, hasKey: !!row.apiKey }
}

export async function get(data: string) {
  return settingsView(await read(data))
}

function settingsView(stored: typeof Document.Type): typeof Settings.Type {
  // Older versions also wrote an empty local video profile when saving an audio setting.
  const video = stored.video
  return {
    ...(video && (video.mode === "api" || video.baseURL || video.model) ? { video: view(video) } : {}),
    transcription: view(stored.transcription),
    speech: view(stored.speech),
  }
}

export async function update(data: string, input: typeof Update.Type) {
  const endpoint = input.baseURL.trim().replace(/\/+$/, "")
  const url = endpoint ? URL.parse(endpoint) : undefined
  const loopback = !!url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  if (
    endpoint &&
    (!url ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)))
  )
    throw new Error({ message: "Use HTTPS or a local HTTP endpoint." })
  if (input.mode === "api" && (!url || !input.model.trim()))
    throw new Error({ message: "An API address and a model ID are required." })
  if (input.mode === "local" && endpoint && (input.task !== "video" || !loopback))
    throw new Error({ message: "Use a loopback address for local video generation." })
  if (
    [input.model, input.voice, input.apiKey ?? "", endpoint].some(
      (value) => value.length > 4096 || /[\x00-\x1f]/.test(value),
    )
  )
    throw new Error({ message: "Invalid model setting." })
  await mkdir(data, { recursive: true })
  return Flock.withLock("media-models:" + file(data), async () => {
    const previous: typeof Document.Type = await read(data)
    const old = previous[input.task]
    // Credentials are scoped to both endpoint and mode. Changing either invalidates a saved key.
    const apiKey =
      input.mode === "api" && !input.clearKey
        ? input.apiKey?.trim() || (old?.mode === "api" && old.baseURL === endpoint ? old.apiKey : undefined)
        : undefined
    const next = {
      ...previous,
      [input.task]: {
        mode: input.mode,
        model: input.model.trim(),
        voice: input.voice.trim(),
        baseURL: endpoint,
        apiKey,
      },
    }
    const temp = file(data) + "." + randomUUID()
    try {
      await writeFile(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 })
      await rename(temp, file(data))
    } finally {
      await rm(temp, { force: true })
    }
    return settingsView(next)
  })
}
