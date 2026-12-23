import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { parseFile, TrackType } from "music-metadata"
import { workflowFilmProbe } from "./film-delivery"

const tag = /(?:^|:)(?:title|artist|description|comment|lyrics|unsyncedlyrics|uslt|transcript|transcription|synopsis|summary)$/i

export async function mediaText(file: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(8000)
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
  const metadata = await parseFile(file, { skipCovers: true, includeChapters: true, signal: stop })
  const tags = metadata.common
  const lines = new Set([
    tags.title, tags.artist, tags.album, tags.longDescription, ...(tags.description ?? []),
    ...(tags.comments ?? []).map(comment => comment.text),
    ...(tags.chapters ?? []).map(chapter => chapter.title),
    ...(tags.lyrics ?? []).flatMap(lyrics => [lyrics.text, ...lyrics.syncText.map(line => line.text)]),
    ...(tags.customTags ?? []).filter(value => tag.test(value.name)).map(value => value.value),
    ...(metadata.native.matroska ?? []).filter(value => tag.test(value.id)).map(value => value.value),
    ...metadata.format.trackInfo.map(track => track.name),
  ].filter((value): value is string => typeof value === "string" && !!value.trim()))
  const tracks = metadata.format.trackInfo.filter(track => track.type === TrackType.subtitle)
  // Only open a local decoder for an actual text subtitle stream. Never run it
  // for an ordinary video, a cover image, a bitmap subtitle or an audio file.
  const captions = tracks.flatMap((track, index) =>
    /^(?:tx3g|text|wvtt|S_TEXT\/(?:UTF8|ASS|SSA|WEBVTT))$/i.test(track.codecId ?? "") ? [index] : [])
  if (!captions.length) return { text: [...lines].join("\n") }
  const format = /\.(?:mkv|webm)$/i.test(file) ? "matroska" : /\.(?:mp4|mov|m4v|3gp)$/i.test(file) ? "mov" : undefined
  const probe = format && await workflowFilmProbe().catch(() => undefined)
  const decoder = probe && Bun.which("ffmpeg", { PATH: path.dirname(probe) })
  if (!format || !decoder) return { text: [...lines].join("\n"), incomplete: true }
  const run = promisify(execFile)
  for (const index of captions) {
    stop.throwIfAborted()
    const result = await run(decoder, [
      "-nostdin", "-v", "error", "-protocol_whitelist", "file", "-f", format, "-i", file,
      "-map", "0:s:" + index, "-f", "srt", "pipe:1",
    ], { signal: stop, windowsHide: true, maxBuffer: 4 * 1024 * 1024, timeout: 5000 }).catch(() => undefined)
    // A missing decoder or a timeout is not proof that the media lacks the term.
    if (!result) return { text: [...lines].join("\n"), incomplete: true }
    lines.add(result.stdout.replace(/^\d+\r?\n\d\d:\d\d:\d\d,.*\r?\n/gm, ""))
  }
  return { text: [...lines].join("\n") }
}
