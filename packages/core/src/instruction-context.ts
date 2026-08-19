export * as InstructionContext from "./instruction-context"

import { Array, Effect, Layer, Schema } from "effect"
import { isAbsolute, join, normalize, relative, sep } from "path"
import { Config } from "./config"
import { FSUtil } from "./fs-util"
import { Flag } from "./flag/flag"
import { Global } from "./global"
import { Location } from "./location"
import { AbsolutePath } from "./schema"
import { SystemContext } from "./system-context/index"
import { SystemContextRegistry } from "./system-context/registry"
import { makeLocationNode } from "./effect/app-node"

class File extends Schema.Class<File>("InstructionContext.File")({
  path: AbsolutePath,
  content: Schema.String,
}) {}

const Files = Schema.Array(File)
const key = SystemContext.Key.make("core/instructions")

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const config = yield* Config.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const registry = yield* SystemContextRegistry.Service

    const source = (value: ReadonlyArray<File> | SystemContext.Unavailable) =>
      SystemContext.make({
        key,
        codec: Schema.toCodecJson(Files),
        load: Effect.succeed(value),
        baseline: render,
        update: (_previous, current) =>
          `These instructions replace all previously loaded ambient instructions.\n\n${render(current)}`,
        removed: () => "Previously loaded instructions no longer apply.",
      })

    const observe = Effect.fn("InstructionContext.observe")(function* () {
      const start = yield* fs.resolve(location.directory)
      const stop = yield* fs.resolve(location.project.directory)
      const fromProject = relative(stop, start)
      const insideProject =
        fromProject === "" || (fromProject !== ".." && !fromProject.startsWith(`..${sep}`) && !isAbsolute(fromProject))
      const discovered = new Set(
        yield* Effect.forEach(
          Flag.OPENCODE_DISABLE_PROJECT_CONFIG || !insideProject
            ? []
            : yield* fs.up({
                targets: ["STODEX.md", "STODEX.local.md"],
                start,
                stop,
              }),
          fs.resolve,
        ),
      )
      const entries = yield* config.entries()
      const globalEntries = entries.filter(
        (entry) =>
          entry.type === "document" &&
          entry.path !== undefined &&
          normalize(relative(global.config, entry.path)) !== ".." &&
          !normalize(relative(global.config, entry.path)).startsWith(`..${sep}`),
      )
      const autoMemoryEnabled = (() => {
        const disabled = process.env.STODEX_DISABLE_AUTO_MEMORY
        if (disabled === "1" || disabled?.toLowerCase() === "true") return false
        if (disabled === "0" || disabled?.toLowerCase() === "false") return true
        return Config.latest(globalEntries, "autoMemoryEnabled") ?? true
      })()
      const autoMemoryPath = autoMemoryEnabled
        ? join(
            validateMemoryPath(process.env.STODEX_MEMORY_PATH_OVERRIDE, global.home, false) ??
              validateMemoryPath(Config.latest(globalEntries, "autoMemoryDirectory"), global.home, true) ??
              join(
                process.env.STODEX_REMOTE_MEMORY_DIR ?? Flag.OPENCODE_CONFIG_DIR ?? global.config,
                "projects",
                sanitize(location.project.directory),
                "memory",
              ),
            "MEMORY.md",
          )
        : undefined
      const resolvedAutoMemoryPath = autoMemoryPath ? yield* fs.resolve(autoMemoryPath) : undefined
      const paths = Array.dedupe([
        yield* fs.resolve(join(global.config, "STODEX.md")),
        ...discovered,
        ...(resolvedAutoMemoryPath ? [resolvedAutoMemoryPath] : []),
      ])
      const files = yield* Effect.forEach(
        paths,
        (path) =>
          fs
            .readFileStringSafe(path)
            .pipe(
              Effect.map((content) =>
                content === undefined
                  ? undefined
                  : new File({
                      path: AbsolutePath.make(path),
                      content: path === resolvedAutoMemoryPath ? truncateEntrypointContent(content) : content,
                    }),
              ),
            ),
        { concurrency: "unbounded" },
      )
      if (files.some((file, index) => file === undefined && discovered.has(paths[index])))
        return SystemContext.unavailable
      return files.filter((file): file is File => file !== undefined)
    })

    yield* registry.register({
      key,
      load: observe().pipe(
        Effect.map((files) =>
          files === SystemContext.unavailable
            ? source(files)
            : files.length === 0
              ? SystemContext.empty
              : source(files),
        ),
        Effect.catch(() => Effect.succeed(source(SystemContext.unavailable))),
        Effect.catchDefect(() => Effect.succeed(source(SystemContext.unavailable))),
      ),
    })
  }),
)

