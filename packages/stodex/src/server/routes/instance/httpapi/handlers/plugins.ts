import path from "path"
import { rename, stat, unlink, writeFile } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import { pathToFileURL } from "url"
import { applyEdits, modify } from "jsonc-parser"
import { Effect, Schema } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { Config } from "@/config/config"
import { ConfigPaths } from "@/config/paths"
import { ConfigParse } from "@/config/parse"
import { ConfigPlugin } from "@/config/plugin"
import { InstanceState } from "@/effect/instance-state"
import { Plugin } from "@/plugin"
import { isRecord } from "@/util/record"
import { errorMessage } from "@/util/error"
import { Filesystem } from "@/util/filesystem"
import { containsPath } from "@/project/instance-context"
import { ConfigPluginV1 } from "@stodex-ai/core/v1/config/plugin"
import { Global } from "@stodex-ai/core/global"
import { personalCatalog, personalPluginFolder, personalPluginId, readPersonalManifest, unlistPersonalPlugin } from "@stodex-ai/core/plugin/marketplace"
import { Source } from "@stodex-ai/core/plugin/market-source"
import { EffectFlock } from "@stodex-ai/core/util/effect-flock"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { ConfigUserFile } from "@stodex-ai/core/config/user-file"
import { Hook } from "@stodex-ai/core/hook"
import { Location } from "@stodex-ai/core/location"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { WorkspaceV2 } from "@stodex-ai/core/workspace"
import { SessionV2 } from "@stodex-ai/core/session"
import { InstanceHttpApi } from "../runtime-api"
import { ManagedPlugin, PluginInstallInput, PluginManagementError, PluginUninstallInput, type ResourceInput } from "../groups/plugins"
import { markAllInstancesForDisposal, markInstanceForDisposal, refreshResourcesBeforeResponse } from "../lifecycle"

