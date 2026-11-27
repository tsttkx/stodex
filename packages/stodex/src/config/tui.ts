export * as TuiConfig from "./tui"

import path from "path"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Cause, Context, Effect, Layer } from "effect"
import { ConfigParse } from "@/config/parse"
import * as ConfigPaths from "@/config/paths"
import { migrateTuiConfig } from "./tui-migrate"
import { resolveHostAttentionSoundPaths } from "./tui-host-attention"
import { Flag } from "@stodex-ai/core/flag/flag"
import { ConfigDirectory } from "@stodex-ai/core/config/directory"
import { isRecord } from "@stodex-ai/tui/util/record"
import { Global } from "@stodex-ai/core/global"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { CurrentWorkingDirectory } from "./tui-cwd"
import { makeRuntime } from "@stodex-ai/core/effect/runtime"
import { ConfigVariable } from "@/config/variable"
import { FormatError, FormatUnknownError } from "@/cli/error"
import { TuiConfig } from "@stodex-ai/tui/config"

export const Info = TuiConfig.Info
export type Info = TuiConfig.Info
export type Resolved = TuiConfig.Resolved

export interface Interface {
  readonly get: () => Effect.Effect<Resolved>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/TuiConfig") {}

function normalize(raw: Record<string, unknown>) {
  const data = { ...raw }
  // Plugin entries belong to the plugin loader, independently of appearance and keybindings.
  delete data.plugin
  delete data.disabled_plugins
  if (!("tui" in data)) return data
  if (!isRecord(data.tui)) {
    delete data.tui
    return data
  }

  const tui = data.tui
  delete data.tui
  return {
    ...tui,
    ...data,
  }
}

const loadState = Effect.fn("TuiConfig.loadState")(function* (ctx: { directory: string }) {
  const afs = yield* FSUtil.Service
  let appliedOrder = 0

  const load = (text: string, configFilepath: string): Effect.Effect<Info> =>
    Effect.gen(function* () {
      const expanded = yield* Effect.promise(() =>
        ConfigVariable.substitute({ text, type: "path", path: configFilepath, missing: "empty" }),
      )
      const data = ConfigParse.jsonc(expanded, configFilepath)
      if (!isRecord(data)) return {} as Info
      const parsed = ConfigParse.schema(Info, normalize(data), configFilepath)
      if (!parsed.attention?.sounds) return parsed
      return {
        ...parsed,
        attention: {
          ...parsed.attention,
          sounds: resolveHostAttentionSoundPaths(path.dirname(configFilepath), parsed.attention.sounds),
        },
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("skipping invalid tui config", {
          path: configFilepath,
          reason: FormatError(Cause.squash(cause)) ?? FormatUnknownError(Cause.squash(cause)),
        }).pipe(Effect.as({} as Info)),
      ),
    )

  const loadFile = (filepath: string): Effect.Effect<Info> =>
    Effect.gen(function* () {
      const text = yield* afs.readFileStringSafe(filepath).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("failed to read tui config", {
            path: filepath,
            reason: FormatError(Cause.squash(cause)) ?? FormatUnknownError(Cause.squash(cause)),
          }).pipe(Effect.as(undefined)),
        ),
      )
      if (!text) return {} as Info
      yield* Effect.logInfo("loading tui config", { path: filepath })
      return yield* load(text, filepath)
    })

  const acc = { result: {} as Info }
  const mergeFile = (file: string) =>
    Effect.gen(function* () {
      const data = yield* loadFile(file)
      if (!Object.keys(data).length) return
      appliedOrder += 1
      yield* Effect.logInfo("applying tui config", { path: file, order: appliedOrder })
      const { mergeDeep } = yield* Effect.promise(() => import("remeda/operations/mergeDeep"))
      acc.result = mergeDeep(acc.result, data)
    })

  const directories = yield* ConfigPaths.directories(ctx.directory)
  yield* Effect.promise(() => migrateTuiConfig({ directories, cwd: ctx.directory }))

  for (const file of ConfigPaths.fileInDirectory(Global.make().config, "tui")) {
    yield* mergeFile(file)
  }

  if (Flag.STODEX_TUI_CONFIG) {
    yield* mergeFile(Flag.STODEX_TUI_CONFIG)
    yield* Effect.logDebug("loaded custom tui config", { path: Flag.STODEX_TUI_CONFIG })
  }

  if (!Flag.STODEX_DISABLE_PROJECT_CONFIG) {
    for (const file of yield* ConfigPaths.files("tui", ctx.directory)) {
      yield* mergeFile(file)
    }
  }

  for (const dir of [...new Set(directories)].filter(
    (item) =>
      ConfigDirectory.is(item) || item === Flag.STODEX_CONFIG_DIR,
  )) {
    for (const file of ConfigPaths.fileInDirectory(dir, "tui")) {
      yield* mergeFile(file)
    }
  }

  return TuiConfig.resolve(acc.result, {
    terminalSuspend: process.platform !== "win32",
  })
})

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const directory = yield* CurrentWorkingDirectory
    const config = yield* loadState({ directory })
    const get = Effect.fn("TuiConfig.get")(() => Effect.succeed(config))
    return Service.of({ get })
  }).pipe(Effect.withSpan("TuiConfig.layer")),
)

export const node = LayerNode.make({ service: Service, layer, deps: [FSUtil.node] })

const { runPromise } = makeRuntime(Service, LayerNode.compile(node))

export async function get() {
  return runPromise((svc) => svc.get())
}
