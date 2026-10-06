import { Config } from "@/config/config"
import { Agent } from "@/agent/agent"
import { Command } from "@/command"
import { Installation } from "@/installation"
import { Plugin } from "@/plugin"
import { ConfigOutputStyle } from "@stodex-ai/core/config/output-style"
import { Hook } from "@stodex-ai/core/hook"
import { AgentV2 } from "@stodex-ai/core/agent"
import { PermissionV2 } from "@stodex-ai/core/permission"
import { Catalog } from "@stodex-ai/core/catalog"
import { CommandV2 } from "@stodex-ai/core/command"
import { Integration } from "@stodex-ai/core/integration"
import { StatusLine } from "@stodex-ai/core/status-line"
import { Global } from "@stodex-ai/core/global"
import { AppProcess } from "@stodex-ai/core/process"
import { InstallationVersion } from "@stodex-ai/core/installation/version"
import { Location } from "@stodex-ai/core/location"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { Reference } from "@stodex-ai/core/reference"
import { SkillV2 } from "@stodex-ai/core/skill"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { WorkspaceV2 } from "@stodex-ai/core/workspace"
import { SessionV2 } from "@stodex-ai/core/session"
import { which } from "@stodex-ai/core/util/which"
import { Provider } from "@/provider/provider"
import { CatalogProjection } from "@/provider/catalog-projection"
import * as InstanceState from "@/effect/instance-state"
import { Effect, Option, RcMap } from "effect"
import { HttpApiBuilder, HttpApiSchema } from "effect/unstable/httpapi"
import { ChildProcess } from "effect/unstable/process"
import path from "path"
import { InstanceHttpApi } from "../api"
import { markInstanceForDisposal } from "../lifecycle"

