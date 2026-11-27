export * as Config from "./config"

import { makeLocationNode } from "./effect/app-node"
import path from "path"
import { applyEdits, modify, type ParseError, parse } from "jsonc-parser"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { Permission } from "@stodex-ai/schema/permission"
import { FSUtil } from "./fs-util"
import { EffectFlock } from "./util/effect-flock"
import { ConfigFonts } from "./config/fonts"
import { Global } from "./global"
import { Flag } from "./flag/flag"
import { installedPersonalResources } from "./plugin/marketplace"
import { Location } from "./location"
import { Policy } from "./policy"
import { AbsolutePath } from "./schema"
import { ConfigAgent } from "./config/agent"
import { ConfigAttachments } from "./config/attachments"
import { ConfigCompaction } from "./config/compaction"
import { ConfigCommand } from "./config/command"
import { ConfigDirectory } from "./config/directory"
import { ConfigUserFile } from "./config/user-file"
import { ConfigExperimental } from "./config/experimental"
import { ConfigFormatter } from "./config/formatter"
import { ConfigHook } from "./config/hook"
import { ConfigLSP } from "./config/lsp"
import { ConfigMCP } from "./config/mcp"
import { ConfigModelAPI } from "./config/model-api"
import { ConfigPlugin } from "./config/plugin"
import { ConfigProvider } from "./config/provider"
import { ConfigReference } from "./config/reference"
import { ConfigToolOutput } from "./config/tool-output"
import { ConfigWatcher } from "./config/watcher"
import { ConfigClaudeSettings } from "./config/claude-settings"
import { ClaudePermissionUpdate } from "./permission/claude-update"
import { ConfigV1 } from "./v1/config/config"
import { ConfigMigrateV1 } from "./v1/config/migrate"
import { Database } from "./database/database"
import { SessionTable } from "./session/sql"
import { and, eq, sql } from "drizzle-orm"

