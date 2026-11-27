import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import timers from "node:timers/promises"
import { Schema } from "effect"
import { Workbench } from "@stodex-ai/schema/workbench"
import { projectMedia, workflowMediaDirectory } from "./media"

export type WorkflowMediaTool = (request: {
  runId: string
  address: string
  input: Record<string, unknown>
}, signal: AbortSignal) => Promise<unknown>

const request = Schema.Struct({
  kind: Schema.Literals(["image", "video"]),
  title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100))),
  model: Schema.String.check(Schema.isPattern(/^[^/\s]+\/\S+$/)),
  prompt: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40_000)),
  size: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[1-9]\d{0,4}x[1-9]\d{0,4}$/))),
  seconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  reference: Schema.optionalKey(Workbench.MediaReference),
})
const receipt = Schema.Struct({
  fingerprint: Schema.String, state: Schema.Literals(["submitting", "polling", "complete"]),
  job: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\w-]{1,180}$/))),
})

export function makeWorkflowGeneration(options: { project: string; directory: string; runId: string; call: WorkflowMediaTool }) {
  const journal = path.join(options.directory, "media")
  return async (address: string, value: unknown, signal: AbortSignal): Promise<Workbench.MediaReference> => {
    signal.throwIfAborted()
    if (!/^root(?:\/(?:n_[\w-]+|\d+)){1,7}$/.test(address) || address.length > 256) throw new Error("Invalid media node invocation")
    const config = Schema.decodeUnknownSync(request)(value)
    if (!config.prompt.trim()) throw new Error("The generation prompt is empty")
    const reference = config.reference && await projectMedia(options.project, config.reference.path)
    if (reference && (config.reference?.kind !== "image" || !["image/png", "image/jpeg", "image/webp"].includes(reference.mime)))
      throw new Error("Select a PNG, JPEG or WebP reference image")
    const fingerprint = createHash("sha256").update(JSON.stringify({ ...config, title: undefined, reference })).digest("hex")
    const key = createHash("sha256").update(options.runId + ":" + address).digest("hex").slice(0, 32)
    const ext = config.kind === "video" ? ".mp4" : ".png"
    const filename = address.split("/").at(-1)! + "-" + key + ext
    const label = (config.title ?? "").replace(/[<>:"/\\|?*\x00-\x1f]/g, " ").trim().replace(/[. ]+$/, "")
    const name = (!label || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(label) ? config.kind : label) + ext
    const destination = path.join(await workflowMediaDirectory(options.project), filename)
    const record = path.join(journal, key + ".json")
    const raw = await readFile(record, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
    const saved = raw === undefined ? undefined : Schema.decodeUnknownSync(Schema.fromJsonString(receipt))(raw)
    if (saved && saved.fingerprint !== fingerprint)
      throw new Error("The media request changed. Start a new run to generate another result.")
    const result = async () => {
      const media = await projectMedia(options.project, destination)
      return { kind: config.kind, path: ".stodex/workflow-media/" + filename, name, mime: media.mime, bytes: media.size }
    }
    if (saved && await Bun.file(destination).exists()) return result()
    if (saved?.state === "complete" || saved?.state === "submitting")
      throw new Error(saved.state === "complete" ? "Previously generated media was removed." :
        "Submission may already have reached the provider. Stodex will not submit it twice. Check the provider before starting another run.")
    const call = (input: Record<string, unknown>) => options.call({ runId: options.runId, address, input }, signal)
    const save = async (state: "polling" | "complete", job?: string) => {
      const temp = record + "." + randomUUID() + ".tmp"
      await writeFile(temp, JSON.stringify({ fingerprint, state, job }), { flag: "wx", mode: 0o600 })
      await rename(temp, record)
    }
    const submission = async () => {
      await mkdir(journal, { recursive: true })
      signal.throwIfAborted()
      if (await Bun.file(destination).exists()) throw new Error("The generation output filename is already occupied")
      // Claim the paid submission before contacting the provider, including across process restarts.
      await writeFile(record, JSON.stringify({ fingerprint, state: "submitting" }), { flag: "wx", mode: 0o600 })
      return call({ action: config.kind, model: config.model, prompt: config.prompt,
        ...(reference ? { input_file: reference.file } : {}), ...(config.size ? { size: config.size } : {}),
        ...(config.seconds ? { seconds: config.seconds } : {}), ...(config.kind === "image" ? { output_file: destination } : {}) })
    }
    const verify = async (response: unknown) => {
      if (!response || typeof response !== "object" || !("file" in response) || typeof response.file !== "string" ||
        path.relative(destination, response.file) !== "") throw new Error("The configured model did not return the requested media file")
      const output = await result()
      await save("complete")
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
      if (/^(failed|error|cancelled|canceled|expired|rejected)$/i.test(status.status)) throw new Error("Video job " + job + ": " + status.status)
      await timers.setTimeout(5_000, undefined, { signal })
    }
    throw new Error("Video job " + job + " is still running. Resume this run to retrieve the existing job.")
  }
}
