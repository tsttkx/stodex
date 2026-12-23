export * as ClaudeInstructions from "./claude-instructions"

import { Effect, Schema } from "effect"
import ignore from "ignore"
import { Lexer } from "marked"
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "path"
import { Config } from "./config"
import { ConfigClaudeSettings } from "./config/claude-settings"
import { ConfigMarkdown } from "./config/markdown"
import { FSUtil } from "./fs-util"
import { truthy } from "./flag/flag"
import { Global } from "./global"
import { Location } from "./location"
import { AbsolutePath } from "./schema"
import { SystemContext } from "./system-context/index"

const MEMORY_INSTRUCTION_PROMPT =
  "Codebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written."
const MAX_INCLUDE_DEPTH = 5
const TEXT_FILE_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".text",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".csv",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".js",
  ".ts",
  ".tsx",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".py",
  ".pyi",
  ".pyw",
  ".rb",
  ".erb",
  ".rake",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".kts",
  ".scala",
  ".c",
  ".cpp",
  ".cc",
  ".cxx",
  ".h",
  ".hpp",
  ".hxx",
  ".cs",
  ".swift",
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".ps1",
  ".bat",
  ".cmd",
  ".env",
  ".ini",
  ".cfg",
  ".conf",
  ".config",
  ".properties",
  ".sql",
  ".graphql",
  ".gql",
  ".proto",
  ".vue",
  ".svelte",
  ".astro",
  ".ejs",
  ".hbs",
  ".pug",
  ".jade",
  ".php",
  ".pl",
  ".pm",
  ".lua",
  ".r",
  ".dart",
  ".ex",
  ".exs",
  ".erl",
  ".hrl",
  ".clj",
  ".cljs",
  ".cljc",
  ".edn",
  ".hs",
  ".lhs",
  ".elm",
  ".ml",
  ".mli",
  ".f",
  ".f90",
  ".f95",
  ".for",
  ".cmake",
  ".make",
  ".makefile",
  ".gradle",
  ".sbt",
  ".rst",
  ".adoc",
  ".asciidoc",
  ".org",
  ".tex",
  ".latex",
  ".lock",
  ".log",
  ".diff",
  ".patch",
])

export const Scope = Schema.Literals(["Managed", "User", "Project", "Local"])
export type Scope = typeof Scope.Type

export class File extends Schema.Class<File>("ClaudeInstructions.File")({
  path: AbsolutePath,
  scope: Scope,
  content: Schema.String,
  parent: AbsolutePath.pipe(Schema.optional),
  globs: Schema.Array(Schema.String).pipe(Schema.optional),
}) {}

export const Files = Schema.Array(File)

type Input = {
  readonly fs: FSUtil.Interface
  readonly config: Config.Interface
  readonly global: Global.Interface
  readonly location: Location.Interface
  readonly entries?: ReadonlyArray<Config.Entry>
}

type Settings = {
  readonly excludes: ReadonlyArray<string>
  readonly includeExternal: boolean
}

type DiscoveryInput = Input & {
  readonly resolvedLocation?: { readonly start: string; readonly stop: string }
}

