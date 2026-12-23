export * as MediaModels from "./media-models"

import { randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { Schema } from "effect"
import { Flock } from "@stodex-ai/core/util/flock"
import type { Global } from "@stodex-ai/core/global"
import { personalPluginId } from "@stodex-ai/core/plugin/marketplace"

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

// Installed versions of Video Agent Kit read an absolute model path from a
// profile and resolve whisper-cli on PATH. Keep that fallback local to this
// child process. Do not install into the user's PATH or overwrite preferences.
export async function localTranscription(
  paths: Pick<Global.Interface, "home" | "data" | "cache">,
  script: string,
  executable = process.execPath,
) {
  if (path.basename(executable).toLowerCase() !== "stodex-cli.exe" || !path.isAbsolute(script)) return
  const folder = path.resolve(path.dirname(script), "../..")
  const id = personalPluginId(paths.data, folder)
  if (!id || !/^stodex-video-agent-kit-[a-f0-9]{16}$/.test(id)) return
  if (!/^source\/mcp\/(video_edit|runtime)\.py$/.test(path.relative(folder, script).replaceAll("\\", "/"))) return
  const runtime = path.join(path.dirname(executable), "transcription")
  const model = path.join(runtime, "ggml-base.bin")
  const missing = (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  }
  if (await lstat(file(paths.data)).catch(missing)) return
  if (!(await lstat(runtime).catch(missing))?.isDirectory()) return
  for (const name of ["whisper-cli.exe", "whisper.dll", "ggml.dll", "ggml-base.dll", "ggml-cpu.dll", "ggml-base.bin"]) {
    const info = await lstat(path.join(runtime, name)).catch(missing)
    if (!info?.isFile() || !info.size) return
  }
  const local = await readFile(path.join(paths.home, ".stodex/video-agent-kit.json"), "utf8").catch(missing)
  if (local !== undefined) {
    const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
      whisper_cli: Schema.optional(Schema.String),
      whisper_models: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    })))
    const settings = decode(local)
    if (settings.whisper_cli || settings.whisper_models?.small) return
  }
  const profile = path.join(paths.cache, "transcription-" + Bun.hash(model) + ".json")
  const content = JSON.stringify({ transcription: { ...initial, model }, speech: initial })
  // Only the bundled defaults go here. Never copy a user's API credentials.
  await mkdir(paths.cache, { recursive: true, mode: 0o700 })
  const temporary = profile + "." + randomUUID() + ".tmp"
  await writeFile(temporary, content, { flag: "wx", mode: 0o600 })
  await rename(temporary, profile).finally(() => rm(temporary, { force: true }))
  return { runtime, profile }
}

export function configureTranscription(env: Record<string, string>, speech: { runtime: string; profile: string }) {
  // The MCP stdio transport adds its own uppercase PATH before merging this
  // environment. Windows may pick that value over a separately supplied Path.
  const keys = Object.keys(env).filter(key => key.toUpperCase() === "PATH")
  const search = keys.map(key => env[key]).at(-1)
  for (const key of keys) delete env[key]
  env.PATH = search ? speech.runtime + path.delimiter + search : speech.runtime
  env.STODEX_MEDIA_MODELS = speech.profile
  env.NoDefaultCurrentDirectoryInExePath = "1"
}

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
