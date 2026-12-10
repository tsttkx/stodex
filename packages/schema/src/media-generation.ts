export * as MediaGeneration from "./media-generation"
import { Schema } from "effect"
import { optional } from "./schema"

export const roles = ["reference_image", "first_frame", "last_frame", "reference_video", "reference_audio"] as const
export const Role = Schema.Literals(roles)
export type Role = typeof Role.Type
export const Input = Schema.Struct({ role: Role, source: Schema.String })
export const Options = Schema.Struct({
  count: optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))),
  ratio: optional(Schema.String),
  area: optional(Schema.Literals(["1K", "2K", "4K"])),
  format: optional(Schema.Literals(["jpeg", "png", "webp"])),
  response: optional(Schema.Literals(["url", "base64"])),
  resolution: optional(Schema.Literals(["480P", "512P", "768P", "1080P", "2K"])),
  stream: optional(Schema.Boolean),
  audio: optional(Schema.Boolean),
  watermark: optional(Schema.Boolean),
  enhance: optional(Schema.Boolean),
  expansion: optional(Schema.Literals(["disabled", "balanced", "quality"])),
  seed: optional(Schema.Int),
  style: optional(Schema.String),
  styleWeight: optional(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
})
export type Options = typeof Options.Type
export const imageModels = ["MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed", "image-01", "image-01-live"]
export const videoModels = [
  "MiniMax-H3",
  "MiniMax-H3-Highspeed",
  "MiniMax-H3-Lite",
  "MiniMax-H3-Max",
  "MiniMax-Hailuo-02",
  "MiniMax-Hailuo-2.3",
  "MiniMax-Hailuo-2.3-Fast",
  "T2V-01",
  "T2V-01-Director",
  "I2V-01",
  "I2V-01-live",
  "I2V-01-Director",
  "S2V-01",
]
export function miniMaxTask(id: string) {
  if (imageModels.includes(id)) return "image"
  if (videoModels.includes(id)) return "video"
}
export function nativeMiniMax(id: string, preference?: unknown, baseURL?: string) {
  if (preference === "minimax") return true
  if (preference === "openai") return false
  return (
    !!miniMaxTask(id) ||
    ["api.minimax.cn", "api.minimax.io", "api.minimaxi.com", "api.minimax.chat"].includes(
      URL.parse(baseURL ?? "")?.hostname ?? "",
    )
  )
}
export const legacyImage = (id: string) => id === "image-01" || id === "image-01-live"
export const legacyVideo = (id: string) => videoModels.includes(id) && !id.startsWith("MiniMax-H3")
export const videoRatios = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"]
export const imageRatios = ["1:1", "16:9", "4:3", "3:2", "2:3", "3:4", "9:16", "21:9"]
export const liveStyles = ["漫画", "元气", "中世纪", "水彩"]
export const roleKind = (role: Role) =>
  role === "reference_audio" ? "audio" : role === "reference_video" ? "video" : "image"