export const pluginHandlers = HttpApiBuilder.group(InstanceHttpApi, "plugin", (handlers) =>
  Effect.gen(function* () {
    const config = yield* Config.Service
    const plugins = yield* Plugin.Service
    const global = yield* Global.Service
    const flock = yield* EffectFlock.Service
    const locations = yield* LocationServiceMap.Service

    const invalidate = Effect.fn("PluginHttpApi.invalidate")(function* (scope: "project" | "global", resources?: readonly typeof ResourceInput.Type[], installing = false) {
      yield* config.invalidate(scope)
      const instance = yield* InstanceState.context
      const workspaceID = yield* InstanceState.workspaceID
      const ref = Location.Ref.make({ directory: AbsolutePath.make(instance.directory),
        ...(workspaceID ? { workspaceID: WorkspaceV2.ID.make(workspaceID) } : {}) })
      const root = instance.project.vcs === "git" && instance.worktree !== "/" ? instance.worktree : instance.directory
      const { reloadResourceCatalogs } = yield* Effect.promise(() => import("@/plugin/settings-resources"))
      const catalogs = reloadResourceCatalogs(ref, root, scope, resources)
        .pipe(Effect.provideService(LocationServiceMap.Service, locations))
      if (!installing) return yield* refreshResourcesBeforeResponse(instance, scope, catalogs)
      yield* catalogs
      if (scope === "global") {
        // A global edit affects every loaded project, after this request has
        // produced its response. Do not dispose its own instance mid-handler.
        yield* markAllInstancesForDisposal(instance)
        return
      }
      yield* markInstanceForDisposal(instance)
    })

    const read = (file: string) =>
      Effect.tryPromise({
        try: async () => {
          const text = (await Bun.file(file).exists()) ? await Bun.file(file).text() : "{}"
          const data = ConfigParse.jsonc(text, file)
          if (!isRecord(data)) throw new Error(`Invalid configuration object: ${file}`)
          return { text, entries: ConfigParse.schema(Schema.Array(ConfigPluginV1.Spec), data.plugin ?? [], file),
            disabled: ConfigParse.schema(Schema.Array(ConfigPluginV1.Spec), data.disabled_plugins ?? [], file) }
        },
        catch: (error) => new PluginManagementError({ message: errorMessage(error) }),
      })

    const list = Effect.fn("PluginHttpApi.list")(function* () {
      const instance = yield* InstanceState.context
      const current = yield* config.pluginSources()
      const rootFiles = yield* ConfigPaths.files("stodex", instance.directory, instance.worktree)
      // Config origins include managed/remote and auto-discovered plugins. Only the
      // actual editable config search paths belong to the mutation allowlist.
      const sources = [
        ...new Set(
          [
            ...rootFiles,
            ...[global.config, ...current.directories].flatMap((directory) =>
              ["stodex", "tui"].flatMap((name) => ConfigPaths.fileInDirectory(directory, name)),
            ),
          ].map((file) => path.resolve(file)),
        ),
      ]
      const failures: string[] = []
      const entries = yield* Effect.forEach(
        sources,
        (source) =>
          read(source).pipe(
            Effect.map((data) =>
              [...data.entries, ...data.disabled].map((entry, index): typeof ManagedPlugin.Type => ({
                spec: ConfigPlugin.pluginSpecifier(entry),
                options: ConfigPlugin.pluginOptions(entry),
                source,
                scope: path.relative(global.config, path.dirname(source)) === "" || !containsPath(source, instance)
                  ? "global" : "project",
                kind: path.basename(source).startsWith("tui.") ? "tui" : "server",
                editable: true,
                enabled: index < data.entries.length,
              })),
            ),
            Effect.catch((error) => {
              failures.push(error.message.includes(source) ? error.message : `${source}: ${error.message}`)
              return Effect.succeed([])
            }),
          ),
        { concurrency: 4 },
      )
      const configured = entries.flat()
      // Global config origins use the containing directory. Match them back to
      // their exact editable row instead of showing a second read-only plugin.
      const resolved = yield* Effect.forEach(
        configured,
        (entry) =>
          Effect.promise(async () => ({
            source: path.dirname(entry.source),
            spec: ConfigPlugin.pluginSpecifier(await ConfigPlugin.resolvePluginSpec(entry.spec, entry.source)),
          })),
        { concurrency: 4 },
      )
      const readonly = current.origins
        .filter(
          (origin) =>
            !sources.some((source) => path.resolve(origin.source) === source) &&
            !resolved.some(
              (entry) =>
                entry.source === path.resolve(origin.source) &&
                entry.spec === ConfigPlugin.pluginSpecifier(origin.spec),
            ),
        )
        .map((origin): typeof ManagedPlugin.Type => ({
          spec: ConfigPlugin.pluginSpecifier(origin.spec),
          options: ConfigPlugin.pluginOptions(origin.spec),
          source: origin.source,
          scope: origin.scope === "global" ? "global" : "project",
          kind: "server",
          editable: false,
        }))
      const catalog = yield* Effect.tryPromise(() => personalCatalog(global.data)).pipe(
        Effect.catch((error) => Effect.succeed({ items: [], errors: [errorMessage(error.cause)] })),
      )
      return {
        directory: instance.directory, personal: catalog.items,
        entries: [...configured, ...readonly],
        errors: [...failures, ...catalog.errors, ...(yield* plugins.errors({ cachedOnly: true }))],
      }
    })

    const authorizeChange = Effect.fn("PluginHttpApi.configChange")(function* (
      file: string,
      scope: "global" | "project",
    ) {
      const instance = yield* InstanceState.context
      const workspaceID = yield* InstanceState.workspaceID
      const location = Location.Ref.make({
        directory: AbsolutePath.make(instance.directory),
        ...(workspaceID ? { workspaceID: WorkspaceV2.ID.make(workspaceID) } : {}),
      })
      const result = yield* Effect.gen(function* () {
        const hooks = yield* Hook.Service
        return yield* hooks.configChange?.({
          sessionID: SessionV2.ID.make("ses_stodex_config_change"),
          source:
            scope === "global"
              ? "user_settings"
              : file.split(/[\\/]/).includes(".stodex")
                ? "local_settings"
                : "project_settings",
          filePath: file,
        }) ?? Effect.succeed({ executions: [], blockingErrors: [] })
      }).pipe(Effect.provide(locations.get(location)), Effect.orDie)
      if (result.blockingErrors.length)
        return yield* new PluginManagementError({
          message: `ConfigChange blocked ${file}: ${result.blockingErrors.join("; ")}`,
        })
    })

    const install = Effect.fn("PluginHttpApi.install")(function* (ctx: { payload: typeof PluginInstallInput.Type }) {
      const instance = yield* InstanceState.context
      const { installPlugin, patchPluginConfig, readPluginManifest } = yield* Effect.promise(
        () => import("@/plugin/install"),
      )
      const { isPathPluginSpec } = yield* Effect.promise(() => import("@/plugin/shared"))
      const input = ctx.payload.spec.trim()
      const remote = /^market:([^/]+)\/([\w][\w.-]{0,99})$/.exec(input)
      if (input.startsWith("market:") && (!remote || !Schema.is(Source)(remote[1])))
        return yield* new PluginManagementError({ message: "Unknown marketplace plugin" })
      // A server's process cwd is not the selected Web project. Persist an absolute
      // file URL so both the installer and future config loads use the same target.
      const spec =
        remote && Schema.is(Source)(remote[1])
          ? yield* Effect.tryPromise({
              try: async () => {
                const { installMarketBundle } = await import("@/plugin/market-install")
                return installMarketBundle(global.data, global.cache, Schema.decodeUnknownSync(Source)(remote[1]), remote[2], ctx.payload.revision)
              },
              catch: error => new PluginManagementError({ message: errorMessage(error) }),
            })
          : isPathPluginSpec(input) && !input.startsWith("file://")
          ? pathToFileURL(path.resolve(instance.directory, input)).href
          : input
      if (!spec) return yield* new PluginManagementError({ message: "Plugin package or path is required" })
      const target = yield* Effect.promise(() => installPlugin(spec))
      if (!target.ok) return yield* new PluginManagementError({ message: errorMessage(target.error) })
      const manifest = yield* Effect.promise(() => readPluginManifest(target.target))
      if (!manifest.ok)
        return yield* new PluginManagementError({
          message:
            manifest.code === "manifest_no_targets"
              ? `No supported plugin entrypoints in ${manifest.file}`
              : errorMessage(manifest.error),
        })
      const directory =
        ctx.payload.scope === "global"
          ? global.config
          : path.join(
              instance.project.vcs === "git" && instance.worktree !== "/" ? instance.worktree : instance.directory,
              ".stodex",
            )
      yield* Effect.forEach(manifest.targets, (target) =>
        Effect.gen(function* () {
          const candidates = ConfigPaths.fileInDirectory(directory, target.kind === "server" ? "stodex" : "tui")
          const existing = yield* Effect.promise(() => Promise.all(candidates.map((file) => Bun.file(file).exists())))
          yield* authorizeChange(candidates[existing.findIndex(Boolean)] ?? candidates[0]!, ctx.payload.scope)
        }),
      )
      const result = yield* Effect.promise(() =>
        patchPluginConfig({
          spec,
          marketplace: remote ? input : undefined,
          targets: remote ? manifest.targets.map(target => ({ ...target, opts: { marketplace: input } })) : manifest.targets,
          force: ctx.payload.force,
          global: ctx.payload.scope === "global",
          config: global.config,
          vcs: instance.project.vcs,
          directory: instance.directory,
          worktree: instance.worktree,
        }),
      )
      if (!result.ok)
        return yield* new PluginManagementError({
          message:
            result.code === "invalid_json"
              ? `Invalid JSON in ${result.file} (${result.parse} at ${result.line}:${result.col})`
              : errorMessage(result.error),
        })
      if (result.items.some((item) => item.mode !== "noop")) yield* invalidate(ctx.payload.scope, undefined, true)
      return { directory: result.dir, items: result.items }
    })

    const setInstallation = Effect.fn("PluginHttpApi.setInstallation")(function* (input: typeof PluginUninstallInput.Type, enabled?: boolean) {
      const snapshot = yield* list()
      const entry = snapshot.entries.find(
        (entry) => entry.editable && entry.source === input.source && entry.spec === input.spec,
      )
      if (!entry)
        return yield* new PluginManagementError({ message: "Plugin is no longer configured in this editable source" })
      yield* authorizeChange(entry.source, entry.scope)
      const changed = yield* flock
        .withLock(
          flock.withLock(
            Effect.gen(function* () {
              const current = yield* read(entry.source)
              const matches = (row: ConfigPluginV1.Spec) => ConfigPlugin.pluginSpecifier(row) === entry.spec
              const active = current.entries.find(matches)
              const parked = current.disabled.find(matches)
              if (!active && !parked || enabled === true && active && !parked || enabled === false && parked && !active) return false
              const options = { formattingOptions: { insertSpaces: true, tabSize: 2 } }
              let text = current.text
              for (const [key, rows, keep] of [["plugin", current.entries, enabled === true], ["disabled_plugins", current.disabled, enabled === false]] as const) {
                if (keep && !rows.some(matches)) {
                  const row = (active ?? parked)!
                  text = applyEdits(text, modify(text, rows.length ? [key, rows.length] : [key], rows.length ? row : [row], options))
                }
                if (!keep) for (let index = rows.length - 1; index >= 0; index--) {
                  if (matches(rows[index])) text = applyEdits(text, modify(text, [key, index], undefined, options))
                }
              }
              yield* Effect.tryPromise({
                try: async () => {
                  const temp = entry.source + "." + randomUUID() + ".tmp"
                  try {
                    await writeFile(temp, text, { flag: "wx", mode: (await stat(entry.source)).mode })
                    await rename(temp, entry.source)
                  } finally { await unlink(temp).catch(error => { if (error.code !== "ENOENT") throw error }) }
                },
                catch: (error) => new PluginManagementError({ message: errorMessage(error) }),
              })
              return true
            }),
            `plug-config:${Filesystem.resolve(path.join(path.dirname(entry.source), entry.kind === "tui" ? "tui" : "stodex"))}`,
          ),
          `config-file:${process.platform === "win32" ? path.resolve(entry.source).toLowerCase() : path.resolve(entry.source)}`,
        )
        .pipe(
          Effect.mapError((error) =>
            error instanceof PluginManagementError
              ? error
              : new PluginManagementError({ message: errorMessage(error) }),
          ),
        )
      if (changed) {
        yield* invalidate(entry.scope)
      }
      return { changed }
    })

    const details = Effect.fn("PluginHttpApi.details")(function* (ctx: { query: { folder: string } }) {
      const id = personalPluginId(global.data, ctx.query.folder)
      if (id) {
        const manifest = yield* Effect.tryPromise({ try: () => readPersonalManifest(personalPluginFolder(global.data, id)),
          catch: (error) => new PluginManagementError({ message: errorMessage(error) }) })
        const rows = (kind: "skill" | "prompt" | "agent") => manifest.stodex.resources.filter((row) => row.kind === kind)
          .map((row) => ({ name: id + ":" + row.name, description: row.description }))
        const mcp = (manifest.stodex.servers ?? []).map(server => ({ name: server.name, description: server.target }))
        return { version: manifest.version, unavailable: manifest.stodex.unavailable, contributions: {
          mcp, commands: manifest.stodex.origin ? rows("prompt") : [], skills: rows("skill"),
          prompts: manifest.stodex.origin ? [] : rows("prompt"), agents: rows("agent"),
        } }
      }
      const { readPluginDetails } = yield* Effect.promise(() => import("@/plugin/details"))
      return yield* Effect.tryPromise({
        try: (signal) => readPluginDetails(ctx.query.folder, signal),
        catch: (error) => new PluginManagementError({ message: errorMessage(error) }),
      })
    })
    const unlist = Effect.fn("PluginHttpApi.unlist")(function* (ctx: { payload: { id: string; revision: string } }) {
      const folder = yield* Effect.try({ try: () => personalPluginFolder(global.data, ctx.payload.id),
        catch: (error) => new PluginManagementError({ message: errorMessage(error) }) })
      yield* authorizeChange(path.join(folder, "package.json"), "global")
      yield* Effect.tryPromise({ try: () => unlistPersonalPlugin(global.data, ctx.payload.id, ctx.payload.revision),
        catch: (error) => new PluginManagementError({ message: errorMessage(error) }) })
      return true
    })
    const marketRequest = <A>(tryRequest: () => Promise<A>) => Effect.tryPromise({ try: tryRequest, catch: error => new PluginManagementError({ message: errorMessage(error) }) })
    return handlers.handle("list", list).handle("details", details).handle("install", install)
      .handle("resourceOrigins", () => Effect.gen(function* () {
        const instance = yield* InstanceState.context
        const workspaceID = yield* InstanceState.workspaceID
        const { resourceOrigins } = yield* Effect.promise(() => import("@/plugin/settings-resources"))
        return yield* resourceOrigins(global.data, global.config).pipe(Effect.provide(locations.get(Location.Ref.make({
          directory: AbsolutePath.make(instance.directory), ...(workspaceID ? {workspaceID:WorkspaceV2.ID.make(workspaceID)} : {}),
        }))), Effect.mapError(error => new PluginManagementError({ message: errorMessage(error) })))
      }))
      .handle("createResources", ({payload}) => Effect.gen(function* () {
        const instance = yield* InstanceState.context
        const fs = yield* FSUtil.Service
        const directory = payload.scope === "global" ? global.config : path.join(instance.project.vcs === "git" && instance.worktree !== "/" ? instance.worktree : instance.directory,".stodex")
        const file = yield* ConfigUserFile.select(fs, directory, "stodex.json").pipe(Effect.mapError(error => new PluginManagementError({message:errorMessage(error)})))
        const { resourceFile, createResources } = yield* Effect.promise(() => import("@/plugin/settings-resources"))
        const files = yield* Effect.try({try: () => new Set(payload.resources.map(row => resourceFile(directory, file, row))), catch:error => new PluginManagementError({message:errorMessage(error)})})
        for (const name of files) yield* authorizeChange(name,payload.scope)
        const result = yield* marketRequest(() => createResources(directory, file, payload.resources))
        yield* invalidate(payload.scope, payload.resources)
        return result
      }))
      .handle("uninstall", ({ payload }) => setInstallation(payload)).handle("toggle", ({ payload }) => setInstallation(payload, payload.enabled)).handle("unlist", unlist)
      .handle("markets", () => marketRequest(async () => {
        const { customSources } = await import("@/plugin/market-locations")
        return customSources(global.data, global.cache)
      }))
      .handle("addMarket", ({ payload }) => marketRequest(async () => {
        const { registerMarket } = await import("@/plugin/market-sources")
        return registerMarket(global.data, payload.location)
      }))
      .handle("removeMarket", ({ payload }) => marketRequest(async () => {
        const { forgetSource } = await import("@/plugin/market-locations")
        await forgetSource(global.data, payload.id)
        return true
      }))
      .handle("browser", () => marketRequest(async () => {
        const { sidebarBrowserEnabled } = await import("@/server/sidebar-browser")
        return sidebarBrowserEnabled(global.data)
      }))
      .handle("setBrowser", ({ payload }) => marketRequest(async () => {
        const { setSidebarBrowserEnabled } = await import("@/server/sidebar-browser")
        return setSidebarBrowserEnabled(global.data, payload.enabled)
      }))
      .handle("market", ({ query }) => Effect.tryPromise({
        try: async () => {
          const { marketCatalog } = await import("@/plugin/market-sources")
          return marketCatalog(global.cache, query.source, query.refresh === "true" ? true : "cached", global.data)
        }, catch: error => new PluginManagementError({ message: errorMessage(error) }),
      }))
      .handle("submission", ({ query }) => marketRequest(async () => {
        const folder = personalPluginFolder(global.data, query.id)
        const manifest = await readPersonalManifest(folder)
        if (!manifest.stodex.listed || manifest.stodex.origin || manifest.stodex.source || !manifest.stodex.resources.length)
          throw new Error("Only locally authored resource plugins can be exported from this view")
        const name = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(query.id) ? query.id : "plugin-" + createHash("sha256").update(query.id).digest("hex").slice(0, 16)
        return { format: "stodex-plugin-v1" as const, name, displayName: manifest.displayName,
          version: manifest.version, description: manifest.description, resources: manifest.stodex.resources }
      }))
      .handle("marketDetails", ({ query }) => Effect.tryPromise({
        try: async () => {
          const { inspectMarketPlugin } = await import("@/plugin/market-sources")
          return (await inspectMarketPlugin(global.cache, query.source, query.name, global.data)).preview
        }, catch: error => new PluginManagementError({ message: errorMessage(error) }),
      }))
  }),
)