export class Info extends Schema.Class<Info>("Config.Info")({
  $schema: Schema.optional(Schema.String).annotate({
    description: "JSON schema reference for configuration validation",
  }),
  shell: Schema.String.pipe(Schema.optional).annotate({
    description: "Default shell to use for terminal and shell tool execution",
  }),
  showTurnDuration: Schema.optional(Schema.Boolean).annotate({ description: "Show elapsed time after completed turns" }),
  showRecaps: Schema.optional(Schema.Boolean).annotate({ description: "Generate a brief recap after completed turns" }),
  editorMode: Schema.Literals(["normal", "vim", "emacs"]).pipe(Schema.optional).annotate({
    description: "Prompt editor mode; emacs is retained for backward compatibility",
  }),
  model: Schema.String.pipe(Schema.optional).annotate({
    description: "Default model to use when no session or agent model is selected",
  }),
  default_agent: Schema.String.pipe(Schema.optional).annotate({
    description: "Default primary agent to use when no session agent is selected",
  }),
  autoupdate: Schema.Union([Schema.Boolean, Schema.Literal("notify")])
    .pipe(Schema.optional)
    .annotate({
      description: "Automatically update or notify when a new version is available",
    }),
  share: Schema.Literals(["manual", "auto", "disabled"]).pipe(Schema.optional).annotate({
    description: "Control whether sessions may be shared manually, automatically, or not at all",
  }),
  enterprise: Schema.Struct({
    url: Schema.String.pipe(Schema.optional),
  })
    .pipe(Schema.optional)
    .annotate({
      description: "Enterprise sharing service configuration",
    }),
  username: Schema.String.pipe(Schema.optional).annotate({
    description: "Username displayed in conversations and used for telemetry identity",
  }),
  permissions: Permission.Ruleset.pipe(Schema.optional).annotate({
    description: "Ordered tool permission rules applied to agent tool use",
  }),
  // Keep invalid values available to the inbound policy, which treats them as hold.
  crossSessionInbound: Schema.Unknown.pipe(Schema.optional).annotate({
    description:
      "Receive independent session messages: accept, hold, or refuse. Project settings can only restrict delivery.",
  }),
  allowedMcpServers: Schema.Array(ConfigMCP.PolicyEntry).pipe(Schema.optional),
  deniedMcpServers: Schema.Array(ConfigMCP.PolicyEntry).pipe(Schema.optional),
  allowManagedMcpServersOnly: Schema.Boolean.pipe(Schema.optional),
  dialogExpiry: Schema.Literals(["60s", "5m", "10m", "never"]).pipe(Schema.optional).annotate({
    description: "Deadline for cross-session message approval; trusted user settings only",
  }),
  agents: Schema.Record(Schema.String, ConfigAgent.Info).pipe(Schema.optional).annotate({
    description: "Named built-in agent overrides and custom agent definitions",
  }),
  snapshots: Schema.Boolean.pipe(Schema.optional).annotate({
    description: "Enable snapshots used for undo and revert behavior",
  }),
  output_style: Schema.String.pipe(Schema.optional).annotate({
    description: "Claude Code-compatible output style name",
  }),
  outputStyle: Schema.String.pipe(Schema.optional).annotate({
    description: "Claude Code-compatible camelCase output style name",
  }),
  disableAllHooks: Schema.Boolean.pipe(Schema.optional).annotate({
    description: "Disable all hooks and statusLine execution",
  }),
  statusLine: Schema.Struct({
    type: Schema.Literal("command"),
    command: Schema.String,
    padding: Schema.Number.pipe(Schema.optional),
  })
    .pipe(Schema.optional)
    .annotate({ description: "Custom status line display configuration" }),
  fonts: Schema.optional(ConfigFonts.Fonts),
  copyFullResponse: Schema.Boolean.pipe(Schema.optional).annotate({
    description: "Copy the complete assistant response instead of selecting a code block",
  }),
  autoMemoryEnabled: Schema.Boolean.pipe(Schema.optional).annotate({
    description: "Enable CCB-compatible automatic project memory",
  }),
  autoMemoryDirectory: Schema.String.pipe(Schema.optional).annotate({
    description:
      "Trusted global override for automatic memory storage. Project configuration cannot redirect this path.",
  }),
  autoDreamEnabled: Schema.Boolean.pipe(Schema.optional).annotate({
    description: "Enable CCB-compatible background memory consolidation",
  }),
  watcher: ConfigWatcher.Info.pipe(Schema.optional).annotate({
    description: "Filesystem watcher configuration",
  }),
  formatter: ConfigFormatter.Info.pipe(Schema.optional).annotate({
    description: "Enable built-in formatters or configure formatter overrides",
  }),
  lsp: ConfigLSP.Info.pipe(Schema.optional).annotate({
    description: "Enable built-in language servers or configure server overrides",
  }),
  attachments: ConfigAttachments.Info.pipe(Schema.optional).annotate({
    description: "Attachment processing configuration",
  }),
  tool_output: ConfigToolOutput.Info.pipe(Schema.optional).annotate({
    description: "Tool output truncation thresholds",
  }),
  mcp: ConfigMCP.Info.pipe(Schema.optional).annotate({
    description: "MCP server configuration",
  }),
  compaction: ConfigCompaction.Info.pipe(Schema.optional).annotate({
    description: "Conversation compaction behavior",
  }),
  skills: Schema.String.pipe(Schema.Array, Schema.optional).annotate({
    description: "Additional paths or URLs to discover skills from",
  }),
  commands: Schema.Record(Schema.String, ConfigCommand.Info).pipe(Schema.optional).annotate({
    description: "Named slash command definitions",
  }),
  hooks: ConfigHook.Info.pipe(Schema.optional).annotate({
    description: "Claude Code-compatible lifecycle hook definitions",
  }),
  allowedHttpHookUrls: Schema.Array(Schema.String).pipe(Schema.optional).annotate({
    description:
      "URL patterns HTTP hooks may target. Arrays concatenate across configuration documents; an empty array blocks all HTTP hooks.",
  }),
  httpHookAllowedEnvVars: Schema.Array(Schema.String).pipe(Schema.optional).annotate({
    description:
      "Environment variables HTTP hooks may interpolate into headers. Arrays concatenate across configuration documents.",
  }),
  instructions: Schema.String.pipe(Schema.Array, Schema.optional).annotate({
    description: "Additional paths or URLs supplying ambient instructions",
  }),
  claudeMdExcludes: Schema.String.pipe(Schema.Array, Schema.optional).annotate({
    description: "Glob patterns excluding Claude Code instruction files from loading",
  }),
  claudeMdExternalIncludesApproved: Schema.Boolean.pipe(Schema.optional).annotate({
    description: "Allow project Claude Code instruction files to include paths outside the current directory",
  }),
  references: ConfigReference.Info.pipe(Schema.optional).annotate({
    description: "Named local directories or Git repositories available as external context",
  }),
  plugins: ConfigPlugin.Plugins.pipe(Schema.optional).annotate({
    description: "Ordered external plugin packages to load",
  }),
  experimental: ConfigExperimental.Experimental.pipe(Schema.optional),
  models: ConfigModelAPI.Info.pipe(Schema.Array, Schema.optional).annotate({
    description: "Concrete model API endpoints backed by exact models.dev catalog metadata",
  }),
  providers: Schema.Record(Schema.String, ConfigProvider.Info).pipe(Schema.optional),
}) {}

