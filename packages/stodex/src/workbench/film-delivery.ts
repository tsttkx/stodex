import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { scheduler } from "node:timers/promises"
import { promisify } from "node:util"
import type { Workbench } from "@stodex-ai/schema/workbench"

type Authorize = (file: string) => Promise<void>
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/** Only receipts written by the computer tool in this editor child count. */
export function usedJianyingEditor(calls: readonly {
  readonly name: string
  readonly state: { readonly status: string; readonly input?: string | Readonly<Record<string, unknown>>;
    readonly content?: readonly { readonly type: string; readonly text?: string }[] }
}[]) {
  const pids = new Map<string, "observed" | "acted" | "confirmed">()
  for (const part of calls) {
    if (part.state.status !== "completed" || !part.name.startsWith("computer-control_")) continue
    if (!object(part.state.input)) continue
    const target = part.state.input.window
    if (typeof target !== "string" || !/^\d+:-?\d+$/.test(target)) continue
    const owner = target.split(":")[0]
    const operation = part.name.slice("computer-control_".length)
    for (const content of part.state.content ?? []) {
      if (content.type !== "text" || typeof content.text !== "string") continue
      let receipt: unknown
      try { receipt = JSON.parse(content.text) } catch { continue }
      if (!object(receipt) || receipt.scope !== "jianying-export" || typeof receipt.process !== "string" || !/^(JianyingPro|Jianying)$/i.test(receipt.process)) continue
      if ((operation === "capture_window" && typeof receipt.capture === "string" && receipt.width && receipt.height) ||
        (operation === "inspect_window" && Array.isArray(receipt.controls) && receipt.controls.length)) {
        pids.set(owner, pids.get(owner) === "acted" || pids.get(owner) === "confirmed" ? "confirmed" : "observed")
      }
      const edits = ["click_point", "drag_pointer", "click_control", "set_text"]
      const steps = part.state.input.actions
      const batch = operation === "actions" && Array.isArray(steps) && Array.isArray(receipt.actions) &&
        receipt.completedCount === steps.length && receipt.total === steps.length && receipt.actions.length === steps.length &&
        receipt.actions.every((action, index) => object(action) && action.completed === true && action.type === steps[index]?.type) &&
        steps.some(step => edits.includes(step?.type))
      if (pids.has(owner) && receipt.completed === true && (batch || edits.includes(operation))) {
        const observed = receipt.recapture === false && receipt.window === target && typeof receipt.capture === "string" &&
          receipt.capture !== part.state.input.capture && Number(receipt.width) > 0 && Number(receipt.height) > 0
        pids.set(owner, observed ? "confirmed" : "acted")
      }
    }
  }
  return [...pids.values()].includes("confirmed")
}

