export * as CallModelTool from "./call-model"

import { LLM, LLMClient, LLMEvent, type ContentPart } from "@stodex-ai/llm"
import { Effect, Layer, Schema } from "effect"
import { Headers } from "effect/unstable/http"
import { open, link, unlink } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { Catalog } from "../catalog"
import { makeLocationNode } from "../effect/app-node"
import { llmClient } from "../effect/app-node-platform"
import { LocationMutation } from "../location-mutation"
import { PermissionV2 } from "../permission"
import { SessionRunnerModel } from "../session/runner/model"
import { SessionStore } from "../session/store"
import { Tool } from "./tool"
import { ReadToolFileSystem } from "./read-filesystem"
import { ToolRegistry } from "./registry"
import { Tools } from "./tools"

const Input = Schema.Struct({
  action: Schema.Literals(["list", "chat", "image", "speech", "transcription", "video", "video_status"]),
  model: Schema.optional(Schema.String.annotate({ description: "Exact provider/model reference returned by list." })),
  query: Schema.optional(Schema.String.annotate({ description: "Filter list by ID, name or task." })),
  prompt: Schema.optional(Schema.String),
  input_file: Schema.optional(
    Schema.String.annotate({
      description:
        "Local chat attachment, audio to transcribe, or a PNG/JPEG/WebP reference for image or video generation.",
    }),
  ),
  output_file: Schema.optional(
    Schema.String.annotate({
      description: "New .png for image generation, .mp3 for speech, or .mp4 for a completed video.",
    }),
  ),
  voice: Schema.optional(Schema.String),
  job: Schema.optional(Schema.String),
  seconds: Schema.optional(
    Schema.Int.check(Schema.isGreaterThan(0)).annotate({
      description:
        "Requested shot duration in seconds when starting video generation. Omit to use the provider default.",
    }),
  ),
  size: Schema.optional(
    Schema.String.check(Schema.isPattern(/^[1-9]\d*x[1-9]\d*$/)).annotate({
      description:
        "Requested image or video dimensions as WIDTHxHEIGHT, for example 720x1280. Use a size supported by the selected model.",
    }),
  ),
})
const mime: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
}
const failure = (message: string) => new Tool.Failure({ message })
const tasks = new Set(["chat", "image", "video", "speech", "transcription"])
const referenceTypes = new Set(["image/png", "image/jpeg", "image/webp"])
const maxImageBytes = 25_000_000

