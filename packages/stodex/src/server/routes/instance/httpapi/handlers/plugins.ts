import path from "path"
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
import { EffectFlock } from "@stodex-ai/core/util/effect-flock"
import { Hook } from "@stodex-ai/core/hook"
import { Location } from "@stodex-ai/core/location"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { WorkspaceV2 } from "@stodex-ai/core/workspace"
import { SessionV2 } from "@stodex-ai/core/session"
import { InstanceHttpApi } from "../runtime-api"
import { ManagedPlugin, PluginInstallInput, PluginManagementError, PluginUninstallInput } from "../groups/plugins"
import { markAllInstancesForDisposal, markInstanceForDisposal } from "../lifecycle"

export const pluginHandlers = HttpApiBuilder.group(InstanceHttpApi, "plugin", (handlers) =>
  Effect.gen(function* () {
    const config = yield* Config.Service
    const plugins = yield* Plugin.Service
    const global = yield* Global.Service
    const flock = yield* EffectFlock.Service
    const locations = yield* LocationServiceMap.Service

    const invalidate = Effect.fn("PluginHttpApi.invalidate")(function* (scope: "project" | "global") {
      yield* config.invalidate("project")
      if (scope === "global") {
        // A global edit affects every loaded project, after this request has
        // produced its response. Do not dispose its own instance mid-handler.
        yield* markAllInstancesForDisposal(yield* InstanceState.context)
        return
      }
      yield* markInstanceForDisposal(yield* InstanceState.context)
    })

    const read = (file: string) =>
      Effect.tryPromise({
        try: async () => {
          if (!(await Bun.file(file).exists())) return { text: "{}", entries: [] as ConfigPluginV1.Spec[] }
          const text = await Bun.file(file).text()
          const data = ConfigParse.jsonc(text, file)
          if (!isRecord(data)) throw new Error(`Invalid configuration object: ${file}`)
          return { text, entries: ConfigParse.schema(Schema.Array(ConfigPluginV1.Spec), data.plugin ?? [], file) }
        },
        catch: (error) => new PluginManagementError({ message: errorMessage(error) }),
      })

    const list = Effect.fn("PluginHttpApi.list")(function* () {
      const instance = yield* InstanceState.context
      const current = yield* config.get()
      const directories = yield* config.directories()
      const rootFiles = yield* ConfigPaths.files("stodex", instance.directory, instance.worktree)
      // Config origins include managed/remote and auto-discovered plugins. Only the
      // actual editable config search paths belong to the mutation allowlist.
      const sources = [
        ...new Set(
          [
            ...rootFiles,
            ...[global.config, ...directories].flatMap((directory) =>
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
              data.entries.map((entry): typeof ManagedPlugin.Type => ({
                spec: ConfigPlugin.pluginSpecifier(entry),
                options: ConfigPlugin.pluginOptions(entry),
                source,
                scope: containsPath(source, instance) ? "project" : "global",
                kind: path.basename(source).startsWith("tui.") ? "tui" : "server",
                editable: true,
              })),
            ),
            Effect.catch((error) => {
              failures.push(error.message)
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
      const readonly = (current.plugin_origins ?? [])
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
      return {
        directory: instance.directory,
        entries: [...configured, ...readonly],
        errors: [...failures, ...(yield* plugins.errors())],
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
      // A server's process cwd is not the selected Web project. Persist an absolute
      // file URL so both the installer and future config loads use the same target.
      const spec =
        isPathPluginSpec(input) && !input.startsWith("file://")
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
          targets: manifest.targets,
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
      if (result.items.some((item) => item.mode !== "noop")) yield* invalidate(ctx.payload.scope)
      return { directory: result.dir, items: result.items }
    })

    const uninstall = Effect.fn("PluginHttpApi.uninstall")(function* (ctx: {
      payload: typeof PluginUninstallInput.Type
    }) {
      const snapshot = yield* list()
      const entry = snapshot.entries.find(
        (entry) => entry.editable && entry.source === ctx.payload.source && entry.spec === ctx.payload.spec,
      )
      if (!entry)
        return yield* new PluginManagementError({ message: "Plugin is no longer configured in this editable source" })
      yield* authorizeChange(entry.source, entry.scope)
      const changed = yield* flock
        .withLock(
          flock.withLock(
            Effect.gen(function* () {
              const current = yield* read(entry.source)
              const next = current.entries.filter((candidate) => ConfigPlugin.pluginSpecifier(candidate) !== entry.spec)
              if (next.length === current.entries.length) return false
              const text = applyEdits(
                current.text,
                modify(current.text, ["plugin"], next, {
                  formattingOptions: { insertSpaces: true, tabSize: 2 },
                }),
              )
              yield* Effect.tryPromise({
                try: () => Bun.write(entry.source, text),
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

    return handlers.handle("list", list).handle("install", install).handle("uninstall", uninstall)
  }),
)