export class Document extends Schema.Class<Document>("Config.Document")({
  type: Schema.Literal("document"),
  path: Schema.String.pipe(Schema.optional),
  info: Info,
}) {}

export class Directory extends Schema.Class<Directory>("Config.Directory")({
  type: Schema.Literal("directory"),
  path: AbsolutePath,
}) {}

export type Entry = Document | Directory

export function latest<K extends keyof Info>(entries: readonly Entry[], key: K): Info[K] | undefined {
  return entries
    .filter((entry): entry is Document => entry.type === "document")
    .findLast((entry) => entry.info[key] !== undefined)?.info[key]
}

type ClaudeSettingSource = "userSettings" | "projectSettings" | "localSettings"
export type PermissionSource = ClaudeSettingSource
export type PermissionSourceInfo = ClaudePermissionUpdate.Settings

function claudeSettingSources(): ClaudeSettingSource[] | undefined {
  const value = process.env.STODEX_CLAUDE_SETTING_SOURCES
  if (value === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is ClaudeSettingSource =>
        item === "userSettings" || item === "projectSettings" || item === "localSettings",
    )
  } catch {
    return []
  }
}

export interface Interface {
  /** Returns location config documents and supplemental directories from lowest to highest priority. */
  readonly entries: () => Effect.Effect<Entry[]>
  /** Refresh cached documents while preserving the running Location services. */
  readonly reload?: () => Effect.Effect<void>
  readonly getPermissionSource?: (source: PermissionSource) => Effect.Effect<PermissionSourceInfo>
  readonly updatePermissionSource?: (input: {
    readonly source: PermissionSource
    readonly settings: PermissionSourceInfo
  }) => Effect.Effect<PermissionSourceInfo>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/v2/Config") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const flock = yield* EffectFlock.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const policy = yield* Policy.Service
    const database = yield* Effect.serviceOption(Database.Service)
    const placements = Option.isSome(database)
      ? yield* database.value.db
          .select({
            // Fork transcripts can dwarf the placement binding. Keep those bytes
            // inside SQLite instead of decoding every session's metadata in JS.
            metadata: sql`json_object('taskIsolation', json_extract(${SessionTable.metadata}, '$.taskIsolation'))`
              .mapWith(SessionTable.metadata),
          })
          .from(SessionTable)
          .where(and(
            eq(SessionTable.directory, location.directory),
            sql`json_type(${SessionTable.metadata}, '$.taskIsolation') = 'object'`,
            // JSON null is still a present Static Workflow key.
            sql`json_type(${SessionTable.metadata}, '$.staticWorkflow') IS NULL`,
          ))
          .all()
          .pipe(Effect.orDie)
      : []
    const origins = placements.flatMap(({ metadata }) => {
      if (metadata?.staticWorkflow !== undefined) return []
      const saved = Schema.decodeUnknownOption(
        Schema.Struct({
          directory: Schema.String,
          subpath: Schema.String,
          phase: Schema.Literal("active"),
          origin: Location.Ref,
        }),
      )(metadata?.taskIsolation).valueOrUndefined
      if (
        !saved ||
        path.resolve(saved.directory, saved.subpath) !== path.resolve(location.directory) ||
        saved.origin.workspaceID !== location.workspaceID
      )
        return []
      return [
        {
          directory: saved.origin.directory,
          root: path.resolve(
            saved.origin.directory,
            ...saved.subpath
              .split(/[\\/]/)
              .filter(Boolean)
              .map(() => ".."),
          ),
        },
      ]
    })
    if (new Set(origins.map((origin) => JSON.stringify(origin))).size > 1)
      return yield* Effect.die(new Error("The worktree has conflicting source configuration bindings"))
    const sourceDirectory = origins[0]?.directory ?? location.directory
    const sourceRoot = origins[0]?.root ?? location.project.directory
    const names = ["stodex.json", "stodex.jsonc"]
    const decodeOptions = { errors: "all", onExcessProperty: "ignore", propertyOrder: "original" } as const
    const decodeInfo = Schema.decodeUnknownOption(Info, decodeOptions)
    const decodeV1Info = Schema.decodeUnknownOption(ConfigV1.Info, decodeOptions)
    const settingSources = claudeSettingSources()
    const sourceEnabled = (source: ClaudeSettingSource) =>
      settingSources === undefined || settingSources.includes(source)