export const make = Effect.gen(function* () {
  const catalog = yield* Catalog.Service
  const models = yield* SessionRunnerModel.Service
  const sessions = yield* SessionStore.Service
  const client = yield* LLMClient.Service
  const permission = yield* PermissionV2.Service
  const paths = yield* LocationMutation.Service
  return Tool.make({
    description:
      "Delegate a task to another configured model while keeping the conversation model. List available models and their tasks first. Use chat for analysis, image to generate a PNG, speech for MP3, transcription for audio to text, and video then video_status for MP4. Image and video generation accept an optional reference image for models with image input. Pass only the information needed for the task.",
    searchHint:
      "call configured model delegate consult generate image video audio speech transcribe 调用其他模型 图片生成 视频生成 语音转写 配音",
    input: Input,
    output: Schema.String,
    toModelOutput: ({ output }) => [{ type: "text", text: output }],
    execute: (input, context) =>
      Effect.gen(function* () {
        const all = yield* catalog.model.available()
        const task = (model: (typeof all)[number]) => {
          const value = model.compat?.stodexTask
          if (typeof value === "string" && tasks.has(value)) return value
          if (model.capabilities.output.includes("video")) return "video"
          return model.capabilities.output.includes("image") ? "image" : "chat"
        }
        if (input.action === "list") {
          const query = input.query?.trim().toLowerCase() ?? ""
          const entries = all
            .map((m) => ({
              model: m.providerID + "/" + m.id,
              name: m.name,
              task: task(m),
              input: m.capabilities.input,
            }))
            .filter((m) => !query || [m.model, m.name, m.task].some((v) => v.toLowerCase().includes(query)))
            .sort((a, b) => Number(b.task !== "chat") - Number(a.task !== "chat"))
          return JSON.stringify({ total: entries.length, models: entries.slice(0, 80) })
        }
        const selected = all.find((m) => m.providerID + "/" + m.id === input.model)
        if (!selected) return yield* failure("Choose an available provider/model from list.")
        const kind = task(selected)
        if ((input.action === "video_status" ? "video" : input.action) !== kind)
          return yield* failure("This model is configured for " + kind + ". Check its use in Model settings.")
        if (["chat", "speech", "image", "video"].includes(input.action) && !input.prompt?.trim())
          return yield* failure("A prompt is required.")
        if (input.action === "transcription" && !input.input_file) return yield* failure("An audio file is required.")
        if (input.action === "speech" && !input.output_file) return yield* failure("Choose a new .mp3 output path.")
        if (input.action === "image" && !input.output_file) return yield* failure("Choose a new .png output path.")
        if (input.action === "video_status" && !/^[a-zA-Z0-9_-]{1,180}$/.test(input.job ?? ""))
          return yield* failure("A valid video job ID is required.")
        const session = yield* sessions.get(context.sessionID)
        if (!session) return yield* failure("Conversation not found.")
        const policy = context.permissionSource ?? permission
        const source = { type: "tool" as const, messageID: context.assistantMessageID, callID: context.toolCallID }
        const grant = { sessionID: context.sessionID, agent: context.agent, source }
        yield* policy.assert({ ...grant, action: "call_model", resources: [input.model!], save: [input.model!] })
        const target = yield* models.resolve({
          ...session,
          model: { providerID: selected.providerID, id: selected.id },
        })
        const attachment =
          input.input_file && ["chat", "transcription", "image", "video"].includes(input.action)
            ? yield* Effect.gen(function* () {
                const file = yield* paths.resolve({ path: input.input_file!, kind: "file" })
                const type = mime[path.extname(file.canonical).toLowerCase()]
                const reference = kind === "image" || kind === "video"
                if (
                  !type ||
                  (kind === "transcription"
                    ? !type.startsWith("audio/")
                    : !selected.capabilities.input.includes(type.split("/")[0]))
                )
                  return yield* failure("The configured model does not accept this file type.")
                if (reference && !referenceTypes.has(type))
                  return yield* failure("Choose a PNG, JPEG or WebP reference image.")
                if (file.externalDirectory)
                  yield* policy.assert({
                    ...grant,
                    ...LocationMutation.externalDirectoryPermission(file.externalDirectory),
                  })
                yield* policy.assert({ ...grant, action: "read", resources: [file.resource], save: [file.resource] })
                const bytes = yield* Effect.tryPromise({
                  try: async () => {
                    const handle = await open(file.canonical, "r")
                    try {
                      const stat = await handle.stat()
                      if (!stat.isFile() || stat.size > 25_000_000) throw new Error("Use a media file up to 25 MB.")
                      const bytes = await handle.readFile()
                      if (bytes.length > 25_000_000) throw new Error("Use a media file up to 25 MB.")
                      if (reference && ReadToolFileSystem.imageMime(bytes) !== type)
                        throw new Error("The reference image data does not match its file extension.")
                      return bytes
                    } finally {
                      await handle.close()
                    }
                  },
                  catch: (e) => Tool.executionFailure(e, "Could not read attachment"),
                })
                return { type, bytes, name: path.basename(file.canonical) }
              })
            : undefined
        const parts: ContentPart[] = [{ type: "text", text: input.prompt ?? "" }]
        if (kind === "chat" && attachment)
          parts.push({
            type: "media",
            mediaType: attachment.type,
            filename: attachment.name,
            data: "data:" + attachment.type + ";base64," + attachment.bytes.toString("base64"),
          })
        const request = LLM.request({ model: target, querySource: "side_question", prompt: parts })
        if (kind === "chat") {
          const response = yield* client.generate(request)
          if (response.events.some(LLMEvent.is.providerError) || !response.text.trim())
            return yield* failure("The target model did not return a text answer.")
          return response.text
        }
        const output =
          input.output_file &&
          (input.action === "speech" || input.action === "image" || input.action === "video_status")
            ? yield* Effect.gen(function* () {
                const file = yield* paths.resolve({ path: input.output_file!, kind: "file" })
                const extension = kind === "speech" ? ".mp3" : kind === "image" ? ".png" : ".mp4"
                if (path.extname(file.canonical).toLowerCase() !== extension)
                  return yield* failure("Choose a new output filename with the correct extension.")
                if (file.externalDirectory)
                  yield* policy.assert({
                    ...grant,
                    ...LocationMutation.externalDirectoryPermission(file.externalDirectory),
                  })
                yield* policy.assert({ ...grant, action: "edit", resources: [file.resource], save: [file.resource] })
                if (yield* Effect.promise(() => Bun.file(file.canonical).exists()))
                  return yield* failure("Choose a new output filename.")
                return file.canonical
              })
            : undefined
        const base = target.route.endpoint.baseURL
        const endpoint = base && URL.parse(base)
        if (
          !endpoint ||
          endpoint.username ||
          endpoint.password ||
          endpoint.hash ||
          endpoint.search ||
          !["http:", "https:"].includes(endpoint.protocol)
        )
          return yield* failure("Configure a valid HTTP or HTTPS provider URL in Model settings.")
        const route =
          kind === "image"
            ? attachment
              ? "/images/edits"
              : "/images/generations"
            : kind === "speech"
              ? "/audio/speech"
              : kind === "transcription"
                ? "/audio/transcriptions"
                : "/videos" + (input.job && input.action === "video_status" ? "/" + input.job : "")
        const url = endpoint.href.replace(/\/+$/, "") + route
        const method = input.action === "video_status" ? "GET" : "POST"
        const headers = yield* target.route.auth.apply({
          request,
          method,
          url,
          body: "",
          headers: Headers.fromInput(target.route.defaults.headers ?? {}),
        })
        return yield* Effect.tryPromise({
          try: async (cancel) => {
            const signal = AbortSignal.any([cancel, AbortSignal.timeout(180_000)])
            const send = async (address: string, body?: string | FormData, json = false) => {
              // fetch supplies the boundary for this particular FormData instance.
              const requestHeaders = json
                ? Headers.set(headers, "content-type", "application/json")
                : Headers.remove(headers, "content-type")
              const res = await fetch(address, {
                method: body === undefined ? "GET" : "POST",
                headers: requestHeaders,
                body,
                signal,
                redirect: "error",
              })
              if (!res.ok) {
                await res.body?.cancel()
                throw new Error("Media provider returned HTTP " + res.status)
              }
              return res
            }
            const id = selected.requestModelId ?? selected.api.id
            if (kind === "image") {
              const params = { model: id, prompt: input.prompt!, ...(input.size ? { size: input.size } : {}) }
              const response = attachment
                ? await send(url, imageForm(params, attachment, "image"))
                : await send(url, JSON.stringify(params), true)
              const bytes = await generatedImage(response, endpoint, headers, signal)
              return saveMedia(
                new Response(new Uint8Array(bytes), { headers: { "content-type": "image/png" } }),
                output!,
                "image",
                signal,
              )
            }
            if (kind === "speech") {
              const response = await send(
                url,
                JSON.stringify({
                  model: id,
                  input: input.prompt,
                  voice: input.voice || "alloy",
                  response_format: "mp3",
                }),
                true,
              )
              return saveMedia(response, output!, "audio", signal)
            }
            if (kind === "transcription") {
              const form = new FormData()
              form.set("model", id)
              form.set(
                "file",
                new Blob([new Uint8Array(attachment!.bytes)], { type: attachment!.type }),
                attachment!.name,
              )
              const data = await (await send(url, form)).json()
              if (!data || typeof data !== "object" || !("text" in data) || typeof data.text !== "string")
                throw new Error("The provider returned no transcription.")
              return data.text
            }
            if (input.action === "video") {
              const form = imageForm({ model: id, prompt: input.prompt! }, attachment, "input_reference")
              if (input.seconds !== undefined) form.set("seconds", String(input.seconds))
              if (input.size !== undefined) form.set("size", input.size)
              const data = await (await send(url, form)).json()
              if (
                !data ||
                typeof data !== "object" ||
                !("id" in data) ||
                typeof data.id !== "string" ||
                !/^[\w-]{1,180}$/.test(data.id)
              )
                throw new Error("The provider returned no usable video job ID.")
              return JSON.stringify({
                model: input.model,
                job: data.id,
                status: "status" in data ? data.status : "queued",
              })
            }
            const data = await (await send(url)).json()
            if (!data || typeof data !== "object" || !("status" in data) || typeof data.status !== "string")
              throw new Error("The provider returned no video status.")
            if (data.status !== "completed" || !output)
              return JSON.stringify({ model: input.model, job: input.job, status: data.status })
            const video = await fetchMediaContent(new URL(url + "/content"), endpoint, headers, signal)
            return saveMedia(video, output, "video", signal)
          },
          catch: (e) => Tool.executionFailure(e, "Media request failed"),
        })
      }).pipe(
        Effect.mapError((e) =>
          e instanceof PermissionV2.BlockedError ||
          e instanceof PermissionV2.CorrectedError ||
          e instanceof PermissionV2.DeclinedError ||
          e instanceof PermissionV2.UpdatedInputError ||
          e instanceof Tool.Failure
            ? e
            : failure("Could not invoke the configured model."),
        ),
      ),
  })
})