export function filmDeliveryAttempt(directory: string, runID: string, spec: Workbench.FilmDelivery, authorize: Authorize, signal: AbortSignal) {
  if (!/^[a-zA-Z0-9_-]{1,90}$/.test(runID)) throw new Error("Invalid film delivery run ID")
  const folder = path.posix.join("output", "stodex-film", runID, randomUUID())
  const movie = folder + "/movie.mp4"
  const project = folder + "/project"
  const subtitles = folder + "/subtitles.srt"
  const started = Date.now()
  const draftName = "Stodex-" + path.posix.basename(folder)
  return {
    paths: { movie, project, subtitles },
    async prepare(sources: unknown, authorizeWrite: Authorize) {
      signal.throwIfAborted()
      const root = await realpath(directory)
      const target = path.join(root, folder)
      await authorizeWrite(target)
      let parent = root
      for (const part of folder.split("/")) {
        signal.throwIfAborted()
        parent = path.join(parent, part)
        const info = await lstat(parent).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error
        })
        if (!info) await mkdir(parent).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error })
        if (path.relative(parent, await realpath(parent)) !== "" || !(await lstat(parent)).isDirectory())
          throw new Error("The film delivery folder must be a local project directory")
      }
      const source = async (key: string) => {
        const ref = object(sources) ? sources[key] : undefined
        if (ref === undefined) return
        if (typeof ref !== "string" || !ref.trim() || path.isAbsolute(ref) || ref.includes(":") || ref.split(/[\\/]/).includes(".."))
          throw new Error("Bind " + key + " to a path inside the current project")
        const absolute = path.resolve(root, ref)
        if (absolute === root || path.relative(absolute, target).split(path.sep)[0] !== ".." ||
          path.relative(target, absolute).split(path.sep)[0] !== "..")
          throw new Error("The source must be distinct from the delivery folder")
        await authorize(absolute)
        if (path.relative(absolute, await realpath(absolute)) !== "") throw new Error("Film input cannot traverse symbolic links")
        return absolute
      }
      const sourceDraft = await source("project")
      const sourceSrt = await source("subtitles")
      // Qt's directory chooser can be outside the editor's permitted window.
      // Only accept an explicitly bound, previously absent project-root file.
      const alternate = object(sources) ? sources.exportFile : undefined
      if (alternate !== undefined) {
        if (typeof alternate !== "string" || !/^[^<>:"/\\|?*\x00-\x1f]{1,200}\.mp4$/i.test(alternate) ||
          path.basename(alternate) !== alternate) throw new Error("exportFile 必须是当前项目根目录下的新 MP4 文件名")
        const file = path.join(root, alternate)
        await authorizeWrite(file)
        if (await lstat(file).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error
        })) throw new Error("剪映导出文件已存在，请指定新文件名，保留原成片。")
      }
      if (sourceDraft) await requireDraft(sourceDraft, authorize)
      if (sourceSrt) {
        const stat = await lstat(sourceSrt)
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024) throw new Error("Invalid bound SRT file")
        const body = await readFile(sourceSrt)
        validateSrt(new TextDecoder("utf-8", { fatal: true }).decode(body))
        signal.throwIfAborted()
        await writeFile(path.join(root, subtitles), body, { flag: "wx" })
      }
      const verify = this.verify
      return {
        prompt: this.prompt + (alternate
          ? "\n本次已绑定剪映导出目标 " + path.join(root, alternate) + "。在导出面板确认目录和标题，保持这个目标，不再修改目录。导出完成后 movie.path 返回 " + alternate + "，宿主将核验并归档至本次目录。"
          : "\n在剪映导出面板的目录栏填入 " + target + "，文件名填 movie.mp4。最终视频的完整路径为 " +
            path.join(target, "movie.mp4") + "。向工作流返回已分配的相对路径。") +
          (sourceDraft ? "\n上游已准备可编辑工程 " + sourceDraft + "。在剪映中操作这个工程，宿主会在导出后归档。" : ""),
        verify: async (value: unknown) => {
          if (!object(value) || typeof value.project !== "string") throw new Error("Return the real Jianying project")
          signal.throwIfAborted()
          if (path.relative(target, await realpath(target)) !== "") throw new Error("The delivery folder changed")
          const manual = !sourceDraft && value.project !== project
          const original = sourceDraft ?? (manual ? value.project : undefined)
          if (value.project !== project && !manual && value.project !== sourceDraft)
            throw new Error("Return the bound or allocated Jianying project path")
          const normalized: Record<string, unknown> = { ...value, project }
          if (typeof alternate === "string" && object(value.movie) && value.movie.path === alternate) {
            const file = path.join(root, alternate)
            await authorize(file)
            await waitForMovie(file, signal)
            const info = await lstat(file)
            if (info.birthtimeMs < started - 2000 || info.mtimeMs < started - 2000)
              throw new Error("剪映成片早于本次运行，不能重复交付。")
            const key = createHash("sha256").update(JSON.stringify([alternate.toLowerCase(), info.ino, info.birthtimeMs])).digest("hex")
            const claim = path.join(root, "output", "stodex-film", ".export-" + key)
            await authorizeWrite(claim)
            if (path.relative(path.dirname(claim), await realpath(path.dirname(claim))) !== "") throw new Error("The delivery folder changed")
            await writeFile(claim, folder, { flag: "wx" }).catch(async (error: NodeJS.ErrnoException) => {
              if (error.code !== "EEXIST" || (await lstat(claim)).isSymbolicLink() || await readFile(claim, "utf8") !== folder)
                throw new Error("该剪映成片已被其他运行接收，不能重复交付。")
            })
            const temp = path.join(target, randomUUID() + ".part")
            try {
              await pipeline(createReadStream(file), createWriteStream(temp, { flags: "wx" }), { signal })
              const latest = await lstat(file)
              if (latest.ino !== info.ino || latest.size !== info.size || latest.mtimeMs !== info.mtimeMs)
                throw new Error("剪映仍在写入成片，请等待导出完成。")
              signal.throwIfAborted()
              await rename(temp, path.join(target, "movie.mp4"))
            } finally {
              await rm(temp, { force: true })
            }
            normalized.movie = { ...value.movie, path: movie }
          }
          await verify(normalized, original ? async temp => {
            if (manual && (!path.isAbsolute(original) || /^[/\\]{2}/.test(original) || path.basename(original) !== draftName))
              throw new Error("Return the new Jianying draft named " + draftName + " or the allocated project path")
            await authorize(original)
            if (manual && (await lstat(original)).birthtimeMs < started - 2000) throw new Error("Choose the draft created for this delivery")
            if (path.relative(original, await realpath(original)) !== "") throw new Error("Jianying draft links are unsupported")
            await requireDraft(original, authorize)
            await archiveDraft(original, temp, authorize, signal)
          } : undefined)
          return normalized
        },
      }
    },
    prompt: [
      "本次剪映交付目录（相对当前项目）：" + folder,
      "使用剪映内的导出按钮，归档成片路径 " + movie + "，字幕路径 " + subtitles + "。宿主已创建本次目录，并会归档绑定的 project、subtitles。",
      "截图中的 buttonCandidate 是青色按钮的候选中心，header=true 表示顶栏，false 表示面板下方。必须结合当前截图或控件核对后再点击。不要点最小化、最大化、关闭或分享。连续两次找不到剪映窗口时报告阻塞。",
      "坐标操作已自动返回同一窗口的新截图和 capture，直接用新截图继续，不重复截图。点击导出至文字可核对 exportDirectory，系统只读取剪映专用目录选择器地址并取消选择，不改变路径。导出完成前不要分享或发布。",
      "如果直接在剪映中新建工程，命名为 " + draftName + "，在 project 字段返回该新工程实际绝对目录；如果绑定了已有工程，请返回 " + project + "。",
      "此节点仅能操作剪映窗口。脚本、素材准备、配音和字幕制作应由上游节点完成。遇到系统弹窗不得操作它，等待用户处理。焦点恢复后必须重新截图或检查控件，确认工程、导出进度与窗口，再继续当前步骤。窗口已切换时重新列出剪映窗口，优先检查导出面板。禁止重建工程、重复导出或复用旧坐标。等待超时才报告阻塞。",
      "在剪映中完成编辑，确认导出面板及目标文件，导出结束后重新查看窗口。动作回执只表示操作已发出。返回这三个实际路径，保持中间素材可用。",
    ].join("\n"),
    async verify(result: unknown, archive?: (temp: string) => Promise<void>) {
      if (!object(result) || !object(result.movie) || result.movie.kind !== "video" || result.movie.mime !== "video/mp4")
        throw new Error("Film delivery requires a real MP4, Jianying project and SRT")
      const root = await realpath(directory)
      for (const [actual, required] of [[result.movie.path, movie], [result.project, project], [result.subtitles, subtitles]]) {
        if (typeof actual !== "string" || typeof required !== "string" || path.relative(path.join(root, required), path.resolve(root, actual)) !== "")
          throw new Error("Use the export paths allocated for this film delivery attempt: " + folder)
      }
      const checked = async (relative: string, limit?: number) => {
        signal.throwIfAborted()
        const file = path.join(root, relative)
        await authorize(file)
        const info = await lstat(file)
        if (path.relative(file, await realpath(file)) !== "" || !info.isFile() || info.nlink !== 1 || !info.size || (limit && info.size > limit))
          throw new Error("Invalid film delivery file: " + relative)
        return { file, info }
      }
      const file = path.join(root, movie)
      await authorize(file)
      await waitForMovie(file, signal)
      const video = await checked(movie)
      const cues = await checked(subtitles, 8 * 1024 * 1024)
      const milliseconds = validateSrt(new TextDecoder("utf-8", { fatal: true }).decode(await readFile(cues.file)))
      const probe = await workflowFilmProbe()
      const resultInfo = await promisify(execFile)(probe, [
        "-v", "error", "-protocol_whitelist", "file", "-f", "mov", "-count_frames",
        "-show_entries", "format=duration:stream=codec_type,width,height,duration,nb_read_frames:stream_disposition=attached_pic:stream_side_data=rotation",
        "-of", "json", video.file,
      ], { signal, timeout: Math.min(600_000, Math.max(60_000, spec.seconds * 1000)), maxBuffer: 256 * 1024, windowsHide: true })
      const data: unknown = JSON.parse(resultInfo.stdout)
      if (resultInfo.stderr.trim() || !object(data) || !object(data.format) || !Array.isArray(data.streams))
        throw new Error("The exported movie could not be decoded cleanly")
      const stream = data.streams.find(entry => object(entry) && entry.codec_type === "video" &&
        (!object(entry.disposition) || !entry.disposition.attached_pic) && Number(entry.nb_read_frames) > 0)
      const rotated = Array.isArray(stream?.side_data_list) && stream.side_data_list.some((row: unknown) => object(row) && Math.abs(Number(row.rotation)) % 180 === 90)
      const duration = Number(data.format.duration)
      if (!stream || (rotated ? stream.height : stream.width) !== spec.width || (rotated ? stream.width : stream.height) !== spec.height ||
        !Number.isFinite(duration) || Math.abs(duration - spec.seconds) > spec.toleranceSeconds ||
        !Number.isFinite(Number(stream.duration)) || Math.abs(Number(stream.duration) - spec.seconds) > spec.toleranceSeconds ||
        (spec.audio && !data.streams.some(entry => object(entry) && entry.codec_type === "audio" && Number(entry.nb_read_frames) > 0 &&
          Number.isFinite(Number(entry.duration)) && Math.abs(Number(entry.duration) - spec.seconds) <= spec.toleranceSeconds)))
        throw new Error(`Movie must contain decodable ${spec.width}×${spec.height} video, ${spec.seconds}±${spec.toleranceSeconds}s${spec.audio ? " and an audio track" : ""}`)
      if (milliseconds > Math.round(duration * 1000)) throw new Error("SRT subtitle timing exceeds the exported movie")
      signal.throwIfAborted()
      const validate = async (relative: string) => {
        const draft = await checked(relative + "/draft_content.json", 256 * 1024 * 1024)
        const contents = await readFile(draft.file, "utf8")
        if (contents.trimStart().startsWith("{")) {
          const json: unknown = JSON.parse(contents)
          if (!object(json) || !Array.isArray(json.tracks) || !object(json.materials) || !Array.isArray(json.materials.videos))
            throw new Error("The editable Jianying project has no video timeline")
          const sources = new Set(json.materials.videos.flatMap((entry: unknown) => object(entry) &&
            typeof entry.id === "string" && typeof entry.path === "string" && entry.path.trim() ? [entry.id] : []))
          const segments = json.tracks.flatMap((track: unknown) => object(track) &&
            track.type === "video" && Array.isArray(track.segments) ? track.segments : [])
          if (!segments.length || segments.some((segment: unknown) => !object(segment) || !sources.has(String(segment.material_id)) ||
            !object(segment.target_timerange) || !(Number(segment.target_timerange.duration) > 0)))
            throw new Error("The editable Jianying timeline contains empty or unbound video segments")
        } else {
          // Current Jianying encrypts draft_content and meta_info. The timeline index
          // remains readable and links the editor's active timeline to its saved draft.
          if (contents.length < 64 || !/^[a-z\d+/=\r\n]+$/i.test(contents)) throw new Error("Invalid encrypted Jianying draft")
          await checked(relative + "/draft_meta_info.json", 256 * 1024 * 1024)
          const layout = await checked(relative + "/timeline_layout.json", 2 * 1024 * 1024)
          const index = await checked(relative + "/Timelines/project.json", 8 * 1024 * 1024)
          const active: unknown = JSON.parse(await readFile(layout.file, "utf8"))
          const timelines: unknown = JSON.parse(await readFile(index.file, "utf8"))
          if (!object(active) || typeof active.activeTimeline !== "string" || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(active.activeTimeline) ||
            !object(timelines) || !Array.isArray(timelines.timelines) || !timelines.timelines.some(row =>
              object(row) && row.id === active.activeTimeline && row.is_marked_delete !== true))
            throw new Error("The editable Jianying project is missing its active timeline")
          await checked(relative + "/Timelines/" + active.activeTimeline + "/draft_content.json", 256 * 1024 * 1024)
        }
        const latest = await lstat(video.file)
        if (video.info.size !== latest.size || video.info.mtimeMs !== latest.mtimeMs) throw new Error("Movie changed during verification")
        signal.throwIfAborted()
      }
      if (!archive) return validate(project)
      const target = path.join(root, folder)
      if (path.relative(target, await realpath(target)) !== "") throw new Error("The delivery folder changed")
      const temp = await mkdtemp(path.join(target, ".draft-"))
      try {
        await archive(temp)
        await validate(path.relative(root, temp))
        await rename(temp, path.join(root, project))
      } finally {
        if (path.relative(temp, await realpath(temp).catch(() => "")) === "")
          await rm(temp, { recursive: true, force: true })
      }
    },
  }
}