export const discover: (input: DiscoveryInput) => Effect.Effect<ReadonlyArray<File> | SystemContext.Unavailable> = Effect.fn(
  "ClaudeInstructions.discover",
)(
  function* (input: DiscoveryInput): Effect.fn.Return<ReadonlyArray<File>, FSUtil.Error> {
    if (
      truthy("CLAUDE_CODE_DISABLE_CLAUDE_MDS") ||
      truthy("STODEX_DISABLE_CLAUDE_CODE") ||
      truthy("STODEX_DISABLE_CLAUDE_CODE_PROMPT")
    )
      return []
    const start = input.resolvedLocation?.start ?? (yield* input.fs.resolve(input.location.directory))
    const stop = input.resolvedLocation?.stop ?? (yield* input.fs.resolve(input.location.project.directory))
    const fromProject = relative(stop, start)
    const insideProject =
      fromProject === "" || (fromProject !== ".." && !fromProject.startsWith(`..${sep}`) && !isAbsolute(fromProject))
    const entries = input.entries ?? (yield* input.config.entries())
    const settings = settingsFrom(entries)
    const processed = new Set<string>()
    const files: File[] = []

    const addFile = Effect.fnUntraced(function* (path: string, scope: Scope, includeExternal: boolean) {
      files.push(...(yield* processFile({ ...input, settings, processed, path, scope, includeExternal })))
    })
    const addRules = Effect.fnUntraced(function* (path: string, scope: Scope, includeExternal: boolean) {
      files.push(
        ...(yield* processRules({
          ...input,
          settings,
          processed,
          path,
          scope,
          includeExternal,
          conditional: false,
        })),
      )
    })

    const managed = managedDirectory()
    const roots = [
      { path: join(managed, "CLAUDE.md"), scope: "Managed", rules: false, external: settings.includeExternal },
      { path: join(managed, ".stodex", "rules"), scope: "Managed", rules: true, external: settings.includeExternal },
      { path: join(userDirectory(input.global), "CLAUDE.md"), scope: "User", rules: false, external: true },
      { path: join(userDirectory(input.global), "rules"), scope: "User", rules: true, external: true },
      ...(!truthy("STODEX_DISABLE_PROJECT_CONFIG") && insideProject ? directories(start, stop) : []).flatMap(
        (directory) =>
          [
            { path: join(directory, "CLAUDE.md"), scope: "Project", rules: false, external: settings.includeExternal },
            {
              path: join(directory, ".stodex", "CLAUDE.md"),
              scope: "Project",
              rules: false,
              external: settings.includeExternal,
            },
            {
              path: join(directory, ".stodex", "rules"),
              scope: "Project",
              rules: true,
              external: settings.includeExternal,
            },
            {
              path: join(directory, "CLAUDE.local.md"),
              scope: "Local",
              rules: false,
              external: settings.includeExternal,
            },
          ] as const,
      ),
      ...(truthy("CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD")
        ? ConfigClaudeSettings.additionalDirectoriesFromEnvironment()
        : []
      ).flatMap(
        (directory) =>
          [
            { path: join(directory, "CLAUDE.md"), scope: "Project", rules: false, external: settings.includeExternal },
            {
              path: join(directory, ".stodex", "CLAUDE.md"),
              scope: "Project",
              rules: false,
              external: settings.includeExternal,
            },
            {
              path: join(directory, ".stodex", "rules"),
              scope: "Project",
              rules: true,
              external: settings.includeExternal,
            },
          ] as const,
      ),
    ] as const
    // Probe independent ambient roots together, then preserve source/include
    // ordering below. No absence is retained beyond this observation; unknown
    // filesystem errors still take the normal processing/error path.
    const present = yield* Effect.forEach(
      roots,
      (root) => input.fs.exists(root.path).pipe(Effect.catch(() => Effect.succeed(true))),
      { concurrency: 16 },
    )
    for (const [index, root] of roots.entries()) {
      if (!present[index]) continue
      yield* (root.rules ? addRules : addFile)(root.path, root.scope, root.external)
    }

    return files
  },
  Effect.catch(() => Effect.succeed<SystemContext.Unavailable>(SystemContext.unavailable)),
  Effect.catchDefect(() => Effect.succeed<SystemContext.Unavailable>(SystemContext.unavailable)),
)