export const node = makeLocationNode({
  name: "instruction-context",
  layer,
  deps: [Config.node, FSUtil.node, Global.node, Location.node, SystemContextRegistry.node],
})

function render(files: ReadonlyArray<File>) {
  return files.map((file) => `Instructions from: ${file.path}\n${file.content}`).join("\n\n")
}

function validateMemoryPath(raw: string | undefined, home: string, expandTilde: boolean) {
  if (!raw) return
  const candidate = (() => {
    if (!expandTilde || (!raw.startsWith("~/") && !raw.startsWith("~\\"))) return raw
    const rest = raw.slice(2)
    const normalized = normalize(rest || ".")
    if (normalized === "." || normalized === "..") return
    return join(home, rest)
  })()
  if (!candidate) return
  const normalized = normalize(candidate).replace(/[/\\]+$/, "")
  if (
    !isAbsolute(normalized) ||
    normalized.length < 3 ||
    /^[A-Za-z]:$/.test(normalized) ||
    normalized.startsWith("\\\\") ||
    normalized.startsWith("//") ||
    normalized.includes("\0")
  )
    return
  return (normalized + sep).normalize("NFC")
}

function sanitize(value: string) {
  const sanitized = value.replace(/[^a-zA-Z0-9]/g, "-")
  if (sanitized.length <= 200) return sanitized
  return `${sanitized.slice(0, 200)}-${Bun.hash(value).toString(36)}`
}

function truncateEntrypointContent(raw: string) {
  const trimmed = raw.trim()
  const contentLines = trimmed.split("\n")
  const lineCount = contentLines.length
  const byteCount = trimmed.length
  const wasLineTruncated = lineCount > 200
  const wasByteTruncated = byteCount > 25_000
  if (!wasLineTruncated && !wasByteTruncated) return trimmed

  const lineTruncated = wasLineTruncated ? contentLines.slice(0, 200).join("\n") : trimmed
  const truncated = (() => {
    if (lineTruncated.length <= 25_000) return lineTruncated
    const cutAt = lineTruncated.lastIndexOf("\n", 25_000)
    return lineTruncated.slice(0, cutAt > 0 ? cutAt : 25_000)
  })()
  const reason = (() => {
    if (wasByteTruncated && !wasLineTruncated) return `${formatFileSize(byteCount)} (limit: ${formatFileSize(25_000)}) — index entries are too long`
    if (wasLineTruncated && !wasByteTruncated) return `${lineCount} lines (limit: 200)`
    return `${lineCount} lines and ${formatFileSize(byteCount)}`
  })()
  return `${truncated}\n\n> WARNING: MEMORY.md is ${reason}. Only part of it was loaded. Keep index entries to one line under ~200 chars; move detail into topic files.`
}

function formatFileSize(sizeInBytes: number) {
  const kb = sizeInBytes / 1024
  if (kb < 1) return `${sizeInBytes} bytes`
  if (kb < 1024) return `${kb.toFixed(1).replace(/\.0$/, "")}KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb.toFixed(1).replace(/\.0$/, "")}MB`
  return `${(mb / 1024).toFixed(1).replace(/\.0$/, "")}GB`
}