function imageForm(
  params: Record<string, string>,
  reference: { readonly bytes: Uint8Array; readonly name: string; readonly type: string } | undefined,
  field: "image" | "input_reference",
) {
  const form = new FormData()
  for (const [key, value] of Object.entries(params)) form.set(key, value)
  if (reference) form.set(field, new Blob([new Uint8Array(reference.bytes)], { type: reference.type }), reference.name)
  return form
}

async function generatedImage(response: Response, provider: URL, headers: Headers.Headers, signal: AbortSignal) {
  const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase()
  const bytes = await readBounded(
    response,
    type === "image/png" ? maxImageBytes : Math.ceil((maxImageBytes * 4) / 3) + 64_000,
  )
  const png = async () => {
    if (type === "image/png") return bytes
    const data: unknown = JSON.parse(bytes.toString("utf8"))
    const image: unknown =
      data && typeof data === "object" && "data" in data && Array.isArray(data.data) ? data.data[0] : undefined
    if (!image || typeof image !== "object") throw new Error("The provider returned no image.")
    if ("b64_json" in image && typeof image.b64_json === "string") {
      const encoded = image.b64_json
      if (encoded.length > Math.ceil(maxImageBytes / 3) * 4) throw new Error("The generated image exceeds 25 MB.")
      const result = Buffer.from(encoded, "base64")
      if (result.toString("base64") !== encoded) throw new Error("The provider returned invalid base64 image data.")
      return result
    }
    if ("url" in image && typeof image.url === "string") {
      const url = URL.parse(image.url, provider.href)
      if (url) return readBounded(await fetchMediaContent(url, provider, headers, signal), maxImageBytes)
    }
    throw new Error("The provider returned no PNG data or download URL.")
  }
  const result = await png()
  if (result.length > maxImageBytes || ReadToolFileSystem.imageMime(result) !== "image/png")
    throw new Error("The provider did not return a PNG image within 25 MB.")
  return result
}

