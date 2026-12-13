import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { httpClient } from "@stodex-ai/core/effect/app-node-platform"
import { serviceUse } from "@stodex-ai/core/effect/service-use"
import path from "path"
import { fileURLToPath, pathToFileURL } from "url"
import os from "os"
import { mergeDeep } from "remeda/operations/mergeDeep"
import { Global } from "@stodex-ai/core/global"
import { installedPersonalResources, onPersonalPluginEdit } from "@stodex-ai/core/plugin/marketplace"
import { ConfigDirectory } from "@stodex-ai/core/config/directory"
import { ConfigUserFile } from "@stodex-ai/core/config/user-file"
import fsNode from "fs/promises"
import { Flag, truthy } from "@stodex-ai/core/flag/flag"
import { Auth } from "../auth"
import { Env } from "../env"
import { applyEdits, createScanner, modify, parseTree, type ParseError } from "jsonc-parser"
import { InstallationLocal, InstallationVersion } from "@stodex-ai/core/installation/version"
import { existsSync } from "fs"
import { Account } from "@/account/account"
import { isRecord } from "@/util/record"
import type { ConsoleState } from "@stodex-ai/core/v1/config/console-state"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { InstanceState } from "@/effect/instance-state"
import { Context, Duration, Effect, Exit, Fiber, Layer, Option, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/unstable/http"
import { EffectFlock } from "@stodex-ai/core/util/effect-flock"
import { containsPath, type InstanceContext } from "../project/instance-context"
import { ConfigV1 } from "@stodex-ai/core/v1/config/config"
import { ConfigClaudeSettings } from "@stodex-ai/core/config/claude-settings"
import { RemoteAuthError } from "@stodex-ai/core/v1/config/error"
import { ConfigPermissionV1 } from "@stodex-ai/core/v1/config/permission"
import { ConfigPluginV1 } from "@stodex-ai/core/v1/config/plugin"
import type { ConfigAgent } from "./agent"
import { ConfigManaged } from "./managed"
import { ConfigParse } from "./parse"
import { ConfigPaths } from "./paths"
import { ConfigPlugin } from "./plugin"
import { ConfigVariable } from "./variable"
import { ConfigMcpProject } from "./mcp-project"
import { Npm } from "@stodex-ai/core/npm"
import { withTransientReadRetry } from "@/util/effect-http-client"

declare const STODEX_SOURCE_CLI: string | undefined
declare const STODEX_BUNDLED_CLI: boolean | undefined

// Custom merge function that concatenates array fields instead of replacing them
// Keep remeda's deep conditional merge type out of hot config-loading paths; TS profiling showed it dominates here.
function mergeConfig(target: Info, source: Info): Info {
  return mergeDeep(target, source) as Info
}

function mergeConfigConcatArrays(target: Info, source: Info): Info {
  const merged = mergeConfig(target, source)
  // A higher-priority Stodex definition replaces an imported Claude server.
  // Enabled-only overrides still inherit its command, transport and origin.
  Object.entries(source.mcp ?? {}).forEach(([name, config]) => {
    if ("type" in config && target.mcp_origins?.[name]?.endsWith(".mcp.json")) merged.mcp![name] = config
  })
  if (target.instructions && source.instructions) {
    merged.instructions = Array.from(new Set([...target.instructions, ...source.instructions]))
  }
  if (target.allowedMcpServers && source.allowedMcpServers)
    merged.allowedMcpServers = [...target.allowedMcpServers, ...source.allowedMcpServers]
  if (target.deniedMcpServers && source.deniedMcpServers)
    merged.deniedMcpServers = [...target.deniedMcpServers, ...source.deniedMcpServers]
  return merged
}

function normalizeLoadedConfig(data: unknown) {
  if (!isRecord(data)) return data
  const copy = { ...data }
  // The shared document can hold native V2 definitions alongside their V1 counterparts.
  delete copy.providers
  delete copy.agents
  delete copy.hooks
  delete copy.allowedHttpHookUrls
  delete copy.httpHookAllowedEnvVars
  if (Object.hasOwn(copy, "snapshots")) {
    copy.snapshot = copy.snapshots
    delete copy.snapshots
  }
  const hadLegacy = "theme" in copy || "keybinds" in copy || "tui" in copy
  if (!hadLegacy) return copy
  delete copy.theme
  delete copy.keybinds
  delete copy.tui
  return copy
}

type ClaudeSettingSource = "userSettings" | "projectSettings" | "localSettings"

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

function claudeDirectories(name: string) {
  const value = process.env[name]
  if (!value) return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : []
  } catch {
    return []
  }
}

async function substituteWellKnownRemoteConfig(input: {
  value: unknown
  dir: string
  source: string
  env: Record<string, string>
}) {
  if (!isRecord(input.value) || typeof input.value.url !== "string") return undefined

  const url = await ConfigVariable.substitute({
    text: input.value.url,
    type: "virtual",
    dir: input.dir,
    source: input.source,
    env: input.env,
  })
  const headers = isRecord(input.value.headers)
    ? Object.fromEntries(
        await Promise.all(
          Object.entries(input.value.headers)
            .filter((entry): entry is [string, string] => typeof entry[1] === "string")
            .map(async ([key, value]) => [
              key,
              await ConfigVariable.substitute({
                text: value,
                type: "virtual",
                dir: input.dir,
                source: input.source,
                env: input.env,
              }),
            ]),
        ),
      )
    : undefined

  return { url, headers }
}