export const configHandlers = HttpApiBuilder.group(InstanceHttpApi, "config", (handlers) =>
  Effect.gen(function* () {
    const providerSvc = yield* Provider.Service
    const configSvc = yield* Config.Service
    const agentSvc = yield* Agent.Service
    const locations = yield* LocationServiceMap.Service
    const global = yield* Global.Service

    const runConfigChangeHook = Effect.fn("ConfigHttpApi.runConfigChangeHook")(function* (
      filePath: string,
      source: Hook.ConfigChangeInput["source"] = "local_settings",
    ) {
      const instance = yield* InstanceState.context
      const workspaceID = yield* InstanceState.workspaceID
      const location = Location.Ref.make({
        directory: AbsolutePath.make(instance.directory),
        ...(workspaceID ? { workspaceID: WorkspaceV2.ID.make(workspaceID) } : {}),
      })
      const result = yield* Hook.Service.pipe(
        Effect.flatMap(
          (hooks) =>
            hooks.configChange?.({
              // Config updates are outside a transcript; keep configured/registered hooks addressable without
              // attaching the change to an arbitrary user session.
              sessionID: SessionV2.ID.make("ses_stodex_config_change"),
              source,
              filePath,
            }) ?? Effect.succeed({ executions: [], blockingErrors: [] }),
        ),
        Effect.provide(locations.get(location)),
        Effect.catchCause((cause) =>
          Effect.logWarning("ConfigChange hook unavailable during config update", { cause }).pipe(
            Effect.as({ executions: [], blockingErrors: [] }),
          ),
        ),
        Effect.orDie,
      )
      if (result.blockingErrors.length > 0)
        return yield* Effect.die(
          new Error(`ConfigChange hook blocked ${filePath}: ${result.blockingErrors.join("; ")}`),
        )
    })

    const get = Effect.fn("ConfigHttpApi.get")(function* () {
      return yield* configSvc.get()
    })

    const update = Effect.fn("ConfigHttpApi.update")(function* (ctx) {
      const instance = yield* InstanceState.context
      yield* runConfigChangeHook(Config.localConfigFile(instance.directory))
      yield* configSvc.update(ctx.payload)
      yield* markInstanceForDisposal(yield* InstanceState.context)
      return ctx.payload
    })

    const permissionSourceGet = Effect.fn("ConfigHttpApi.permissionSourceGet")(function* (ctx) {
      return yield* configSvc.getPermissionSource(ctx.params.source)
    })

    const permissionSourceUpdate = Effect.fn("ConfigHttpApi.permissionSourceUpdate")(function* (ctx) {
      const source: Config.PermissionSource = ctx.params.source
      yield* runConfigChangeHook(
        yield* configSvc.permissionSourceFile(source),
        (
          {
            userSettings: "user_settings",
            projectSettings: "project_settings",
            localSettings: "local_settings",
          } as const
        )[source],
      )
      const permission = yield* configSvc.updatePermissionSource({
        source,
        permission: ctx.payload.permission,
        permissionMode: ctx.payload.permissionMode,
      })
      yield* agentSvc.reload()
      const instance = yield* InstanceState.context
      const workspaceID = yield* InstanceState.workspaceID
      const location = Location.Ref.make({
        directory: AbsolutePath.make(instance.directory),
        ...(workspaceID ? { workspaceID: WorkspaceV2.ID.make(workspaceID) } : {}),
      })
      const affected =
        source === "userSettings"
          ? [
              location,
              ...Array.from(yield* RcMap.keys(locations.rcMap)).filter(
                (ref) =>
                  path.resolve(ref.directory) !== path.resolve(location.directory) ||
                  ref.workspaceID !== location.workspaceID,
              ),
            ]
          : [location]
      yield* Effect.forEach(
        affected,
        (ref) =>
          Effect.gen(function* () {
            const { Config } = yield* Effect.promise(() => import("@stodex-ai/core/config"))
            const config = yield* Config.Service
            const agents = yield* AgentV2.Service
            const permissions = yield* PermissionV2.Service
            yield* config.reload?.() ?? Effect.void
            yield* agents.reload()
            yield* permissions.reload?.() ?? Effect.void
          }).pipe(Effect.provide(locations.get(ref)), Effect.orDie),
        { concurrency: 4, discard: true },
      )
      return permission
    })

    const providers = Effect.fn("ConfigHttpApi.providers")(function* () {
      const directory = yield* InstanceState.directory
      const workspaceID = yield* InstanceState.workspaceID
      const location = Location.Ref.make({
        directory: AbsolutePath.make(directory),
        ...(workspaceID ? { workspaceID: WorkspaceV2.ID.make(workspaceID) } : {}),
      })
      const [providers, catalog] = yield* Effect.all(
        [
          providerSvc.list(),
          Effect.gen(function* () {
            const service = yield* Catalog.Service
            return { providers: yield* service.provider.available(), models: yield* service.model.available() }
          }).pipe(Effect.provide(locations.get(location)), Effect.orDie),
        ],
        { concurrency: "unbounded" },
      )
      const projected = Object.fromEntries(
        catalog.providers.map((provider) => [
          provider.id,
          {
            ...providers[provider.id],
            id: provider.id,
            name: provider.name,
            source: providers[provider.id]?.source ?? ("config" as const),
            env: providers[provider.id]?.env ?? [],
            options: {},
            models: Object.fromEntries(
              catalog.models
                .filter((model) => model.providerID === provider.id)
                .map((model) => [
                  model.id,
                  CatalogProjection.projectCatalogModel(model, providers[provider.id]?.models[model.id]),
                ]),
            ),
          },
        ]),
      )
      const available = Object.fromEntries(
        Object.entries(projected).filter(([, provider]) => Object.keys(provider.models).length > 0),
      )
      return {
        providers: Object.values(available).map(Provider.toPublicInfo),
        default: Provider.defaultModelIDs(available),
      }
    })

    const outputStyles = Effect.fn("ConfigHttpApi.outputStyles")(function* () {
      const directory = yield* InstanceState.directory
      return yield* ConfigOutputStyle.loadAll({ directory }).pipe(
        Effect.provideService(Global.Service, global),
        Effect.catch(() => Effect.succeed([])),
      )
    })

    const statusLine = Effect.fn("ConfigHttpApi.statusLine")(function* (ctx) {
      const instance = yield* InstanceState.context
      const workspaceID = yield* InstanceState.workspaceID
      const location = Location.Ref.make({
        directory: AbsolutePath.make(instance.directory),
        ...(workspaceID ? { workspaceID: WorkspaceV2.ID.make(workspaceID) } : {}),
      })
      const text = yield* StatusLine.execute(ctx.payload.input).pipe(
        Effect.provide(locations.get(location)),
        Effect.orDie,
      )
      const configured = (yield* configSvc.get()).statusLine
      return {
        configured: configured !== undefined,
        ...(text === undefined ? {} : { text }),
        ...(configured?.padding === undefined ? {} : { padding: configured.padding }),
      }
    })

    return handlers
      .handle("get", get)
      .handle("update", update)
      .handle("permissionSourceGet", permissionSourceGet)
      .handle("permissionSourceUpdate", permissionSourceUpdate)
      .handle("providers", providers)
      .handle("outputStyles", outputStyles)
      .handle("statusLine", statusLine)
      .handle("doctor", runDoctor)
      .handle("reloadPlugins", reloadConfiguredPlugins)
  }),
)

