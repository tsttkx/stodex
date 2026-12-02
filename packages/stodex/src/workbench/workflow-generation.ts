import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import timers from "node:timers/promises"
import { Schema } from "effect"
import { Workbench } from "@stodex-ai/schema/workbench"
import { MediaGeneration } from "@stodex-ai/schema/media-generation"
import { projectMedia, workflowMediaDirectory } from "./media"

export type WorkflowMediaTool = ((request: {
  runId: string
  address: string
  input: Record<string, unknown>
}, signal: AbortSignal) => Promise<unknown>) & {
  model?: (reference: string, signal: AbortSignal) => Promise<{ id: string; native: boolean }>
}

const request = Schema.Struct({
  kind: Schema.Literals(["image", "video"]),
  title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100))),
  model: Schema.String.check(Schema.isPattern(/^[^/\s]+\/\S+$/)),
  prompt: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40_000)),
  size: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[1-9]\d{0,4}x[1-9]\d{0,4}$/))),
  seconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  reference: Schema.optionalKey(Workbench.MediaReference),
  references: Schema.optionalKey(Schema.Array(Schema.Struct({ role: MediaGeneration.Role, asset: Schema.Union([Workbench.MediaReference, Schema.String]) })).check(Schema.isMaxLength(16))),
  media: Schema.optionalKey(MediaGeneration.Options),
})
const partialErrors = Schema.Array(Schema.Struct({ index: Schema.Int, message: Schema.String }))
const receipt = Schema.Struct({
  fingerprint: Schema.String, state: Schema.Literals(["submitting", "polling", "complete"]),
  extension: Schema.optionalKey(Schema.Literals([".mp4", ".png", ".jpg", ".webp"])),
  job: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\w-]{1,180}$/))),
  indices: Schema.optionalKey(Schema.Array(Schema.Int)),
  errors: Schema.optionalKey(partialErrors),
  usage: Schema.optionalKey(Schema.Json),
})

