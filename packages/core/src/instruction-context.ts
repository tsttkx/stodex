export * as InstructionContext from "./instruction-context"

import { Array, Effect, Layer, Schedule, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/unstable/http"
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "path"
import { ClaudeInstructions } from "./claude-instructions"
import { Config } from "./config"
import { makeLocationNode } from "./effect/app-node"
import { httpClient } from "./effect/app-node-platform"
import { FSUtil } from "./fs-util"
import { Flag } from "./flag/flag"
import { Global } from "./global"
import { Location } from "./location"
import { AbsolutePath } from "./schema"
import { SystemContext } from "./system-context/index"
import { SystemContextRegistry } from "./system-context/registry"

class File extends Schema.Class<File>("InstructionContext.File")({
  path: AbsolutePath,
  content: Schema.String,
}) {}

const Files = Schema.Array(File)
const key = SystemContext.Key.make("core/instructions")
const claudeKey = SystemContext.Key.make("core/claude-instructions")

type ConfiguredInstruction =
  | {
      readonly type: "local"
      readonly value: string
      readonly paths: ReadonlyArray<string> | SystemContext.Unavailable
    }
  | { readonly type: "remote"; readonly value: string }

export const resolvePaths = Effect.fn("InstructionContext.resolvePaths")(function* (input: {
  readonly fs: FSUtil.Interface
  readonly config: Config.Interface
  readonly global: Global.Interface
  readonly location: Location.Interface
}) {
  const start = yield* input.fs.resolve(input.location.directory)
  const stop = yield* input.fs.resolve(input.location.project.directory)
  const fromProject = relative(stop, start)
  const insideProject =
    fromProject === "" || (fromProject !== ".." && !fromProject.startsWith(`..${sep}`) && !isAbsolute(fromProject))
  const discovered = new Set(
    yield* Effect.forEach(
      Flag.OPENCODE_DISABLE_PROJECT_CONFIG || !insideProject
        ? []
        : yield* input.fs.up({
            targets: ["STODEX.md", "STODEX.local.md"],
            start,
            stop,
          }),
      input.fs.resolve,
    ),
  )
  const entries = yield* input.config.entries()
  const discoveredClaude = yield* ClaudeInstructions.discover({ ...input, entries })
  const claude: ReadonlyArray<ClaudeInstructions.File> | typeof SystemContext.unavailable = Array.isArray(
    discoveredClaude,
  )
    ? discoveredClaude
    : SystemContext.unavailable
  const globalEntries = entries.filter(
    (entry) =>
      entry.type === "document" &&
      entry.path !== undefined &&
      normalize(relative(input.global.config, entry.path)) !== ".." &&
      !normalize(relative(input.global.config, entry.path)).startsWith(`..${sep}`),
  )
  const autoMemoryEnabled = (() => {
    const disabled = process.env.STODEX_DISABLE_AUTO_MEMORY
    if (disabled === "1" || disabled?.toLowerCase() === "true") return false
    if (disabled === "0" || disabled?.toLowerCase() === "false") return true
    return Config.latest(entries, "autoMemoryEnabled") ?? true
  })()
  const autoMemoryPath = autoMemoryEnabled
    ? join(
        validateMemoryPath(process.env.STODEX_MEMORY_PATH_OVERRIDE, input.global.home, false) ??
          validateMemoryPath(Config.latest(globalEntries, "autoMemoryDirectory"), input.global.home, true) ??
          join(
            process.env.STODEX_REMOTE_MEMORY_DIR ??
              Flag.STODEX_CONFIG_DIR ??
              Flag.OPENCODE_CONFIG_DIR ??
              input.global.config,
            "projects",
            sanitize(input.location.project.directory),
            "memory",
          ),
        "MEMORY.md",
      )
    : undefined
  const resolvedAutoMemoryPath = autoMemoryPath ? yield* input.fs.resolve(autoMemoryPath) : undefined
  const configured = yield* resolveConfigured({
    fs: input.fs,
    global: input.global,
    entries,
    start,
    stop: insideProject ? stop : start,
  })
  return {
    paths: Array.dedupe([
      yield* input.fs.resolve(join(input.global.config, "STODEX.md")),
      ...discovered,
      ...(resolvedAutoMemoryPath ? [resolvedAutoMemoryPath] : []),
    ]),
    discovered,
    resolvedAutoMemoryPath,
    configured,
    claude,
    claudePaths:
      claude === SystemContext.unavailable ? [] : claude.map((instruction) => instruction.path),
    configuredPaths: configured.flatMap((instruction) =>
      instruction.type === "local" && instruction.paths !== SystemContext.unavailable ? instruction.paths : [],
    ),
  }
})

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const config = yield* Config.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const registry = yield* SystemContextRegistry.Service
    const http = HttpClient.filterStatusOk(
      (yield* HttpClient.HttpClient).pipe(
        HttpClient.retryTransient({
          retryOn: "errors-and-responses",
          times: 2,
          schedule: Schedule.exponential(200).pipe(Schedule.jittered),
        }),
      ),
    )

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

    const claudeSource = (value: ReadonlyArray<ClaudeInstructions.File> | symbol) => {
      if (!Array.isArray(value))
        return SystemContext.make({
          key: claudeKey,
          codec: Schema.toCodecJson(ClaudeInstructions.Files),
          load: Effect.succeed(SystemContext.unavailable),
          baseline: ClaudeInstructions.render,
          update: (_previous, current) =>
            `These Claude Code instructions replace all previously loaded Claude Code instructions.\n\n${ClaudeInstructions.render(current)}`,
          removed: () => "Previously loaded Claude Code instructions no longer apply.",
        })
      const files = value as ReadonlyArray<ClaudeInstructions.File>
      if (files.length === 0) return SystemContext.empty
      return SystemContext.make({
        key: claudeKey,
        codec: Schema.toCodecJson(ClaudeInstructions.Files),
        load: Effect.succeed(files),
        baseline: ClaudeInstructions.render,
        update: (_previous, current) =>
          `These Claude Code instructions replace all previously loaded Claude Code instructions.\n\n${ClaudeInstructions.render(current)}`,
        removed: () => "Previously loaded Claude Code instructions no longer apply.",
      })
    }

    const observe = Effect.fn("InstructionContext.observe")(function* () {
      const resolved = yield* resolvePaths({ fs, config, global, location })
      const files = yield* Effect.forEach(
        resolved.paths,
        (path) =>
          fs.readFileStringSafe(path).pipe(
            Effect.map((content) =>
              content === undefined
                ? undefined
                : new File({
                    path: AbsolutePath.make(path),
                    content: path === resolved.resolvedAutoMemoryPath ? truncateEntrypointContent(content) : content,
                  }),
            ),
          ),
        { concurrency: "unbounded" },
      )
      const ambient = files.some((file, index) => file === undefined && resolved.discovered.has(resolved.paths[index]))
        ? source(SystemContext.unavailable)
        : files.some((file) => file !== undefined)
          ? source(files.filter((file): file is File => file !== undefined))
          : SystemContext.empty
      return SystemContext.combine([
        ambient,
        claudeSource(resolved.claude),
        ...resolved.configured.map((instruction) => configuredSource(instruction, fs, http)),
      ])
    })

    yield* registry.register({
      key,
      load: observe().pipe(
        Effect.catch(() =>
          Effect.succeed(
            SystemContext.combine([source(SystemContext.unavailable), claudeSource(SystemContext.unavailable)]),
          ),
        ),
        Effect.catchDefect(() =>
          Effect.succeed(
            SystemContext.combine([source(SystemContext.unavailable), claudeSource(SystemContext.unavailable)]),
          ),
        ),
      ),
    })
  }),
)