async function resolveLoadedPlugins<T extends { plugin?: ConfigPluginV1.Spec[] }>(config: T, filepath: string) {
  if (!config.plugin) return config
  for (let i = 0; i < config.plugin.length; i++) {
    // Normalize path-like plugin specs while we still know which config file declared them.
    // This prevents `./plugin.ts` from being reinterpreted relative to some later merge location.
    config.plugin[i] = await ConfigPlugin.resolvePluginSpec(config.plugin[i], filepath)
  }
  return config
}

export type Info = ConfigV1.Info & {
  // plugin_origins is derived state, not a persisted config field. It keeps each winning plugin spec together
  // with the file and scope it came from so later runtime code can make location-sensitive decisions.
  plugin_origins?: ConfigPlugin.Origin[]
  mcp_origins?: Record<string, string>
  mcp_errors?: Array<{ path: string; message: string }>
}

type State = {
  config: Info
  directories: string[]
  deps: Effect.Effect<Fiber.Fiber<void>>[]
  consoleState: ConsoleState
  diagnostics: Diagnostics
}

export type Diagnostics = {
  agentParseErrors: ConfigAgent.FailedFile[]
}

export interface Interface {
  readonly get: () => Effect.Effect<Info>
  readonly getGlobal: (fresh?: boolean) => Effect.Effect<Info>
  readonly getPermissionSource: (source: PermissionSource) => Effect.Effect<PermissionSourceInfo>
  readonly permissionSourceFile: (source: PermissionSource) => Effect.Effect<string>
  readonly getConsoleState: () => Effect.Effect<ConsoleState>
  readonly diagnostics: () => Effect.Effect<Diagnostics>
  readonly update: (config: Info) => Effect.Effect<void>
  readonly updateGlobal: (config: Info) => Effect.Effect<{ info: Info; changed: boolean }>
  readonly updatePermissionSource: (input: {
    source: PermissionSource
    permission: ConfigPermissionV1.Info
    permissionMode?: PermissionMode
  }) => Effect.Effect<PermissionSourceInfo>
  readonly invalidate: (scope?: "project" | "global") => Effect.Effect<void>
  readonly directories: () => Effect.Effect<string[]>
  readonly pluginSources: () => Effect.Effect<{ directories: string[]; origins: ConfigPlugin.Origin[] }>
  readonly waitForDependencies: () => Effect.Effect<void>
}

export type PermissionSource = "userSettings" | "projectSettings" | "localSettings"
export type PermissionMode = "acceptEdits" | "bypassPermissions" | "default" | "dontAsk" | "plan"
export type PermissionSourceInfo = {
  permission: ConfigPermissionV1.Info
  permissionMode?: PermissionMode
}

export class Service extends Context.Service<Service, Interface>()("@stodex/Config") {}

export const use = serviceUse(Service)

export function builtinComputerControlCommand() {
  // Split Bun chunks can retain source URLs even when launched from the compiled CLI.
  if (typeof STODEX_BUNDLED_CLI !== "undefined" && STODEX_BUNDLED_CLI) return [process.execPath, "mcp", "computer-control"]
  const cli = typeof STODEX_SOURCE_CLI === "string" ? STODEX_SOURCE_CLI : fileURLToPath(new URL("../index.ts", import.meta.url))
  return [process.execPath, "run", "--conditions=browser", cli, "mcp", "computer-control"]
}

export function localConfigFile(directory: string) {
  const candidates = ["stodex.jsonc", "stodex.json"].map((name) => path.join(directory, ".stodex", name))
  return candidates.find((file) => existsSync(file)) ?? candidates[1]!
}

function patchJsonc(input: string, patch: unknown, path: string[] = []): string {
  // A model's complete effort map may remove a mapping that existed in the previous profile.
  const effortMap = path.length === 6 && path[0] === "provider" && path[2] === "models" &&
    path[4] === "thinking" && path[5] === "effortMap"
  if (!isRecord(patch) || effortMap) {
    const edits = modify(input, path, patch, {
      formattingOptions: {
        insertSpaces: true,
        tabSize: 2,
      },
    })
    return applyEdits(input, edits)
  }

  return Object.entries(patch).reduce((result, [key, value]) => patchJsonc(result, value, [...path, key]), input)
}

function writable(info: Info) {
  const { plugin_origins: _plugin_origins, mcp_origins: _mcp_origins, mcp_errors: _mcp_errors, ...next } = info
  return next
}

function writableGlobal(info: Info) {
  const next = writable(info)
  // When a user changes config from a value back to default in the Desktop app, we don't want to leave a blank `"shell": "",` key
  if ("shell" in next && next.shell === "") return { ...next, shell: undefined }
  return next
}

// Preserve the file's spelling so Core and the legacy snapshot service see the same update.
function patchSettings(text: string, raw: unknown, patch: ReturnType<typeof writable>) {
  if (!Object.hasOwn(patch, "snapshot") || !isRecord(raw) || !Object.hasOwn(raw, "snapshots"))
    return patchJsonc(text, patch)
  const current = { ...patch, snapshots: patch.snapshot }
  if (!Object.hasOwn(raw, "snapshot")) delete current.snapshot
  return patchJsonc(text, current)
}