    const permissionSourceFile = Effect.fnUntraced(function* (source: PermissionSource) {
      if (source === "userSettings") return yield* ConfigUserFile.select(fs, global.config, "stodex.json")
      const directory = source === "localSettings" ? path.join(sourceDirectory, ConfigDirectory.primary) : sourceDirectory
      const candidates = names.map((name) => path.join(directory, name))
      const existing = yield* Effect.filter(candidates, fs.existsSafe)
      return existing.at(-1) ?? candidates[0]
    })

    const getPermissionSource = Effect.fn("Config.getPermissionSource")(function* (source: PermissionSource) {
      const text = yield* fs.readFileStringSafe(yield* permissionSourceFile(source)).pipe(Effect.orDie)
      if (!text) return { permission: {} }
      const errors: ParseError[] = []
      const input: unknown = parse(text, errors, { allowTrailingComma: true })
      if (errors.length || !input || typeof input !== "object" || Array.isArray(input)) return { permission: {} }
      const permission = Reflect.get(input, "permission")
      const permissionMode = Reflect.get(input, "permission_mode")
      return {
        permission: permission ?? {},
        ...(Schema.is(ClaudePermissionUpdate.Mode)(permissionMode) ? { permissionMode } : {}),
      }
    })

    const updatePermissionSource = Effect.fn("Config.updatePermissionSource")(function* (input: {
      readonly source: PermissionSource
      readonly settings: PermissionSourceInfo
    }) {
      const file = yield* permissionSourceFile(input.source)
      return yield* flock
        .withLock(
          Effect.gen(function* () {
            const before = (yield* fs.readFileStringSafe(file).pipe(Effect.orDie)) ?? "{}"
            const errors: ParseError[] = []
            const parsed: unknown = parse(before, errors, { allowTrailingComma: true })
            if (errors.length || !parsed || typeof parsed !== "object" || Array.isArray(parsed))
              return yield* Effect.die(new Error(`Cannot update permissions in invalid configuration: ${file}`))
            const withPermission = applyEdits(
              before,
              modify(before, ["permission"], input.settings.permission, {
                formattingOptions: { insertSpaces: true, tabSize: 2 },
              }),
            )
            const updated = applyEdits(
              withPermission,
              modify(withPermission, ["permission_mode"], input.settings.permissionMode, {
                formattingOptions: { insertSpaces: true, tabSize: 2 },
              }),
            )
            if (updated !== before) yield* fs.writeWithDirs(file, updated).pipe(Effect.orDie)
            return input.settings
          }),
          `config-file:${process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file)}`,
        )
        .pipe(Effect.orDie)
    })

    const parseDocument = (text: string, filepath?: string) => {
      const errors: ParseError[] = []
      const input: unknown = parse(text, errors, { allowTrailingComma: true })
      if (errors.length) return
      const sections = ConfigMigrateV1.isV1(input) && typeof input === "object" && input !== null
        ? ConfigMigrateV1.split(Object.fromEntries(Object.entries(input)))
        : undefined

      const info = Option.getOrUndefined(
        sections
          ? decodeV1Info(sections.legacy).pipe(
              Option.map(ConfigMigrateV1.migrate),
              Option.flatMap((migrated) =>
                decodeInfo(migrated).pipe(
                  Option.map((decoded) => {
                    const current = Option.getOrUndefined(decodeInfo(sections.current))
                    if (!current) return decoded
                    const overrides = Object.fromEntries(
                      Object.entries(current).filter(([, value]) => value !== undefined),
                    )
                    return new Info({ ...decoded, ...overrides })
                  }),
                ),
              ),
            )
          : decodeInfo(input),
      )
      if (!info) return
      return new Document({ type: "document", path: filepath, info })
    }

    const loadFile = Effect.fnUntraced(function* (filepath: string) {
      const text = yield* fs.readFileStringSafe(filepath)
      return text ? parseDocument(text, filepath) : undefined
    })

    const loadDirectory = Effect.fnUntraced(function* (directory: AbsolutePath) {
      return [
        ...(yield* Effect.forEach(names, (file) => loadFile(path.join(directory, file)), { concurrency: 4 }).pipe(
          Effect.map((configs) => configs.filter((config): config is Document => config !== undefined)),
        )),
        new Directory({ type: "directory", path: directory }),
      ]
    })