export const node = makeLocationNode({
  name: "instruction-context",
  layer,
  deps: [Config.node, FSUtil.node, Global.node, Location.node, SystemContextRegistry.node, httpClient],
})

const resolveConfigured = Effect.fn("InstructionContext.resolveConfigured")(function* (input: {
  readonly fs: FSUtil.Interface
  readonly global: Global.Interface
  readonly entries: ReadonlyArray<Config.Entry>
  readonly start: string
  readonly stop: string
}) {
  const values = Array.dedupe(
    input.entries.flatMap((entry) => (entry.type === "document" ? (entry.info.instructions ?? []) : [])),
  )
  return yield* Effect.forEach(values, (value): Effect.Effect<ConfiguredInstruction> => {
    if (value.startsWith("https://") || value.startsWith("http://")) return Effect.succeed({ type: "remote", value })
    const instruction = value.startsWith("~/") ? join(input.global.home, value.slice(2)) : value
    return (
      isAbsolute(instruction)
        ? input.fs.glob(basename(instruction), {
            cwd: dirname(instruction),
            absolute: true,
            include: "file",
          })
        : input.fs.globUp(
            instruction,
            Flag.OPENCODE_DISABLE_PROJECT_CONFIG ? input.global.config : input.start,
            Flag.OPENCODE_DISABLE_PROJECT_CONFIG ? input.global.config : input.stop,
          )
    ).pipe(
      Effect.flatMap((paths) => Effect.forEach(paths, input.fs.resolve, { concurrency: "unbounded" })),
      Effect.map((paths) => ({ type: "local" as const, value, paths: Array.dedupe(paths.toSorted()) })),
      Effect.catch(() => Effect.succeed({ type: "local", value, paths: SystemContext.unavailable } as const)),
    )
  })
})

