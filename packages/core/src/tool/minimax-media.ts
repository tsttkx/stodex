import { MediaGeneration } from "@stodex-ai/schema/media-generation"
import { ReadToolFileSystem } from "./read-filesystem"

export type Reference = { role: MediaGeneration.Role; url: string }
type Request = {
  id: string
  model: string
  kind: "image" | "video"
  prompt: string
  base: URL
  options: MediaGeneration.Options
  refs: readonly Reference[]
  size?: string
  seconds?: number
  job?: string
  outputs: readonly string[]
  signal: AbortSignal
  send: (url: string, body?: string | FormData, json?: boolean) => Promise<Response>
  download: (url: URL) => Promise<Response>
  read: (response: Response, limit: number) => Promise<Buffer>
  save: (response: Response, path: string, kind: string, signal: AbortSignal) => Promise<string>
}
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}
function message(data: Record<string, unknown>) {
  const reason = object(data.error).message ?? data.message ?? object(data.base_resp).status_msg
  return typeof reason === "string" ? reason.slice(0, 500) : "MiniMax 未返回有效的媒体结果。"
}
function checked(value: unknown) {
  const data = object(value)
  const code = object(data.base_resp).status_code
  if (data.type === "error" || data.error || (code !== undefined && code !== 0)) throw new Error(message(data))
  return data
}
export function apiRoot(base: URL) {
  return base.href.replace(/\/+$/, "").replace(/\/(?:anthropic(?:\/v1)?|v[12])$/i, "")
}
function downloadURL(value: unknown, base: URL) {
  const url = typeof value === "string" && value ? URL.parse(value, base.href) : null
  if (
    !url ||
    url.username ||
    url.password ||
    !["https:", "http:"].includes(url.protocol) ||
    (base.protocol === "https:" && url.protocol !== "https:")
  )
    throw new Error("MiniMax 返回的下载地址无效。")
  return url
}
export async function generateMiniMax(request: Request) {
  const options = request.options
  const root = apiRoot(request.base)
  const old = MediaGeneration.legacyVideo(request.id)
  const json = async (route: string, body?: Record<string, unknown>) => {
    const encoded = body && JSON.stringify(body)
    if (encoded && Buffer.byteLength(encoded) > (request.kind === "image" ? 64 * 1024 * 1024 : 64_000_000)) {
      if (body && route === "/v1/images/edits" && request.refs.every((ref) => ref.url.startsWith("data:image/"))) {
        // Send the original bytes when base64 expansion alone would exceed the edit endpoint limit.
        const form = new FormData()
        for (const [key, value] of Object.entries(body))
          if (key !== "images" && value !== undefined) form.set(key, String(value))
        for (const [index, ref] of request.refs.entries()) {
          const separator = ref.url.indexOf(";base64,")
          const mime = ref.url.slice(5, separator)
          const bytes = Buffer.from(ref.url.slice(separator + 8), "base64")
          form.append(
            "image[]",
            new Blob([new Uint8Array(bytes)], { type: mime }),
            "picture-" + (index + 1) + "." + mime.slice(6),
          )
        }
        if ((await new Response(form).blob()).size <= 64 * 1024 * 1024) return request.send(root + route, form)
      }
      throw new Error("参考素材超过请求上限，请使用较小文件或公网素材 URL。")
    }
    return request.send(root + route, encoded, !!body)
  }
  if (request.kind === "image") {
    const legacy = MediaGeneration.legacyImage(request.id)
    const editing = request.refs.length > 0
    const [width, height] = request.size?.split("x").map(Number) ?? []
    const params = { model: request.id, prompt: request.prompt, n: options.count ?? 1, aspect_ratio: options.ratio }
    const response = legacy
      ? await json("/v1/image_generation", {
          ...params,
          width,
          height,
          seed: options.seed,
          prompt_optimizer: options.enhance,
          aigc_watermark: options.watermark,
          response_format: options.response ?? "url",
          style: options.style ? { style_type: options.style, style_weight: options.styleWeight } : undefined,
          subject_reference: editing
            ? request.refs.map((ref) => ({ type: "character", image_file: ref.url }))
            : undefined,
        })
      : await json(editing ? "/v1/images/edits" : "/v1/images/generations", {
          ...params,
          size: request.size,
          area: options.area,
          output_format: options.format ?? "png",
          response_format: options.response === "base64" ? "b64_json" : "url",
          stream: options.stream,
          disable_prompt_enhanced: !editing && options.enhance !== undefined ? !options.enhance : undefined,
          images: editing ? request.refs.map((ref) => ({ image_url: ref.url })) : undefined,
        })
    return imageResults(request, response, legacy)
  }
  if (!request.job) {
    const refs = request.refs
    const body = old
      ? {
          model: request.id,
          prompt: request.prompt,
          prompt_optimizer: options.enhance,
          aigc_watermark: options.watermark,
          duration: request.id.startsWith("MiniMax-Hailuo") ? (request.seconds ?? 6) : undefined,
          resolution: options.resolution,
          first_frame_image: refs.find((r) => r.role === "first_frame")?.url,
          last_frame_image: refs.find((r) => r.role === "last_frame")?.url,
          subject_reference:
            request.id === "S2V-01" ? [{ type: "character", image: refs.map((r) => r.url) }] : undefined,
        }
      : {
          model: request.id,
          duration: request.seconds ?? 6,
          resolution: options.resolution ?? "768P",
          // H3 ignores a fixed ratio in frame mode and uses the reference dimensions.
          ratio:
            refs.some((r) => r.role === "first_frame" || r.role === "last_frame")
              ? "adaptive"
              : options.ratio ??
                (!refs.length || (request.id === "MiniMax-H3-Lite" && refs.every((r) => r.role.startsWith("reference_")))
                  ? "16:9"
                  : "adaptive"),
          generate_audio: options.audio,
          aigc_watermark: options.watermark,
          extra: options.expansion ? { prompt_expansion_mode: options.expansion } : undefined,
          content: [
            { type: "text", text: request.prompt },
            ...refs.map((ref) => {
              const type = MediaGeneration.roleKind(ref.role) + "_url"
              return { type, role: ref.role, [type]: { url: ref.url } }
            }),
          ],
        }
    const data = checked(await (await json(old ? "/v1/video_generation" : "/v2/video_generation", body)).json())
    if (typeof data.task_id !== "string" || !/^[\w-]{1,180}$/.test(data.task_id))
      throw new Error("MiniMax 未返回有效的视频任务 ID。")
    return JSON.stringify({ model: request.model, job: data.task_id, status: "queued" })
  }
  const data = checked(
    await (
      await json(
        old ? "/v1/query/video_generation?task_id=" + request.job : "/v2/query/video_generation/" + request.job,
      )
    ).json(),
  )
  const task = old ? data : object(data.task)
  const status = typeof task.status === "string" ? task.status.toLowerCase() : ""
  if (
    ![
      "succeeded",
      "success",
      "queued",
      "preparing",
      "queueing",
      "processing",
      "running",
      "failed",
      "fail",
      "cancelled",
      "canceled",
      "expired",
    ].includes(status)
  )
    throw new Error("MiniMax 返回了未知的视频任务状态：" + status)
  const finished = ["succeeded", "success"].includes(status)
  const result = {
    model: request.model,
    job: request.job,
    status: finished ? "completed" : status === "fail" ? "failed" : status,
    usage: task.usage,
    error: task.error ?? data.error_message,
  }
  if (!finished || !request.outputs.length) return JSON.stringify(result)
  const url = old
    ? await (async () => {
        if (typeof task.file_id !== "string" || !/^[\w-]+$/.test(task.file_id))
          throw new Error("MiniMax 视频任务缺少文件 ID。")
        const file = checked(await (await json("/v1/files/retrieve?file_id=" + task.file_id)).json())
        return object(file.file).download_url
      })()
    : object(task.content).url
  const video = await request.download(downloadURL(url, request.base))
  return JSON.stringify({
    ...result,
    ...JSON.parse(await request.save(video, request.outputs[0], "video", request.signal)),
  })
}