export const discoverAdditional: (
  input: Input & { readonly directories: ReadonlyArray<string> },
) => Effect.Effect<ReadonlyArray<File> | SystemContext.Unavailable> = Effect.fn(
  "ClaudeInstructions.discoverAdditional",
)(
  function* (
    input: Input & { readonly directories: ReadonlyArray<string> },
  ): Effect.fn.Return<ReadonlyArray<File>, FSUtil.Error> {
    if (
      truthy("CLAUDE_CODE_DISABLE_CLAUDE_MDS") ||
      truthy("STODEX_DISABLE_CLAUDE_CODE") ||
      truthy("STODEX_DISABLE_CLAUDE_CODE_PROMPT")
    )
      return []
    const entries = input.entries ?? (yield* input.config.entries())
    const settings = settingsFrom(entries)
    const processed = new Set<string>()
    const files: File[] = []
    const addFile = Effect.fnUntraced(function* (path: string) {
      files.push(
        ...(yield* processFile({
          ...input,
          settings,
          processed,
          path,
          scope: "Project",
          includeExternal: settings.includeExternal,
        })),
      )
    })
    const addRules = Effect.fnUntraced(function* (path: string) {
      files.push(
        ...(yield* processRules({
          ...input,
          settings,
          processed,
          path,
          scope: "Project",
          includeExternal: settings.includeExternal,
          conditional: false,
        })),
      )
    })
    for (const directory of input.directories) {
      yield* addFile(join(directory, "CLAUDE.md"))
      yield* addFile(join(directory, ".stodex", "CLAUDE.md"))
      yield* addRules(join(directory, ".stodex", "rules"))
    }
    return files
  },
  Effect.catch(() => Effect.succeed<SystemContext.Unavailable>(SystemContext.unavailable)),
  Effect.catchDefect(() => Effect.succeed<SystemContext.Unavailable>(SystemContext.unavailable)),
)

type NestedScan = {
  readonly emptyRules?: Set<string>
  readonly missingFiles?: Set<string>
}

type NestedInput = Input & { readonly target: string } & (
  | { readonly loaded: ReadonlySet<string> }
  | (NestedScan & { readonly resolvedLoaded: ReadonlySet<string> })
)

export const discoverNested: (
  input: NestedInput,
) => Effect.Effect<ReadonlyArray<File> | SystemContext.Unavailable> = Effect.fn("ClaudeInstructions.discoverNested")(
  function* (input: NestedInput): Effect.fn.Return<ReadonlyArray<File>, FSUtil.Error> {
    if (
      truthy("CLAUDE_CODE_DISABLE_CLAUDE_MDS") ||
      truthy("STODEX_DISABLE_CLAUDE_CODE") ||
      truthy("STODEX_DISABLE_CLAUDE_CODE_PROMPT")
    )
      return []
    const cwd = yield* input.fs.resolve(input.location.directory)
    const root = yield* input.fs.resolve(input.location.project.directory)
    const target = yield* input.fs.resolve(input.target)
    if (!FSUtil.contains(root, cwd) || !FSUtil.contains(cwd, target)) return []
    const entries = input.entries ?? (yield* input.config.entries())
    const settings = settingsFrom(entries)
    // Each target must match its own globs, but the runner has already resolved the batch's read history.
    const processed = new Set(
      "resolvedLoaded" in input
        ? input.resolvedLoaded
        : yield* Effect.forEach(input.loaded, input.fs.resolve, { concurrency: "unbounded" }),
    )
    const files: File[] = []
    const addConditionalRules = Effect.fnUntraced(function* (
      path: string,
      scope: Scope,
      base: string,
      external: boolean,
    ) {
      files.push(
        ...(yield* processRules({
          ...input,
          settings,
          processed,
          path,
          scope,
          includeExternal: external,
          conditional: true,
          target,
          base,
        })),
      )
    })

    const managed = managedDirectory()
    yield* addConditionalRules(join(managed, ".stodex", "rules"), "Managed", cwd, false)
    yield* addConditionalRules(join(userDirectory(input.global), "rules"), "User", cwd, true)
    if (truthy("STODEX_DISABLE_PROJECT_CONFIG")) return files

    const nested = directories(dirname(target), cwd).filter((directory) => directory !== cwd)
    for (const directory of nested) {
      files.push(
        ...(yield* processFile({
          ...input,
          settings,
          processed,
          path: join(directory, "CLAUDE.md"),
          scope: "Project",
          includeExternal: false,
        })),
        ...(yield* processFile({
          ...input,
          settings,
          processed,
          path: join(directory, ".stodex", "CLAUDE.md"),
          scope: "Project",
          includeExternal: false,
        })),
        ...(yield* processFile({
          ...input,
          settings,
          processed,
          path: join(directory, "CLAUDE.local.md"),
          scope: "Local",
          includeExternal: false,
        })),
      )
      const unconditionalProcessed = new Set(processed)
      files.push(
        ...(yield* processRules({
          ...input,
          settings,
          processed: unconditionalProcessed,
          path: join(directory, ".stodex", "rules"),
          scope: "Project",
          includeExternal: false,
          conditional: false,
        })),
      )
      yield* addConditionalRules(join(directory, ".stodex", "rules"), "Project", directory, false)
      for (const path of unconditionalProcessed) processed.add(path)
    }

    for (const directory of directories(cwd, root))
      yield* addConditionalRules(join(directory, ".stodex", "rules"), "Project", directory, false)
    return files
  },
  Effect.catch(() => Effect.succeed<SystemContext.Unavailable>(SystemContext.unavailable)),
  Effect.catchDefect(() => Effect.succeed<SystemContext.Unavailable>(SystemContext.unavailable)),
)