function configuredSource(instruction: ConfiguredInstruction, fs: FSUtil.Interface, http: HttpClient.HttpClient) {
  const sourceKey = SystemContext.Key.make(
    `core/configured-instructions/${new Bun.CryptoHasher("sha256")
      .update(`${instruction.type}\0${instruction.value}`)
      .digest("hex")}`,
  )
  const removed = () => `Previously loaded instructions from configured source ${instruction.value} no longer apply.`
  if (instruction.type === "remote") {
    const load = http.execute(HttpClientRequest.get(instruction.value)).pipe(
      Effect.timeout(5000),
      Effect.flatMap((response) => response.text),
      Effect.catch(() => Effect.succeed(SystemContext.unavailable)),
      Effect.catchDefect(() => Effect.succeed(SystemContext.unavailable)),
    )
    return SystemContext.make({
      key: sourceKey,
      codec: Schema.toCodecJson(Schema.String),
      load,
      baseline: (content) => renderConfigured(instruction.value, content),
      update: (_previous, content) =>
        `These instructions replace all previously loaded instructions from configured source ${instruction.value}.\n\n${renderConfigured(instruction.value, content)}`,
      removed,
    })
  }
  if (instruction.paths === SystemContext.unavailable)
    return SystemContext.make({
      key: sourceKey,
      codec: Schema.toCodecJson(Files),
      load: Effect.succeed(SystemContext.unavailable),
      baseline: render,
      update: (_previous, current) =>
        `These instructions replace all previously loaded instructions from configured source ${instruction.value}.\n\n${render(current)}`,
      removed,
    })
  if (instruction.paths.length === 0) return SystemContext.empty
  const load = Effect.forEach(
    instruction.paths,
    (path) =>
      fs
        .readFileStringSafe(path)
        .pipe(
          Effect.map((content) =>
            content === undefined ? undefined : new File({ path: AbsolutePath.make(path), content }),
          ),
        ),
    { concurrency: "unbounded" },
  ).pipe(
    Effect.map((files) =>
      files.some((file) => file === undefined)
        ? SystemContext.unavailable
        : files.filter((file): file is File => file !== undefined),
    ),
    Effect.catch(() => Effect.succeed(SystemContext.unavailable)),
    Effect.catchDefect(() => Effect.succeed(SystemContext.unavailable)),
  )
  return SystemContext.make({
    key: sourceKey,
    codec: Schema.toCodecJson(Files),
    load,
    baseline: render,
    update: (_previous, current) =>
      `These instructions replace all previously loaded instructions from configured source ${instruction.value}.\n\n${render(current)}`,
    removed,
  })
}

function render(files: ReadonlyArray<File>) {
  return files.map((file) => `Instructions from: ${file.path}\n${file.content}`).join("\n\n")
}

function renderConfigured(source: string, content: string) {
  return `Instructions from: ${source}\n${content}`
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
    if (wasByteTruncated && !wasLineTruncated)
      return `${formatFileSize(byteCount)} (limit: ${formatFileSize(25_000)}) — index entries are too long`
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