export const runDoctor = Effect.fn("ConfigHttpApi.doctor")(function* () {
  const installation = yield* Installation.Service
  const appProcess = yield* AppProcess.Service
  const pluginSvc = yield* Plugin.Service
  const configSvc = yield* Config.Service
  // A broken package-manager shim must not prevent the remaining diagnostics.
  const detected = yield* installation.method().pipe(Effect.timeout("5 seconds"), Effect.option)
  const method = Option.getOrElse(detected, () => "unknown" as const)
  const invokedBinary = process.argv[1] || process.execPath || process.argv[0] || "unknown"
  const installationPath = Installation.isLocal() ? process.cwd() : invokedBinary
  const searchPath = which(process.platform === "win32" ? "rg.exe" : "rg")
  const searchWorking = searchPath
    ? yield* appProcess
        .run(ChildProcess.make(searchPath, ["--version"], { stdin: "ignore", extendEnv: true }), {
          timeout: 5_000,
          maxOutputBytes: 1_024,
          maxErrorBytes: 1_024,
        })
        .pipe(
          Effect.map((result) => result.exitCode === 0 && result.stdout.toString().startsWith("ripgrep ")),
          Effect.catchCause(() => Effect.succeed(false)),
        )
    : false
  const searchRelative = searchPath ? path.relative(Global.Path.bin, searchPath) : undefined
  const searchIsBuiltin =
    searchRelative !== undefined &&
    searchRelative !== "" &&
    !searchRelative.startsWith("..") &&
    !path.isAbsolute(searchRelative)
  const commands = ["stodex", "stodex"]
    .flatMap((name) => {
      const found = which(process.platform === "win32" ? `${name}.exe` : name) ?? which(name)
      return found ? [{ type: name, path: found }] : []
    })
    .filter(
      (item, index, all) =>
        all.findIndex((candidate) => path.resolve(candidate.path) === path.resolve(item.path)) === index,
    )
  const current = commands.some((item) => path.resolve(item.path) === path.resolve(invokedBinary))
    ? commands
    : [{ type: Installation.isLocal() ? "development" : method, path: invokedBinary }, ...commands]
  const environmentVariables = [
    "STODEX_EXPERIMENTAL_OUTPUT_TOKEN_MAX",
    "STODEX_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS",
  ].flatMap((name) => {
    const value = process.env[name]
    if (value === undefined) return []
    const parsed = Number(value)
    if (Number.isInteger(parsed) && parsed > 0) return []
    return [
      { name, status: "error" as const, message: `must be a positive integer; received ${JSON.stringify(value)}` },
    ]
  })

  return {
    installationType: Installation.isLocal() ? "development" : method,
    version: InstallationVersion,
    installationPath,
    invokedBinary,
    configInstallMethod: method,
    ...(method === "brew" || method === "scoop" || method === "choco" ? { packageManager: method } : {}),
    ripgrepStatus: {
      working: searchWorking,
      mode: searchIsBuiltin ? ("builtin" as const) : ("system" as const),
      systemPath: searchIsBuiltin ? null : searchPath,
    },
    multipleInstallations: current,
    warnings: Option.isNone(detected)
      ? [
          {
            issue: "Installation method detection did not finish within 5 seconds.",
            fix: "Check package-manager commands on PATH. Other diagnostics are available below.",
          },
        ]
      : [],
    environmentVariables,
    pluginErrors: yield* pluginSvc.errors(),
    agentParseErrors: (yield* configSvc.diagnostics()).agentParseErrors,
  }
})

export const reloadConfiguredPlugins = Effect.fn("ConfigHttpApi.reloadPlugins")(function* () {
  const configSvc = yield* Config.Service
  const pluginSvc = yield* Plugin.Service
  const commands = yield* Command.Service
  const agents = yield* Agent.Service
  yield* configSvc.invalidate("project")
  yield* pluginSvc.reload()
  const instance = yield* InstanceState.context
  const workspaceID = yield* InstanceState.workspaceID
  const location = Location.Ref.make({
    directory: AbsolutePath.make(instance.directory),
    ...(workspaceID ? { workspaceID: WorkspaceV2.ID.make(workspaceID) } : {}),
  })
  yield* Effect.gen(function* () {
    const { Config } = yield* Effect.promise(() => import("@stodex-ai/core/config"))
    const config = yield* Config.Service
    if (config.reload) yield* config.reload()
    const agentv2 = yield* AgentV2.Service
    yield* agentv2.reload()
    const catalog = yield* Catalog.Service
    yield* catalog.reload()
    const commandv2 = yield* CommandV2.Service
    yield* commandv2.reload()
    const integration = yield* Integration.Service
    yield* integration.reload()
    const reference = yield* Reference.Service
    yield* reference.reload()
    const skillv2 = yield* SkillV2.Service
    yield* skillv2.reload()
  }).pipe(Effect.provide(LocationServiceMap.Service.get(location)), Effect.orDie)
  yield* commands.refresh("project")
  yield* agents.reload()
  return HttpApiSchema.NoContent.make()
})
