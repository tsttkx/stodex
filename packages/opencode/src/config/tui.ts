export * as TuiConfig from "./tui"

import path from "path"
import { mergeDeep, unique } from "remeda"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Cause, Context, Effect, Layer } from "effect"
import { ConfigParse } from "@/config/parse"
import * as ConfigPaths from "@/config/paths"
import { migrateTuiConfig } from "./tui-migrate"
import { resolveHostAttentionSoundPaths } from "./tui-host-attention"
import { Flag } from "@opencode-ai/core/flag/flag"
import { ConfigDirectory } from "@opencode-ai/core/config/directory"
import { isRecord } from "@opencode-ai/tui/util/record"
import { Global } from "@opencode-ai/core/global"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { CurrentWorkingDirectory } from "./tui-cwd"
import { makeRuntime } from "@opencode-ai/core/effect/runtime"
import { ConfigVariable } from "@/config/variable"
import { FormatError, FormatUnknownError } from "@/cli/error"
import { TuiConfig } from "@opencode-ai/tui/config"

export const Info = TuiConfig.Info
export type Info = TuiConfig.Info
export type Resolved = TuiConfig.Resolved

export interface Interface {
  readonly get: () => Effect.Effect<Resolved>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/TuiConfig") {}

function normalize(raw: Record<string, unknown>) {
  const data = { ...raw }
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
      if (Object.keys(data).length) {
        appliedOrder += 1
        yield* Effect.logInfo("applying tui config", { path: file, order: appliedOrder })
      }
      acc.result = mergeDeep(acc.result, data)
    })

  const directories = yield* ConfigPaths.directories(ctx.directory)
  yield* Effect.promise(() => migrateTuiConfig({ directories, cwd: ctx.directory }))

  for (const file of ConfigPaths.fileInDirectory(Global.make().config, "tui")) {
    yield* mergeFile(file)
  }

  if (Flag.OPENCODE_TUI_CONFIG) {
    yield* mergeFile(Flag.OPENCODE_TUI_CONFIG)
    yield* Effect.logDebug("loaded custom tui config", { path: Flag.OPENCODE_TUI_CONFIG })
  }

  if (!Flag.OPENCODE_DISABLE_PROJECT_CONFIG) {
    for (const file of yield* ConfigPaths.files("tui", ctx.directory)) {
      yield* mergeFile(file)
    }
  }

  for (const dir of unique(directories).filter(
    (item) =>
      ConfigDirectory.is(item) || item === Flag.STODEX_CONFIG_DIR || item === Flag.OPENCODE_CONFIG_DIR,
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

const { runPromise } = makeRuntime(Service, AppNodeBuilder.build(node))

export async function get() {
  return runPromise((svc) => svc.get())
}