// A closed export dialog can precede the last MP4 write. Only watch the
// allocated file, never scan for a previous export with a similar name.
export async function waitForMovie(file: string, signal: AbortSignal, timeout = 90_000) {
  const deadline = performance.now() + timeout
  let previous
  while (performance.now() < deadline) {
    signal.throwIfAborted()
    const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "EBUSY") throw error
    })
    if (info && (!info.isFile() || info.nlink !== 1 || path.relative(file, await realpath(file)) !== ""))
      throw new Error("Invalid film delivery file: movie.mp4")
    if (info?.size && previous?.size === info.size && previous.mtimeMs === info.mtimeMs && previous.ino === info.ino) return
    previous = info
    await scheduler.wait(Math.min(1000, deadline - performance.now()), { signal })
  }
  signal.throwIfAborted()
  throw new Error("剪映导出文件尚未生成或仍在写入，请核对导出进度和本次指定目录。")
}

async function requireDraft(directory: string, authorize: Authorize) {
  const content = path.join(directory, "draft_content.json")
  await authorize(content)
  const stat = await lstat(content)
  if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > 256 * 1024 * 1024 ||
    path.relative(content, await realpath(content)) !== "") throw new Error("Bind project to an actual local Jianying draft")
}

async function archiveDraft(source: string, target: string, authorize: Authorize, signal: AbortSignal) {
  const todo = [{ source, target }]
  let count = 0
  let bytes = 0
  // Never merge with a prior export or follow links out of the selected editor project.
  for (const next of todo) {
    signal.throwIfAborted()
    if (path.relative(next.target, await realpath(next.target)) !== "") throw new Error("The archive destination changed")
    await authorize(next.source)
    for (const entry of await readdir(next.source, { withFileTypes: true })) {
      signal.throwIfAborted()
      if (++count > 4096) throw new Error("This Jianying project contains too many files")
      const original = path.join(next.source, entry.name)
      const destination = path.join(next.target, entry.name)
      await authorize(original)
      const stat = await lstat(original)
      if (path.relative(original, await realpath(original)) !== "" || stat.isSymbolicLink()) throw new Error("Jianying draft links are unsupported")
      if (stat.isDirectory()) {
        await mkdir(destination)
        todo.push({ source: original, target: destination })
        continue
      }
      bytes += stat.size
      if (!stat.isFile() || stat.nlink !== 1 || bytes > 512 * 1024 * 1024) throw new Error("The Jianying project exceeds the supported archive size or contains a special file")
      await pipeline(createReadStream(original), createWriteStream(destination, { flags: "wx" }), { signal })
    }
  }
}