export function referenceURL(source: string, platformFile: boolean) {
  if (platformFile && /^mm_file:\/\/[\w-]{1,180}$/.test(source)) return true
  const url = URL.parse(source)
  return url?.protocol === "https:" && !url.username && !url.password
}
export function resolutions(id: string, seconds = 6, last = false) {
  if (!legacyVideo(id)) return id === "MiniMax-H3" ? ["768P", "2K"] : ["768P", "480P"]
  if (!id.startsWith("MiniMax-Hailuo")) return []
  return ["768P", ...(seconds === 6 ? ["1080P"] : []), ...(id === "MiniMax-Hailuo-02" && !last ? ["512P"] : [])]
}
export function availableRoles(id: string, kind: string): readonly Role[] {
  if (kind === "image") return id === "image-01-live" ? [] : ["reference_image"]
  if (!legacyVideo(id)) return roles
  if (id === "S2V-01") return ["reference_image"]
  if (id.startsWith("T2V")) return []
  return id === "MiniMax-Hailuo-02" ? ["first_frame", "last_frame"] : ["first_frame"]
}
export function imageExtension(id: string, format?: Options["format"]) {
  return legacyImage(id) || format === "jpeg" ? ".jpg" : format === "webp" ? ".webp" : ".png"
}
export function imageFilename(first: string, index: number) {
  return index === 0 ? first : first.replace(/(\.[^./\\]+)$/, "-" + (index + 1) + "$1")
}
export function checkMiniMax(
  id: string,
  kind: "image" | "video",
  options: Options,
  refs: readonly Role[],
  size?: string,
  seconds?: number,
): string | undefined {
  if (refs.some((role) => !availableRoles(id, kind).includes(role))) return "该模型不支持所选参考素材用途。"
  if (kind === "image") {
    const old = legacyImage(id)
    if (seconds !== undefined || options.resolution || options.audio !== undefined || options.expansion)
      return "图片模型不支持视频参数。"
    if (!old && (options.seed !== undefined || options.watermark !== undefined))
      return "该图片模型不支持设置种子或水印。"
    if (refs.length > (old ? 1 : 16)) return old ? "此模型只接受一张人物参考图。" : "最多可使用 16 张参考图。"
    if ((options.count ?? 1) > (old ? 9 : 10)) return `此模型每次最多生成 ${old ? 9 : 10} 张图片。`
    if (size && (options.ratio || options.area)) return "指定像素尺寸后，请清除宽高比和面积。保留 size 时请省略 media.ratio 和 media.area，或省略 size。"
    if (size) {
      const [w, h] = size.split("x").map(Number)
      if (
        !w ||
        !h ||
        (old
          ? id !== "image-01" || w < 512 || h < 512 || w > 2048 || h > 2048 || w % 8 || h % 8
          : w * h < 655360 || w * h > 20000000 || w / h < 1 / 3 || w / h > 3)
      )
        return "图片像素尺寸超出所选模型的范围。"
    }
    if (options.ratio && !(options.ratio === "auto" && !old)) {
      const [w, h] = options.ratio.split(":").map(Number)
      if (
        old
          ? !imageRatios.includes(options.ratio) || (id === "image-01-live" && options.ratio === "21:9")
          : !/^\d{1,3}:\d{1,3}$/.test(options.ratio) || !w || !h || w > 300 || h > 300 || w / h < 1 / 3 || w / h > 3
      )
        return "图片宽高比不受该模型支持。"
    }
    if (old && (options.stream || options.area || (options.format && options.format !== "jpeg")))
      return "image-01 系列支持 JPEG 和同步返回。"
    if (options.stream && options.response === "base64") return "流式生成需要使用 URL 返回图片。"
    if (!old && options.enhance === false && (refs.length || (!size && (!options.ratio || options.ratio === "auto"))))
      return "关闭提示词增强需要使用文生图并指定尺寸或固定宽高比。"
    if ((options.style || options.styleWeight !== undefined) && id !== "image-01-live")
      return "只有 image-01-live 支持风格设置。"
    if (
      (options.style && !liveStyles.includes(options.style)) ||
      (options.styleWeight !== undefined && (!options.style || options.styleWeight <= 0))
    )
      return "请选择支持的画风，强度应大于 0 且不超过 1。"
    return
  }
  if (
    options.count !== undefined ||
    options.response ||
    options.stream !== undefined ||
    options.format ||
    options.area ||
    options.seed !== undefined ||
    options.style ||
    options.styleWeight !== undefined
  )
    return "视频模型不支持图片批量、编码或画风参数。"
  if (!legacyVideo(id) && options.enhance !== undefined) return "此视频模型不支持该提示词优化参数。"
  if (size) return "MiniMax 视频请使用分辨率和宽高比设置画面尺寸。请省略 size，使用 media.resolution；仅在所选模式支持时指定 media.ratio。"
  if (options.expansion && id !== "MiniMax-H3-Max") return "只有 MiniMax-H3-Max 支持选择提示词扩写模式。"
  const last = refs.includes("last_frame")
  const frames = last || refs.includes("first_frame")
  const counts = (role: Role) => refs.filter((r) => r === role).length
  if (
    counts("first_frame") > 1 ||
    counts("last_frame") > 1 ||
    counts("reference_image") > (legacyVideo(id) ? 1 : 9) ||
    counts("reference_audio") > 3 ||
    counts("reference_video") > 3
  )
    return "该用途的参考素材数量超出模型上限。"
  if (frames && refs.some((r) => r.startsWith("reference_"))) return "首尾帧和多模态参考须分别使用。"
  if (legacyVideo(id)) {
    if ((id.startsWith("I2V") || id.endsWith("-Fast") || id === "S2V-01") && !refs.length) return "此模型需要参考图。"
    if (seconds !== undefined && (id.startsWith("MiniMax-Hailuo") ? ![6, 10].includes(seconds) : seconds !== 6))
      return "此海螺模型不支持该时长。"
    if (id === "MiniMax-Hailuo-02" && options.resolution === "512P" && !refs.length) return "512P 仅适用于首帧生视频。"
    if (options.ratio || options.audio !== undefined) return "海螺 V1 不支持设置宽高比或生成音轨。"
  } else {
    if (seconds !== undefined && (seconds < (id === "MiniMax-H3-Max" ? 5 : 4) || seconds > 15))
      return "H3 视频时长为 4–15 秒，Max 为 5–15 秒。"
    if (
      options.ratio &&
      (!["adaptive", ...videoRatios].includes(options.ratio) ||
        (options.ratio === "adaptive" && (!refs.length || (!frames && id === "MiniMax-H3-Lite"))))
    )
      return "所选素材模式和视频宽高比不兼容。"
  }
  if (options.resolution && !resolutions(id, seconds, last).includes(options.resolution))
    return "此模型、时长和素材组合不支持所选分辨率。"
}