export function render(files: ReadonlyArray<File>) {
  if (files.length === 0) return ""
  return [
    MEMORY_INSTRUCTION_PROMPT,
    files
      .map((file) => {
        const description =
          file.scope === "Project"
            ? " (project instructions, checked into the codebase)"
            : file.scope === "Local"
              ? " (user's private project instructions, not checked in)"
              : " (user's private global instructions for all projects)"
        return `Contents of ${file.path}${description}:\n\n${file.content.trim()}`
      })
      .join("\n\n"),
  ].join("\n\n")
}

function settingsFrom(entries: ReadonlyArray<Config.Entry>): Settings {
  return {
    excludes: entries.flatMap((entry) => (entry.type === "document" ? (entry.info.claudeMdExcludes ?? []) : [])),
    includeExternal: Config.latest(entries, "claudeMdExternalIncludesApproved") ?? false,
  }
}

function managedDirectory() {
  if (process.platform === "darwin") return "/Library/Application Support/ClaudeCode"
  if (process.platform === "win32") return "C:\\Program Files\\ClaudeCode"
  return "/etc/claude-code"
}

function userDirectory(global: Global.Interface) {
  return global.config.normalize("NFC")
}

function directories(start: string, stop: string) {
  const result: string[] = []
  let current = start
  while (true) {
    result.push(current)
    if (current === stop) break
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return result.reverse()
}

const processFile = Effect.fn("ClaudeInstructions.processFile")(function* (
  input: Input & NestedScan & {
    readonly settings: Settings
    readonly processed: Set<string>
    readonly path: string
    readonly scope: Scope
    readonly includeExternal: boolean
    readonly depth?: number
    readonly parent?: string
  },
): Effect.fn.Return<ReadonlyArray<File>, FSUtil.Error> {
  if ((input.depth ?? 0) >= MAX_INCLUDE_DEPTH || input.missingFiles?.has(input.path)) return []
  const canonical = yield* input.fs.resolve(input.path)
  if (
    input.processed.has(canonical) ||
    (input.scope !== "Managed" && excluded(input.path, canonical, input.settings.excludes, input.fs))
  )
    return []
  input.processed.add(canonical)
  const raw = yield* input.fs.readFileStringSafe(input.path).pipe(Effect.catch(() => Effect.succeed(undefined)))
  if (raw === undefined) {
    input.missingFiles?.add(input.path)
    return []
  }
  const parsed = parseContent(raw, input.path, canonical, input.global.home)
  if (!parsed || !parsed.content.trim()) return []
  const file = new File({
    path: AbsolutePath.make(input.path),
    scope: input.scope,
    content: parsed.content,
    parent: input.parent ? AbsolutePath.make(input.parent) : undefined,
    globs: parsed.globs,
  })
  const files: File[] = [file]
  for (const included of parsed.includes) {
    const resolved = yield* input.fs.resolve(included)
    if (!input.includeExternal && !FSUtil.contains(input.location.directory, resolved)) continue
    files.push(
      ...(yield* processFile({
        ...input,
        path: included,
        depth: (input.depth ?? 0) + 1,
        parent: input.path,
      })),
    )
  }
  return files
})

const processRules = Effect.fn("ClaudeInstructions.processRules")(function* (
  input: Input & NestedScan & {
    readonly settings: Settings
    readonly processed: Set<string>
    readonly path: string
    readonly scope: Scope
    readonly includeExternal: boolean
    readonly conditional: boolean
    readonly target?: string
    readonly base?: string
    readonly visited?: Set<string>
  },
): Effect.fn.Return<ReadonlyArray<File>, FSUtil.Error> {
  if (input.emptyRules?.has(input.path)) return []
  const canonical = yield* input.fs.resolve(input.path)
  const visited = input.visited ?? new Set<string>()
  if (visited.has(input.path) || visited.has(canonical)) return []
  visited.add(input.path)
  visited.add(canonical)
  const entries = yield* input.fs
    .readDirectoryEntries(canonical)
    .pipe(Effect.catch(() => Effect.succeed([] as FSUtil.DirEntry[])))
  if (!entries.length) input.emptyRules?.add(input.path)
  const files: File[] = []
  for (const entry of entries) {
    const path = join(input.path, entry.name)
    const resolved = yield* input.fs.resolve(path)
    const type =
      entry.type === "symlink"
        ? yield* input.fs.stat(resolved).pipe(
            Effect.map((info) => info.type),
            Effect.catch(() => Effect.succeed("Other" as const)),
          )
        : entry.type === "directory"
          ? "Directory"
          : entry.type === "file"
            ? "File"
            : "Other"
    if (type === "Directory") {
      files.push(...(yield* processRules({ ...input, path: resolved, visited })))
      continue
    }
    if (type !== "File" || !entry.name.endsWith(".md")) continue
    files.push(...(yield* processFile({ ...input, path: resolved })))
  }
  if (!input.conditional) return files.filter((file) => file.globs === undefined)
  if (!input.target || !input.base) return []
  const target = relative(input.base, input.target).replaceAll("\\", "/")
  if (!target || target === ".." || target.startsWith("../") || isAbsolute(target)) return []
  return files.filter((file) => file.globs && ignore().add(file.globs).ignores(target))
})

function parseContent(raw: string, path: string, includeBase: string, home: string) {
  const extension = extname(path).toLowerCase()
  if (extension && !TEXT_FILE_EXTENSIONS.has(extension)) return
  const markdown = ConfigMarkdown.parseOption(raw)
  if (!markdown) return
  const globs = parsePaths(markdown.data.paths)
  const tokens = new Lexer({ gfm: false }).lex(markdown.content)
  return {
    content: markdown.content.includes("<!--") ? stripComments(tokens) : markdown.content,
    includes: extractIncludes(tokens, includeBase, home),
    globs,
  }
}

function parsePaths(value: unknown) {
  if (typeof value !== "string" && !Array.isArray(value)) return
  const input = typeof value === "string" ? [value] : value.filter((item): item is string => typeof item === "string")
  const budget = { patterns: 1_000, bytes: 4 * 1024 * 1024 }
  const patterns = input
    .flatMap(splitPatterns)
    .flatMap((pattern) => expandBraces(pattern, budget))
    .map((pattern) => (pattern.endsWith("/**") ? pattern.slice(0, -3) : pattern))
    .filter((pattern) => pattern.length > 0)
  if (patterns.length === 0 || patterns.every((pattern) => pattern === "**")) return
  return patterns
}

function splitPatterns(input: string) {
  const parts: string[] = []
  let current = ""
  let depth = 0
  for (const char of input) {
    if (char === "{") depth++
    if (char === "}") depth--
    if (char === "," && depth === 0) {
      if (current.trim()) parts.push(current.trim())
      current = ""
      continue
    }
    current += char
  }
  if (current.trim()) parts.push(current.trim())
  return parts
}

function expandBraces(pattern: string, budget: { patterns: number; bytes: number }): string[] {
  const group = /^([^{]*)\{([^}]+)\}(.*)$/
  if (!group.test(pattern)) return [pattern]
  const pending = [pattern]
  const expanded: string[] = []
  let bytes = 0
  while (pending.length > 0) {
    const current = pending.pop()!
    const match = group.exec(current)
    if (!match) {
      bytes += Buffer.byteLength(current)
      if (bytes > budget.bytes) return [pattern]
      expanded.push(current)
      continue
    }
    const choices = match[2].split(",")
    if (expanded.length + pending.length + choices.length > budget.patterns) return [pattern]
    for (const part of choices.toReversed()) pending.push(`${match[1]}${part.trim()}${match[3]}`)
  }
  // An over-budget pattern remains literal and does not consume later patterns' allowance.
  budget.patterns -= expanded.length
  budget.bytes -= bytes
  return expanded
}

function stripComments(tokens: ReturnType<Lexer["lex"]>) {
  const comment = /<!--[\s\S]*?-->/g
  return tokens
    .flatMap((token) => {
      if (token.type !== "html") return [token.raw]
      const trimmed = token.raw.trimStart()
      if (!trimmed.startsWith("<!--") || !trimmed.includes("-->")) return [token.raw]
      const residue = token.raw.replace(comment, "")
      return residue.trim().length > 0 ? [residue] : []
    })
    .join("")
}

function extractIncludes(tokens: ReturnType<Lexer["lex"]>, base: string, home: string) {
  const result = new Set<string>()
  const extract = (content: string) => {
    const pattern = /(?:^|\s)@((?:[^\s\\]|\\ )+)/g
    let match: RegExpExecArray | null
    while ((match = pattern.exec(content)) !== null) {
      const fragment = match[1]?.split("#", 1)[0]?.replace(/\\ /g, " ")
      if (!fragment) continue
      const valid =
        fragment.startsWith("./") ||
        fragment.startsWith("~/") ||
        (fragment.startsWith("/") && fragment !== "/") ||
        (!fragment.startsWith("@") && !fragment.match(/^[#%^&*()]+/) && fragment.match(/^[\p{L}\p{N}\p{M}._-]/u))
      if (!valid) continue
      result.add(
        fragment.startsWith("~/")
          ? join(home, fragment.slice(2))
          : isAbsolute(fragment)
            ? fragment
            : resolve(dirname(base), fragment),
      )
    }
  }
  const visit = (items: ReadonlyArray<Record<string, unknown>>) => {
    for (const item of items) {
      if (item.type === "code" || item.type === "codespan") continue
      if (item.type === "html") {
        const raw = typeof item.raw === "string" ? item.raw : ""
        if (raw.trimStart().startsWith("<!--") && raw.includes("-->")) extract(raw.replace(/<!--[\s\S]*?-->/g, ""))
        continue
      }
      if (item.type === "text" && typeof item.text === "string") extract(item.text)
      if (Array.isArray(item.tokens)) visit(item.tokens as ReadonlyArray<Record<string, unknown>>)
      if (Array.isArray(item.items)) visit(item.items as ReadonlyArray<Record<string, unknown>>)
    }
  }
  visit(tokens as ReadonlyArray<Record<string, unknown>>)
  return [...result]
}

function excluded(path: string, canonical: string, patterns: ReadonlyArray<string>, fs: FSUtil.Interface) {
  if (patterns.length === 0) return false
  const values = [path, canonical].map((value) => value.replaceAll("\\", "/"))
  return patterns.some((pattern) => values.some((value) => fs.globMatch(pattern.replaceAll("\\", "/"), value)))
}