async function imageResults(request: Request, response: Response, legacy: boolean) {
  const count = request.outputs.length
  const images: ({ file: string; bytes: number; revised_prompt?: string } | null)[] = Array(count).fill(null)
  const errors: { index: number; message: string }[] = []
  let usage: unknown
  const seen = new Set<number>()
  const limit = 64 * 1024 * 1024
  const write = async (index: number, item: Record<string, unknown>) => {
    if (!Number.isInteger(index) || index < 0 || index >= count || seen.has(index))
      throw new Error("MiniMax 返回的图片序号重复或超出范围。")
    seen.add(index)
    if (item.error) {
      errors.push({ index, message: message(item) })
      return
    }
    try {
      const base64 = item.b64_json
      if (typeof base64 === "string" && base64.length > Math.ceil(limit / 3) * 4) throw new Error("生成的图片过大。")
      const bytes =
        typeof base64 === "string"
          ? Buffer.from(base64, "base64")
          : await request.read(await request.download(downloadURL(item.url, request.base)), limit)
      const mime = ReadToolFileSystem.imageMime(bytes)
      if (!mime || mime !== "image/" + (legacy ? "jpeg" : (request.options.format ?? "png")))
        throw new Error("MiniMax 返回的图片字节与请求格式不符。")
      const stored = await request.save(
        new Response(new Uint8Array(bytes), { headers: { "content-type": mime } }),
        request.outputs[index],
        "image",
        request.signal,
      )
      images[index] = {
        ...JSON.parse(stored),
        ...(typeof item.revised_prompt === "string" ? { revised_prompt: item.revised_prompt } : {}),
      }
    } catch (error) {
      request.signal.throwIfAborted()
      errors.push({ index, message: error instanceof Error ? error.message : "图片下载失败。" })
    }
  }
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    let completed = false
    try {
      for await (const event of imageEvents(response)) {
        const type = String(event.type)
        if (type === "error" || type.endsWith(".failed")) throw new Error(message(event))
        if (type.endsWith(".completed")) {
          completed = true
          usage = event.usage
          break
        }
        if (type.endsWith(".partial_succeeded") || type.endsWith(".partial_failed"))
          await write(Number(event.image_index), type.endsWith(".partial_failed") ? { error: event } : event)
      }
      if (!completed) throw new Error("图片流在完成事件前中断。")
    } catch (error) {
      request.signal.throwIfAborted()
      if (!images.some(Boolean)) throw error
      for (let i = 0; i < count; i++)
        if (!seen.has(i)) {
          seen.add(i)
          errors.push({ index: i, message: "图片流中断，未收到该图。" })
        }
    }
  } else {
    const raw = await request.read(
      response,
      request.options.response === "base64" ? 180 * 1024 * 1024 : 4 * 1024 * 1024,
    )
    const data = checked(JSON.parse(raw.toString("utf8")))
    const v1 = object(data.data)
    const items = legacy
      ? Array.isArray(v1.image_urls) && v1.image_urls.length
        ? v1.image_urls.map((url) => ({ url }))
        : Array.isArray(v1.image_base64)
          ? v1.image_base64.map((b64_json) => ({ b64_json }))
          : []
      : data.data
    if (!Array.isArray(items) || items.length > count) throw new Error("MiniMax 返回的图片数量无效。")
    for (const [i, item] of items.entries()) await write(i, object(item))
    usage = data.usage
  }
  for (let i = 0; i < count; i++) if (!seen.has(i)) errors.push({ index: i, message: "MiniMax 未返回该图。" })
  const first = images.find((image) => image !== null)
  if (!first) throw new Error(errors[0]?.message ?? "MiniMax 未生成图片。")
  return JSON.stringify({ ...first, images, errors, usage })
}

async function* imageEvents(response: Response) {
  if (!response.body) throw new Error("MiniMax 返回的图片流为空。")
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let text = ""
  try {
    while (true) {
      const part = await reader.read()
      text += part.value ?? ""
      let delimiter: RegExpExecArray | null
      while ((delimiter = /\r?\n\r?\n/.exec(text))) {
        const payload = text
          .slice(0, delimiter.index)
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n")
        text = text.slice(delimiter.index + delimiter[0].length)
        if (payload && payload !== "[DONE]") yield object(JSON.parse(payload))
      }
      if (text.length > 2_000_000) throw new Error("MiniMax 图片事件过大。")
      if (part.done) return
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}