function validateSrt(value: string) {
  const groups = value.replaceAll("\r\n", "\n").trim().split(/\n[ \t]*\n+/)
  let previous = 0
  for (const group of groups) {
    const [index, timing, ...text] = group.split("\n")
    const match = /^(\d{2,}):([0-5]\d):([0-5]\d),(\d{3})\s+-->\s+(\d{2,}):([0-5]\d):([0-5]\d),(\d{3})$/.exec(timing ?? "")
    if (!/^\d+$/.test(index) || !match || !text.join("").trim()) throw new Error("Invalid or empty SRT cue")
    const time = (at: number) => ((Number(match[at]) * 60 + Number(match[at + 1])) * 60 + Number(match[at + 2])) * 1000 + Number(match[at + 3])
    const start = time(1)
    const end = time(5)
    if (!Number.isSafeInteger(end) || start < previous || start >= end) throw new Error("Invalid or overlapping SRT timestamps")
    previous = end
  }
  return previous
}

export async function workflowFilmProbe() {
  const settings = Bun.file(path.join(homedir(), ".stodex", "video-agent-kit.json"))
  const config: unknown = !process.env.STODEX_VIDEO_FFMPEG_DIR && await settings.exists()
    ? JSON.parse((await settings.text()).replace(/^\uFEFF/, "")) : undefined
  const dir = process.env.STODEX_VIDEO_FFMPEG_DIR || (object(config) && typeof config.ffmpeg_dir === "string" ? config.ffmpeg_dir : undefined)
  const exe = (dir && path.isAbsolute(dir) && Bun.which("ffprobe", { PATH: dir })) || Bun.which("ffprobe")
  if (!exe) throw new Error("Film verification needs FFprobe. Configure ffmpeg_dir in Video Agent Kit or add FFprobe to PATH.")
  return exe
}