async function readBounded(response: Response, limit: number) {
  if (!response.body || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel()
    throw new Error("Image response is empty or exceeds the size limit.")
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) return Buffer.concat(chunks, length)
      length += chunk.value.byteLength
      if (length > limit) throw new Error("Image response exceeds the size limit.")
      chunks.push(chunk.value)
    }
  } catch (error) {
    await Promise.resolve()
      .then(() => reader.cancel())
      .catch(() => {})
    throw error
  }
}

async function fetchMediaContent(start: URL, provider: URL, headers: Headers.Headers, signal: AbortSignal) {
  if (
    !["http:", "https:"].includes(start.protocol) ||
    start.username ||
    start.password ||
    (provider.protocol === "https:" && start.protocol !== "https:")
  )
    throw new Error("Invalid media download URL.")
  let url = start
  let forwarded = start.origin === provider.origin ? Headers.remove(headers, "content-type") : Headers.empty
  for (let redirects = 0; ; redirects++) {
    const response = await fetch(url, { headers: forwarded, signal, redirect: "manual", credentials: "omit" })
    if (response.ok) return response
    const location = response.headers.get("location")
    await response.body?.cancel()
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
      throw new Error("Media download returned HTTP " + response.status)
    }
    const next = URL.parse(location, url.href)
    if (
      redirects >= 4 ||
      !next ||
      next.username ||
      next.password ||
      !["https:", "http:"].includes(next.protocol) ||
      (url.protocol === "https:" && next.protocol !== "https:")
    )
      throw new Error("Invalid media download redirect.")
    // Providers can hand off a signed download URL. Only its query belongs to the CDN.
    if (next.origin !== url.origin) forwarded = Headers.empty
    url = next
  }
}

async function saveMedia(response: Response, destination: string, kind: string, signal: AbortSignal) {
  const type = response.headers.get("content-type")?.split(";")[0].toLowerCase()
  if (!response.body || !(type?.startsWith(kind + "/") || type === "application/octet-stream")) {
    await response.body?.cancel()
    throw new Error("The provider returned no " + kind + " file.")
  }
  const temp = path.join(path.dirname(destination), ".stodex-media-" + randomUUID())
  const file = await open(temp, "wx", 0o600)
  try {
    let total = 0
    try {
      // This response has a single consumer. Releasing its reader after EOF
      // can throw inside the packaged Bun runtime and discard a finished clip.
      const reader = response.body.getReader()
      try {
        while (true) {
          if (signal.aborted) throw signal.reason
          const chunk = await reader.read()
          if (chunk.done) break
          total += chunk.value.byteLength
          if (total > 512 * 1024 * 1024) throw new Error("Media output exceeds 512 MB.")
          await file.writeFile(chunk.value)
        }
      } catch (error) {
        await Promise.resolve()
          .then(() => reader.cancel())
          .catch(() => {})
        throw error
      }
    } finally {
      await file.close()
    }
    if (!total) throw new Error("The provider returned an empty file.")
    await link(temp, destination)
    return JSON.stringify({ file: destination, bytes: total })
  } finally {
    await unlink(temp)
  }
}

export const node = makeLocationNode({
  name: "tool/call-model",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const tools = yield* Tools.Service
      yield* tools.register({ call_model: yield* make })
    }),
  ),
  deps: [
    ToolRegistry.node,
    Catalog.node,
    SessionRunnerModel.node,
    SessionStore.node,
    llmClient,
    LocationMutation.node,
    PermissionV2.node,
  ],
})