function normalizeAgentModelReset(config: Info): Info {
  if (!config.agent) return config
  return {
    ...config,
    agent: Object.fromEntries(
      Object.entries(config.agent).map(([name, agent]) =>
        agent?.model === "inherit" ? [name, { ...agent, model: undefined }] : [name, agent],
      ),
    ),
  }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const authSvc = yield* Auth.Service
    const accountSvc = yield* Account.Service
    const env = yield* Env.Service
    const npmSvc = yield* Npm.Service
    const http = yield* HttpClient.HttpClient
    const flock = yield* EffectFlock.Service

    const readConfigFile = (filepath: string) => fs.readFileStringSafe(filepath).pipe(Effect.orDie)

    const writeConfig = Effect.fnUntraced(function* (file: string, change: (text: string, raw: unknown) => string) {
      return yield* flock
        .withLock(
          Effect.gen(function* () {
            const before = yield* fs.readFileString(file).pipe(
              Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("{}")),
              Effect.orDie,
            )
            // Decode the legacy view for validation, but persist the original document:
            // other readers own V2 fields, and substitutions must never be written back.
            const raw = ConfigParse.jsonc(before, file)
            ConfigParse.schema(ConfigV1.Info, normalizeLoadedConfig(raw), file)
            const updated = change(before, raw)
            const info = ConfigParse.schema(
              ConfigV1.Info,
              normalizeLoadedConfig(ConfigParse.jsonc(updated, file)),
              file,
            )
            const changed = updated !== before
            if (changed) yield* fs.writeWithDirs(file, updated).pipe(Effect.orDie)
            return { info, changed }
          }),
          `config-file:${process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file)}`,
        )
        .pipe(Effect.orDie)
    })

    const fetchRemoteJson = Effect.fnUntraced(function* <S extends Schema.Top>(
      url: string,
      headers: Record<string, string> | undefined,
      schema: S,
      loginOrigin: string,
    ) {
      const response = yield* HttpClient.filterStatusOk(withTransientReadRetry(http))
        .execute(
          HttpClientRequest.get(url).pipe(HttpClientRequest.acceptJson, HttpClientRequest.setHeaders(headers ?? {})),
        )
        .pipe(
          Effect.catch((error) => Effect.die(new Error(`failed to fetch remote config from ${url}: ${String(error)}`))),
        )
      const body = yield* response.text.pipe(
        Effect.catch((error) => Effect.die(new Error(`failed to read remote config from ${url}: ${String(error)}`))),
      )
      // An auth proxy can answer with an HTML login page at HTTP 200 (passes filterStatusOk); treat it as a re-auth error, not a decode failure.
      const contentType = (response.headers["content-type"] ?? "").toLowerCase()
      if (contentType.includes("html") || /^\s*<!doctype|^\s*<html/i.test(body)) {
        return yield* Effect.die(new RemoteAuthError({ url: loginOrigin, remote: url }))
      }
      return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(body).pipe(
        Effect.catch((error) => Effect.die(new Error(`failed to decode remote config from ${url}: ${String(error)}`))),
      )
    })

    const loadConfig = Effect.fnUntraced(function* (
      text: string,
      options: { path: string } | { dir: string; source: string },
      env?: Record<string, string>,
    ) {
      const source = "path" in options ? options.path : options.source
      const expanded = yield* Effect.promise(() =>
        ConfigVariable.substitute(
          "path" in options
            ? { text, type: "path", path: options.path, env }
            : { text, type: "virtual", ...options, env },
        ),
      )
      const parsed = ConfigParse.jsonc(expanded, source)
      const data = ConfigParse.schema(ConfigV1.Info, normalizeLoadedConfig(parsed), source)
      // Stodex previously inserted the upstream schema while reading config files.
      // Remove that stale hint without expanding secrets or changing custom schemas.
      if (data.$schema === "https://opencode.ai/config.json") {
        delete data.$schema
        if ("path" in options) {
          yield* flock
            .withLock(
              Effect.gen(function* () {
                // Reading can race another writer; normalize only the latest locked document.
                const latest = yield* fs.readFileString(options.path)
                const errors: ParseError[] = []
                const document = parseTree(latest, errors, { allowTrailingComma: true })
                if (errors.length) return
                // jsonc-parser's property deletion also removes preceding comments.
                // Delete only the property and its separator, leaving surrounding trivia intact.
                const properties = document?.children ?? []
                const index = properties.findIndex((property) => property.children?.[0]?.value === "$schema")
                const property = properties[index]
                if (property?.children?.[1]?.value === "https://opencode.ai/config.json") {
                  const edits = [{ offset: property.offset, length: property.length, content: "" }]
                  const scanner = createScanner(latest, true)
                  scanner.setPosition(property.offset + property.length)
                  scanner.scan()
                  const followingComma = latest[scanner.getTokenOffset()] === ","
                  if (followingComma) {
                    edits.push({ offset: scanner.getTokenOffset(), length: 1, content: "" })
                  }
                  if (!followingComma && index > 0) {
                    const previous = properties[index - 1]!
                    scanner.setPosition(previous.offset + previous.length)
                    scanner.scan()
                    if (latest[scanner.getTokenOffset()] === ",")
                      edits.push({ offset: scanner.getTokenOffset(), length: 1, content: "" })
                  }
                  yield* fs.writeFileString(options.path, applyEdits(latest, edits))
                }
              }),
              `config-file:${process.platform === "win32" ? path.resolve(options.path).toLowerCase() : path.resolve(options.path)}`,
            )
            .pipe(Effect.catch(() => Effect.void))
        }
      }
      const origins = Object.entries(data.mcp ?? {}).filter(([, entry]) => "type" in entry)
      const info: Info = origins.length
        ? { ...data, mcp_origins: Object.fromEntries(origins.map(([name]) => [name, source])) }
        : data
      if (!("path" in options)) return info

      yield* Effect.promise(() => resolveLoadedPlugins(data, options.path))
      return { ...info, ...data }
    })

    const loadFile = Effect.fnUntraced(function* (filepath: string, env?: Record<string, string>) {
      yield* Effect.logInfo("loading", { path: filepath })
      const text = yield* readConfigFile(filepath)
      if (!text) return {} as Info
      return yield* loadConfig(text, { path: filepath }, env)
    })

    const loadClaudeSettingsFile = Effect.fnUntraced(function* (filepath: string, env?: Record<string, string>) {
      yield* Effect.logInfo("loading Claude flag settings", { path: filepath })
      const text = yield* readConfigFile(filepath)
      if (!text) return {} as Info
      const parsed = ConfigParse.jsonc(text, filepath)
      return yield* loadConfig(
        JSON.stringify(ConfigClaudeSettings.v1(parsed)),
        {
          dir: path.dirname(filepath),
          source: filepath,
        },
        env,
      )
    })

    const permissionSourceFile = Effect.fnUntraced(function* (source: PermissionSource) {
      if (source === "userSettings") return yield* ConfigUserFile.select(fs, Global.make().config, "stodex.jsonc")
      const ctx = yield* InstanceState.context
      const dir = source === "localSettings" ? path.join(ctx.directory, ".stodex") : ctx.directory
      const candidates = ["stodex.jsonc", "stodex.json"].map((name) => path.join(dir, name))
      return candidates.find((file) => existsSync(file)) ?? candidates[0]
    })

    const getPermissionSource = Effect.fn("Config.getPermissionSource")(function* (source: PermissionSource) {
      const info = yield* loadFile(yield* permissionSourceFile(source))
      return {
        permission: info.permission ?? {},
        ...(info.permission_mode ? { permissionMode: info.permission_mode } : {}),
      }
    })

    const writePermissionSource = Effect.fnUntraced(function* (input: {
      source: PermissionSource
      permission: ConfigPermissionV1.Info
      permissionMode?: PermissionMode
    }) {
      const file = yield* permissionSourceFile(input.source)
      const result = yield* writeConfig(file, (before) => {
        const withPermission = applyEdits(
          before,
          modify(before, ["permission"], input.permission, {
            formattingOptions: { insertSpaces: true, tabSize: 2 },
          }),
        )
        return applyEdits(
          withPermission,
          modify(withPermission, ["permission_mode"], input.permissionMode, {
            formattingOptions: { insertSpaces: true, tabSize: 2 },
          }),
        )
      })
      if (input.source === "userSettings" && result.changed) yield* invalidateGlobal
      return {
        permission: input.permission,
        ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      }
    })

    const loadGlobal = Effect.fnUntraced(function* (env?: Record<string, string>) {
      let result: Info = {}
      // Avoid creating a default file when configuration is explicitly routed elsewhere.
      if (!Flag.STODEX_CONFIG && !Flag.STODEX_CONFIG_DIR && !Flag.STODEX_CONFIG_CONTENT) {
        const directory = Global.make().config
        const file = path.join(directory, "stodex.jsonc")
        if (!existsSync(file) && !existsSync(path.join(directory, "stodex.json"))) {
          // Another process may install the user's configuration after the check.
          yield* fs.ensureDir(directory).pipe(
            Effect.andThen(fs.writeFileString(file, "{}", { flag: "wx" })),
            Effect.catch(() => Effect.void),
          )
        }
      }
      result = mergeConfig(result, yield* loadFile(path.join(Global.make().config, "stodex.json"), env))
      result = mergeConfig(result, yield* loadFile(path.join(Global.make().config, "stodex.jsonc"), env))

      const legacy = path.join(Global.make().config, "config")
      if (existsSync(legacy)) {
        yield* Effect.promise(() =>
          import(pathToFileURL(legacy).href, { with: { type: "toml" } })
            .then(async (mod) => {
              const { provider, model, ...rest } = mod.default
              if (provider && model) result.model = `${provider}/${model}`
              result = mergeConfig(result, rest)
              await fsNode.writeFile(path.join(Global.make().config, "stodex.json"), JSON.stringify(result, null, 2))
              await fsNode.unlink(legacy)
            })
            .catch(() => {}),
        )
      }

      return result
    })

    const [cachedGlobal, invalidateGlobal] = yield* Effect.cachedInvalidateWithTTL(
      loadGlobal().pipe(
        Effect.tapError((error) =>
          Effect.logError("failed to load global config, using defaults", { error: String(error) }),
        ),
        Effect.orElseSucceed((): Info => ({})),
      ),
      Duration.infinity,
    )

    const getGlobal = Effect.fn("Config.getGlobal")(function* (fresh = false) {
      if (fresh) yield* invalidateGlobal
      return yield* cachedGlobal
    })

    const ensureGitignore = Effect.fn("Config.ensureGitignore")(function* (dir: string) {
      yield* fs.ensureDir(dir)
      const gitignore = path.join(dir, ".gitignore")
      const hasIgnore = yield* fs.existsSafe(gitignore)
      if (!hasIgnore) {
        yield* fs
          .writeFileString(
            gitignore,
            ["node_modules", "package.json", "package-lock.json", "bun.lock", ".gitignore"].join("\n"),
          )
          .pipe(
            Effect.catchIf(
              (e) => e.reason._tag === "PermissionDenied",
              () => Effect.void,
            ),
          )
      }
    })

    const loadInstanceState = Effect.fn("Config.loadInstanceState")(
      function* (ctx: InstanceContext) {
        const auth = yield* authSvc.all().pipe(Effect.orDie)
        const settingSources = claudeSettingSources()
        const sourceEnabled = (source: ClaudeSettingSource) =>
          settingSources === undefined || settingSources.includes(source)

        let result: Info = {}
        const authEnv: Record<string, string> = {}
        const consoleManagedProviders = new Set<string>()
        const agentParseErrors: ConfigAgent.FailedFile[] = []
        const reportAgentParseError = (failure: ConfigAgent.FailedFile) => {
          if (
            agentParseErrors.some((candidate) => candidate.path === failure.path && candidate.error === failure.error)
          )
            return
          agentParseErrors.push(failure)
        }
        let activeOrgName: string | undefined

        const pluginScopeForSource = Effect.fnUntraced(function* (source: string) {
          if (source.startsWith("http://") || source.startsWith("https://")) return "global"
          if (source === "STODEX_CONFIG_CONTENT") return "local"
          if (containsPath(source, ctx)) return "local"
          return "global"
        })

        const mergePluginOrigins = Effect.fnUntraced(function* (
          source: string,
          // mergePluginOrigins receives raw Specs from one config source, before provenance for this merge step
          // is attached.
          list: ConfigPluginV1.Spec[] | undefined,
          // Scope can be inferred from the source path, but some callers already know whether the config should
          // behave as global or local and can pass that explicitly.
          kind?: ConfigPlugin.Scope,
        ) {
          if (!list?.length) return
          const hit = kind ?? (yield* pluginScopeForSource(source))
          // Merge newly seen plugin origins with previously collected ones, then dedupe by plugin identity while
          // keeping the winning source/scope metadata for downstream installs, writes, and diagnostics.
          const plugins = ConfigPlugin.deduplicatePluginOrigins([
            ...(result.plugin_origins ?? []),
            ...list.map((spec) => ({ spec, source, scope: hit })),
          ])
          result.plugin = plugins.map((item) => item.spec)
          result.plugin_origins = plugins
        })

        const merge = (source: string, next: Info, kind?: ConfigPlugin.Scope) => {
          // Plugin entries and their provenance must merge together, even when a project lists no plugins.
          const { plugin, ...fields } = next
          result = mergeConfigConcatArrays(result, fields)
          return mergePluginOrigins(source, plugin, kind)
        }

        for (const [key, value] of Object.entries(auth)) {
          if (value.type === "wellknown") {
            const url = key.replace(/\/+$/, "")
            authEnv[value.key] = value.token
            const wellknownURL = `${url}/.well-known/stodex`
            yield* Effect.logDebug("fetching remote config", { url: wellknownURL })
            const wellknown = yield* fetchRemoteJson(wellknownURL, undefined, ConfigV1.WellKnown, url)
            const remote = yield* Effect.promise(() =>
              substituteWellKnownRemoteConfig({
                value: wellknown.remote_config,
                dir: url,
                source: wellknownURL,
                env: authEnv,
              }),
            )
            const fetchedConfig = remote
              ? yield* Effect.gen(function* () {
                  yield* Effect.logDebug("fetching remote config", { url: remote.url })
                  const data = yield* fetchRemoteJson(remote.url, remote.headers, Schema.Json, url)
                  if (isRecord(data) && isRecord(data.config)) return data.config
                  if (isRecord(data)) return data
                  return yield* Effect.die(
                    new Error(`failed to decode remote config from ${remote.url}: expected object`),
                  )
                })
              : {}
            const remoteConfig = mergeConfig(isRecord(wellknown.config) ? wellknown.config : {}, fetchedConfig)
            const source = wellknownURL
            const next = yield* loadConfig(
              JSON.stringify(remoteConfig),
              {
                dir: path.dirname(source),
                source,
              },
              authEnv,
            )
            yield* merge(source, next, "global")
            yield* Effect.logDebug("loaded remote config from well-known", { url })
          }
        }

        if (sourceEnabled("userSettings")) {
          const global = Object.keys(authEnv).length ? yield* loadGlobal(authEnv) : yield* getGlobal()
          yield* merge(Global.make().config, global, "global")
        }

        const configFile = Flag.STODEX_CONFIG
        if (configFile) {
          yield* merge(configFile, yield* loadFile(configFile, authEnv))
          yield* Effect.logDebug("loaded custom config", { path: configFile })
        }

        if (!Flag.STODEX_DISABLE_PROJECT_CONFIG && sourceEnabled("projectSettings") && path.relative(Global.make().config, ctx.directory) !== "") {
          const projectMcp = yield* ConfigMcpProject.load(ctx.directory).pipe(Effect.provideService(FSUtil.Service, fs))
          result.mcp = { ...result.mcp, ...projectMcp.mcp }
          result.mcp_origins = { ...result.mcp_origins, ...projectMcp.origins }
          result.mcp_errors = projectMcp.errors
          for (const file of yield* ConfigPaths.files("stodex", ctx.directory, ctx.worktree).pipe(Effect.orDie)) {
            yield* merge(file, yield* loadFile(file, authEnv), "local")
          }
        }

        result.agent = result.agent || {}
        result.mode = result.mode || {}
        result.plugin = result.plugin || []

        const directories = (yield* ConfigPaths.directories(ctx.directory, ctx.worktree)).filter((dir) => {
          if (settingSources === undefined) return true
          if (path.resolve(dir) === path.resolve(Global.make().config)) return sourceEnabled("userSettings")
          if (path.resolve(dir) === path.resolve(path.join(ctx.directory, ".stodex")))
            return sourceEnabled("localSettings")
          return sourceEnabled("projectSettings")
        })

        const configDirectory = Flag.STODEX_CONFIG_DIR
        if (configDirectory) {
          yield* Effect.logDebug("loading config from configured directory", { path: configDirectory })
        }

        const deps: Effect.Effect<Fiber.Fiber<void>>[] = []
        const pluginPackage = new URL(
          "../../plugin/package.json",
          typeof STODEX_SOURCE_CLI === "string"
            ? pathToFileURL(STODEX_SOURCE_CLI)
            : new URL("../cli.ts", import.meta.url),
        )

        for (const dir of directories) {
          if (ConfigDirectory.is(dir) || dir === configDirectory) {
            for (const file of ["stodex.json", "stodex.jsonc"]) {
              const source = path.join(dir, file)
              yield* Effect.logDebug(`loading config from ${source}`)
              yield* merge(source, yield* loadFile(source, authEnv))
              result.agent ??= {}
              result.mode ??= {}
              result.plugin ??= []
            }
          }

          yield* ensureGitignore(dir).pipe(Effect.orDie)

          const dep = yield* npmSvc
            .install(dir, {
              add: [
                {
                  name: "@stodex-ai/plugin",
                  version:
                    InstallationLocal && existsSync(pluginPackage)
                      ? `file:${fileURLToPath(new URL(".", pluginPackage))}`
                      : InstallationLocal
                        ? undefined
                        : InstallationVersion,
                },
              ],
            })
            .pipe(
              Effect.exit,
              Effect.tap((exit) =>
                Exit.isFailure(exit)
                  ? Effect.logWarning("background dependency install failed", { dir, error: String(exit.cause) })
                  : Effect.void,
              ),
              Effect.asVoid,
              Effect.forkDetach,
              // Plugins and local tools already wait before importing. Start
              // once on demand; cancelling one waiter must not stop the install.
              Effect.cached,
            )
          deps.push(dep)

          // An empty config directory has no Markdown or plugin trees to walk. If we cannot
          // list the directory, let the original scanners decide what is accessible.
          const names = yield* fs.readDirectoryEntries(dir).pipe(
            Effect.map((entries) => new Set(entries.map((entry) => entry.name.toLowerCase()))),
            Effect.orElseSucceed(() => undefined),
          )
          const has = (name: string) => !names || names.has(name) || names.has(name + "s")
          result.command ??= {}
          result.agent ??= {}
          if (has("command")) {
            const { ConfigCommand } = yield* Effect.promise(() => import("./command"))
            result.command = mergeDeep(result.command, yield* Effect.promise(() => ConfigCommand.load(dir)))
          }
          if (has("agent") || has("mode")) {
            const { ConfigAgent } = yield* Effect.promise(() => import("./agent"))
            if (has("agent"))
              result.agent = mergeDeep(
                result.agent,
                yield* Effect.promise(() => ConfigAgent.load(dir, reportAgentParseError)),
              )
            if (has("mode"))
              result.agent = mergeDeep(
                result.agent,
                yield* Effect.promise(() => ConfigAgent.loadMode(dir, reportAgentParseError)),
              )
          }
          // Auto-discovered plugins under project config directories are already local files, so ConfigPlugin.load
          // returns normalized Specs and we only need to attach origin metadata here.
          const list = has("plugin") ? yield* Effect.promise(() => ConfigPlugin.load(dir)) : []
          yield* mergePluginOrigins(dir, list)
        }

        if (process.env.STODEX_CLAUDE_FLAG_SETTINGS) {
          yield* merge(
            process.env.STODEX_CLAUDE_FLAG_SETTINGS,
            yield* loadClaudeSettingsFile(process.env.STODEX_CLAUDE_FLAG_SETTINGS, authEnv),
          )
          yield* Effect.logDebug("loaded Claude flag settings", { path: process.env.STODEX_CLAUDE_FLAG_SETTINGS })
        }

        const additionalDirectories = claudeDirectories("STODEX_CLAUDE_ADD_DIRS")
        if (additionalDirectories.length > 0) {
          result.skills = {
            ...result.skills,
            paths: [
              ...(result.skills?.paths ?? []),
              ...additionalDirectories.map((dir) => path.join(dir, ".stodex", "skills")),
            ],
          }
          if (truthy("CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD")) {
            const instructions = yield* Effect.forEach(
              additionalDirectories,
              (dir) =>
                fs
                  .glob("**/*.md", {
                    cwd: path.join(dir, ".stodex", "rules"),
                    absolute: true,
                    include: "file",
                    dot: true,
                    symlink: true,
                  })
                  .pipe(
                    Effect.catch(() => Effect.succeed([] as string[])),
                    Effect.map((rules) => [
                      path.join(dir, "CLAUDE.md"),
                      path.join(dir, ".stodex", "CLAUDE.md"),
                      ...rules.toSorted(),
                    ]),
                  ),
              { concurrency: 8 },
            )
            result.instructions = [...(result.instructions ?? []), ...instructions.flat()]
          }
        }

        const configContent = Flag.STODEX_CONFIG_CONTENT
        if (configContent) {
          const source = "STODEX_CONFIG_CONTENT"
          const next = yield* loadConfig(configContent, {
            dir: ctx.directory,
            source,
          })
          yield* merge(source, next, "local")
          yield* Effect.logDebug(`loaded custom config from ${source}`)
        }

        const activeAccount = Option.getOrUndefined(
          yield* accountSvc.active().pipe(Effect.catch(() => Effect.succeed(Option.none()))),
        )
        if (activeAccount?.active_org_id) {
          const accountID = activeAccount.id
          const orgID = activeAccount.active_org_id
          const url = activeAccount.url
          yield* Effect.gen(function* () {
            const [configOpt, tokenOpt] = yield* Effect.all(
              [accountSvc.config(accountID, orgID), accountSvc.token(accountID)],
              { concurrency: 2 },
            )
            if (Option.isSome(tokenOpt)) {
              process.env["STODEX_CONSOLE_TOKEN"] = tokenOpt.value
              yield* env.set("STODEX_CONSOLE_TOKEN", tokenOpt.value)
            }

            if (Option.isSome(configOpt)) {
              const source = `${url}/api/config`
              const next = yield* loadConfig(JSON.stringify(configOpt.value), {
                dir: path.dirname(source),
                source,
              })
              for (const providerID of Object.keys(next.provider ?? {})) {
                consoleManagedProviders.add(providerID)
              }
              yield* merge(source, next, "global")
            }
          }).pipe(
            Effect.withSpan("Config.loadActiveOrgConfig"),
            Effect.catch((err) =>
              Effect.logDebug("failed to fetch remote account config", {
                error: err instanceof Error ? err.message : String(err),
              }),
            ),
          )
        }

        const managedDir = ConfigManaged.managedConfigDir()
        const managedPolicies: Info[] = []
        if (existsSync(managedDir)) {
          for (const file of ["stodex.json", "stodex.jsonc"]) {
            const source = path.join(managedDir, file)
            const policy = yield* loadFile(source)
            managedPolicies.push(policy)
            yield* merge(source, policy, "global")
          }
        }

        // macOS managed preferences (.mobileconfig deployed via MDM) override everything
        const managed = yield* Effect.promise(() => ConfigManaged.readManagedPreferences())
        if (managed) {
          const policy = yield* loadConfig(managed.text, {
            dir: path.dirname(managed.source),
            source: managed.source,
          })
          managedPolicies.push(policy)
          result = mergeConfigConcatArrays(result, policy)
        }
        // This switch is accepted only from the OS-managed loading boundary.
        // A project or explicit definition cannot claim to be a managed source.
        result.allowManagedMcpServersOnly = managedPolicies.findLast(
          (policy) => policy.allowManagedMcpServersOnly !== undefined,
        )?.allowManagedMcpServersOnly
        if (result.allowManagedMcpServersOnly)
          result.allowedMcpServers = managedPolicies.some((policy) => policy.allowedMcpServers !== undefined)
            ? managedPolicies.flatMap((policy) => policy.allowedMcpServers ?? [])
            : undefined

        for (const [name, mode] of Object.entries(result.mode ?? {})) {
          result.agent = mergeDeep(result.agent ?? {}, {
            [name]: {
              ...mode,
              mode: "primary" as const,
            },
          })
        }

        if (Flag.STODEX_PERMISSION) {
          try {
            result.permission = mergeDeep(result.permission ?? {}, JSON.parse(Flag.STODEX_PERMISSION))
          } catch (err) {
            yield* Effect.logWarning("STODEX_PERMISSION contains invalid JSON, skipping", { err })
          }
        }

        if (result.tools) {
          const perms: Record<string, ConfigPermissionV1.Action> = {}
          for (const [tool, enabled] of Object.entries(result.tools)) {
            const action: ConfigPermissionV1.Action = enabled ? "allow" : "deny"
            if (tool === "write" || tool === "edit" || tool === "patch") {
              perms.edit = action
              continue
            }
            perms[tool] = action
          }
          result.permission = mergeDeep(perms, result.permission ?? {})
        }

        if (!result.username) {
          try {
            result.username = os.userInfo().username || "user"
          } catch (err) {
            yield* Effect.logWarning("failed to read system username, using fallback", { err })
            result.username = "user"
          }
        }

        if (result.autoshare === true && !result.share) {
          result.share = "auto"
        }

        if (Flag.STODEX_DISABLE_AUTOCOMPACT) {
          result.compaction = { ...result.compaction, auto: false }
        }
        if (Flag.STODEX_DISABLE_PRUNE) {
          result.compaction = { ...result.compaction, prune: false }
        }

        if (!Flag.STODEX_PURE && result.plugin?.length) {
          const bundles = yield* Effect.promise(() =>
            installedPersonalResources(Global.make().data, (result.plugin ?? []).map(ConfigPlugin.pluginSpecifier)),
          )
          for (const bundle of bundles) {
            if (bundle.mcp) result.mcp = { ...bundle.mcp, ...result.mcp }
            result.command = { ...bundle.command, ...result.command }
            result.agent = { ...bundle.agent, ...result.agent }
            result.skills = { ...result.skills, paths: [...new Set([...bundle.skills.paths, ...(result.skills?.paths ?? [])])] }
          }
        }
        const desktop = result.mcp?.["computer-control"]
        if (["win32", "darwin"].includes(process.platform) && (!desktop || !("type" in desktop))) {
          result.mcp = { ...result.mcp, "computer-control": { type: "local", command: builtinComputerControlCommand(), enabled: desktop?.enabled === true } }
        }

        return {
          config: result,
          directories,
          deps,
          consoleState: {
            consoleManagedProviders: Array.from(consoleManagedProviders),
            activeOrgName,
            switchableOrgCount: 0,
          },
          diagnostics: { agentParseErrors },
        }
      },
      Effect.provideService(FSUtil.Service, fs),
    )

    const state = yield* InstanceState.make<State>(
      Effect.fn("Config.state")(function* (ctx) {
        return yield* loadInstanceState(ctx).pipe(Effect.orDie)
      }),
    )

    const updatePermissionSource = Effect.fn("Config.updatePermissionSource")(function* (input: {
      source: PermissionSource
      permission: ConfigPermissionV1.Info
      permissionMode?: PermissionMode
    }) {
      const result = yield* writePermissionSource(input)
      yield* InstanceState.invalidate(state)
      return result
    })

    const get = Effect.fn("Config.get")(function* () {
      return yield* InstanceState.use(state, (s) => s.config)
    })

    const pluginSources = Effect.fn("Config.pluginSources")(function* () {
      // A metadata-only request has no instance disposer. Do not place its
      // configuration in the runtime cache for a later project startup.
      const ctx = yield* InstanceState.context
      const snapshot = (yield* InstanceState.has(state))
        ? yield* InstanceState.get(state)
        : yield* loadInstanceState(ctx).pipe(Effect.orDie)
      return { directories: snapshot.directories, origins: snapshot.config.plugin_origins ?? [] }
    })

    const directories = Effect.fn("Config.directories")(function* () {
      return yield* InstanceState.use(state, (s) => s.directories)
    })

    const getConsoleState = Effect.fn("Config.getConsoleState")(function* () {
      return yield* InstanceState.use(state, (s) => s.consoleState)
    })

    const diagnostics = Effect.fn("Config.diagnostics")(function* () {
      return yield* InstanceState.use(state, (s) => ({
        agentParseErrors: [...s.diagnostics.agentParseErrors],
      }))
    })

    const waitForDependencies = Effect.fn("Config.waitForDependencies")(function* () {
      yield* InstanceState.useEffect(state, (s) =>
        Effect.forEach(s.deps, (start) => start.pipe(Effect.flatMap(Fiber.join)), { concurrency: "unbounded" }).pipe(
          Effect.asVoid,
        ),
      )
    })

    const update = Effect.fn("Config.update")(function* (config: Info) {
      const dir = yield* InstanceState.directory
      const file = localConfigFile(dir)
      yield* writeConfig(file, (before, raw) => patchSettings(before, raw, writable(normalizeAgentModelReset(config))))
    })

    const invalidate = Effect.fn("Config.invalidate")(function* (scope?: "project" | "global") {
      yield* invalidateGlobal
      if (scope === "global") yield* InstanceState.invalidateAll(state)
      if (scope === "project") yield* InstanceState.invalidate(state)
    })

    const updateGlobal = Effect.fn("Config.updateGlobal")(function* (config: Info) {
      const file = yield* ConfigUserFile.select(fs, Global.make().config, "stodex.jsonc")
      const patch = writableGlobal(normalizeAgentModelReset(config))
      const result = yield* writeConfig(file, (before, raw) => patchSettings(before, raw, patch))
      if (result.changed) yield* invalidate()
      return result
    })

    yield* onPersonalPluginEdit(Global.make().data, () => InstanceState.invalidateAll(state))
    return Service.of({
      get,
      getGlobal,
      getPermissionSource,
      permissionSourceFile,
      getConsoleState,
      diagnostics,
      update,
      updateGlobal,
      updatePermissionSource,
      invalidate,
      directories,
      pluginSources,
      waitForDependencies,
    })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [FSUtil.node, Auth.node, Account.node, Env.node, Npm.node, EffectFlock.node, httpClient],
})

export * as Config from "./config"