export function makeWorkflowGeneration(options: { project: string; directory: string; runId: string; call: WorkflowMediaTool }) {
  const journal = path.join(options.directory, "media")
  return async (address: string, value: unknown, signal: AbortSignal) => {
    signal.throwIfAborted()
    if (!/^root(?:\/(?:n_[\w-]+|\d+)){1,7}$/.test(address) || address.length > 256) throw new Error("Invalid media node invocation")
    const config = Schema.decodeUnknownSync(request)(value)
    if (!config.prompt.trim()) throw new Error("The generation prompt is empty")
    const reference = config.reference && await projectMedia(options.project, config.reference.path)
    if (reference && (config.reference?.kind !== "image" || !["image/png", "image/jpeg", "image/webp"].includes(reference.mime)))
      throw new Error("Select a PNG, JPEG or WebP reference image")
    const references = config.references && await Promise.all(config.references.map(async ({ role, asset }) => {
      if (typeof asset === "string") {
        if (!MediaGeneration.referenceURL(asset, true)) throw new Error("参考链接必须为 HTTPS 素材地址或 MiniMax 文件 ID。")
        return { role, file: asset }
      }
      const file = await projectMedia(options.project, asset.path)
      if (asset.kind !== MediaGeneration.roleKind(role) || !file.mime.startsWith(asset.kind + "/")) throw new Error("参考素材与用途不匹配：" + role)
      return { role, ...file }
    }))
    const fingerprint = createHash("sha256").update(JSON.stringify({ ...config, title: undefined, reference, references })).digest("hex")
    const key = createHash("sha256").update(options.runId + ":" + address).digest("hex").slice(0, 32)
    const record = path.join(journal, key + ".json")
    const raw = await readFile(record, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
    const saved = raw === undefined ? undefined : Schema.decodeUnknownSync(Schema.fromJsonString(receipt))(raw)
    if (saved && saved.fingerprint !== fingerprint)
      throw new Error("The media request changed. Start a new run to generate another result.")
    const id = config.model.slice(config.model.indexOf("/") + 1)
    const model = saved ? undefined : await options.call.model?.(config.model, signal) ?? { id, native: !!MediaGeneration.miniMaxTask(id) }
    if (model?.native) {
      const roles = references?.map(ref => ref.role) ?? (reference ? [config.kind === "image" || model.id === "S2V-01" ? "reference_image" as const : "first_frame" as const] : [])
      const error = MediaGeneration.checkMiniMax(model.id, config.kind, config.media ?? {}, roles, config.size, config.seconds)
      if (error) throw new Error(error)
    }
    const ext = saved?.extension ?? (config.kind === "video" ? ".mp4" : model?.native ? MediaGeneration.imageExtension(model.id, config.media?.format) : ".png")
    const filename = address.split("/").at(-1)! + "-" + key + ext
    const label = (config.title ?? "").replace(/[<>:"/\\|?*\x00-\x1f]/g, " ").trim().replace(/[. ]+$/, "")
    const name = (!label || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(label) ? config.kind : label) + ext
    const destination = path.join(await workflowMediaDirectory(options.project), filename)
    const count = config.kind === "image" ? config.media?.count ?? 1 : 1
    type Batch = Pick<typeof receipt.Type, "indices" | "errors" | "usage">
    const result = async (batch?: Batch) => {
      const files = await Promise.all(Array.from({ length: count }, async (_, index) => {
        if (batch?.indices && !batch.indices.includes(index)) return null
        const media = await projectMedia(options.project, MediaGeneration.imageFilename(destination, index))
        return { kind: config.kind, path: ".stodex/workflow-media/" + path.basename(media.file),
          name: MediaGeneration.imageFilename(name, index), mime: media.mime, bytes: media.size }
      }))
      const first = files.find(file => file !== null)
      if (!first) throw new Error("生成任务未返回任何文件。")
      return { ...first, ...(config.kind === "image" && (count > 1 || batch?.indices) ? { images: files, errors: batch?.errors ?? [] } : {}),
        ...(batch?.usage ? { usage: batch.usage } : {}) }
    }
    if (saved?.state === "complete") return result(saved)
    if (saved && count === 1 && await Bun.file(destination).exists()) return result()
    if (saved?.state === "submitting")
      throw new Error(
        "Submission may already have reached the provider. Stodex will not submit it twice. Check the provider before starting another run.")
    const call = (input: Record<string, unknown>) => options.call({ runId: options.runId, address, input }, signal)
    const save = async (state: "polling" | "complete", job?: string, batch?: Batch) => {
      const temp = record + "." + randomUUID() + ".tmp"
      await writeFile(temp, JSON.stringify({ fingerprint, state, job, extension: ext, ...batch }), { flag: "wx", mode: 0o600 })
      await rename(temp, record)
    }
    const submission = async () => {
      await mkdir(journal, { recursive: true })
      signal.throwIfAborted()
      for (let i = 0; i < count; i++) {
        if (await Bun.file(MediaGeneration.imageFilename(destination, i)).exists()) throw new Error("The generation output filename is already occupied")
      }
      // Claim the paid submission before contacting the provider, including across process restarts.
      await writeFile(record, JSON.stringify({ fingerprint, state: "submitting", extension: ext }), { flag: "wx", mode: 0o600 })
      return call({ action: config.kind, model: config.model, prompt: config.prompt,
        ...(references?.length ? { references: references.map(ref => ({ role: ref.role, source: ref.file })) } : {}),
        ...(config.media ? { media: config.media } : {}),
        ...(reference ? { input_file: reference.file } : {}), ...(config.size ? { size: config.size } : {}),
        ...(config.seconds ? { seconds: config.seconds } : {}), ...(config.kind === "image" ? { output_file: destination } : {}) })
    }
    const verify = async (response: unknown) => {
      if (!response || typeof response !== "object" || !("file" in response) || typeof response.file !== "string")
        throw new Error("The configured model did not return the requested media file")
      const files = "images" in response && Array.isArray(response.images) ? response.images : undefined
      if (files && files.length !== count) throw new Error("Unexpected image count")
      const indices = files?.flatMap((image, i) => {
        if (image === null) return []
        if (!image || typeof image.file !== "string" || path.relative(MediaGeneration.imageFilename(destination, i), image.file) !== "") throw new Error("Unexpected image output path")
        return [i]
      })
      if (path.relative(MediaGeneration.imageFilename(destination, indices?.[0] ?? 0), response.file) !== "") throw new Error("Unexpected media output path")
      const batch: Batch = { ...(indices ? { indices } : {}), ...("errors" in response ? { errors: Schema.decodeUnknownSync(partialErrors)(response.errors) } : {}),
        ...("usage" in response ? { usage: Schema.decodeUnknownSync(Schema.Json)(response.usage) } : {}) }
      const output = await result(batch)
      await save("complete", undefined, batch)
      return output
    }
    if (config.kind === "image") return verify(await submission())
    const job = saved?.job ?? await submission().then(async (response) => {
      if (!response || typeof response !== "object" || !("job" in response) || typeof response.job !== "string" ||
        !/^[\w-]{1,180}$/.test(response.job)) throw new Error("The configured model did not return a video job ID")
      await save("polling", response.job)
      return response.job
    })
    const deadline = Date.now() + 60 * 60 * 1_000
    while (Date.now() < deadline) {
      signal.throwIfAborted()
      const status = await call({ action: "video_status", model: config.model, job, output_file: destination })
      if (status && typeof status === "object" && "file" in status) return verify(status)
      if (!status || typeof status !== "object" || !("status" in status) || typeof status.status !== "string")
        throw new Error("The video provider returned an invalid status")
      if (/^(failed|error|cancelled|canceled|expired|rejected)$/i.test(status.status)) {
        const error = "error" in status ? status.error : undefined
        const reason = error && typeof error === "object" && "message" in error ? error.message : error
        throw new Error("Video job " + job + ": " + status.status + (typeof reason === "string" ? " · " + reason.slice(0, 500) : ""))
      }
      await timers.setTimeout(5_000, undefined, { signal })
    }
    throw new Error("Video job " + job + " is still running. Resume this run to retrieve the existing job.")
  }
}