    const loadClaudeSettings = Effect.fnUntraced(function* (filepath: string) {
      const text = yield* fs.readFileStringSafe(filepath)
      if (!text) return
      const errors: ParseError[] = []
      const input: unknown = parse(text, errors, { allowTrailingComma: true })
      if (errors.length) return
      const info = Option.getOrUndefined(decodeInfo(ConfigClaudeSettings.v2(input)))
      if (!info) return
      return new Document({ type: "document", path: filepath, info })
    })

    const load = Effect.fn("Config.load")(function* () {
      const globalDirectory = AbsolutePath.make(global.config)
      const locationIsGlobal = path.resolve(sourceDirectory) === path.resolve(global.config)
      const discovered = locationIsGlobal
        ? []
        : yield* fs
            .up({
              targets: [...ConfigDirectory.names, ...names.toReversed()],
              start: sourceDirectory,
              stop: sourceRoot,
            })
            .pipe(Effect.orDie)
      const directories = [
        ...(sourceEnabled("userSettings") ? [globalDirectory] : []),
        ...discovered
          .filter(ConfigDirectory.is)
          .toReversed()
          .filter((directory) =>
            path.resolve(directory) === path.resolve(sourceDirectory, ConfigDirectory.primary)
              ? sourceEnabled("localSettings")
              : sourceEnabled("projectSettings"),
          )
          .map((directory) => AbsolutePath.make(directory)),
      ]
      // A config closer to the opened directory should win over one higher up.
      // Search starts nearby, so reverse the results before applying them.
      const directPaths = sourceEnabled("projectSettings")
        ? discovered.filter((item) => !ConfigDirectory.is(item)).toReversed()
        : []
      const direct = yield* Effect.forEach(directPaths, loadFile, { concurrency: 4 }).pipe(
        Effect.orDie,
        Effect.map((configs) => configs.filter((config): config is Document => config !== undefined)),
      )
      const supplementary = yield* Effect.forEach(directories, loadDirectory, { concurrency: 4 }).pipe(Effect.orDie)
      // Apply general settings first and more specific settings last:
      // global config, project files, then `.stodex` files.
      const additionalDirectories = ConfigClaudeSettings.additionalDirectoriesFromEnvironment()
      const additional = additionalDirectories.length
        ? [
            new Document({
              type: "document",
              info: new Info({
                skills: additionalDirectories.map((directory) => path.join(directory, ".stodex", "skills")),
              }),
            }),
          ]
        : []
      const flagSettings = process.env.STODEX_CLAUDE_FLAG_SETTINGS
        ? yield* loadClaudeSettings(process.env.STODEX_CLAUDE_FLAG_SETTINGS).pipe(
            Effect.map((document) => (document ? [document] : [])),
          )
        : []
      const inline = process.env.STODEX_CONFIG_CONTENT
      const inlineDocument = inline ? parseDocument(inline) : undefined
      const configs = [
        ...additional,
        ...(sourceEnabled("userSettings") ? (supplementary[0] ?? []) : []),
        ...direct,
        ...(sourceEnabled("userSettings") ? supplementary.slice(1).flat() : supplementary.flat()),
        ...(inlineDocument ? [inlineDocument] : []),
        ...flagSettings,
      ]
      // Rules use the opposite order so a user-global rule can override a
      // repository rule. Statement order inside each file stays unchanged.
      yield* policy.load(
        configs
          .filter((config): config is Document => config.type === "document")
          .toReversed()
          .flatMap((config) => config.info.experimental?.policies ?? []),
      )

      if (Flag.STODEX_PURE) return configs
      const specs = configs.flatMap((entry) => entry.type === "document"
        ? (entry.info.plugins ?? []).map((ref) => typeof ref === "string" ? ref : ref.package)
        : [])
      const bundles = yield* Effect.promise(() => installedPersonalResources(global.data, specs))
      return [...bundles.map((bundle) => new Document({
        type: "document", path: bundle.file, info: Option.getOrThrow(decodeInfo(ConfigMigrateV1.migrate(bundle))),
      })), ...configs]
    })
    const configs = yield* load()

    return Service.of({
      entries: Effect.fn("Config.entries")(function* () {
        return configs
      }),
      reload: Effect.fn("Config.reload")(function* () {
        const next = yield* load().pipe(Effect.orDie)
        configs.splice(0, configs.length, ...next)
      }),
      getPermissionSource,
      updatePermissionSource,
    })
  }),
)

export const locationLayer = layer.pipe(Layer.provideMerge(Policy.locationLayer))

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [FSUtil.node, EffectFlock.node, Global.node, Location.node, Policy.node, Database.node],
})
