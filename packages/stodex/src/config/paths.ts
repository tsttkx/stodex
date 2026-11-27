export * as ConfigPaths from "./paths"

import path from "path"
import { Flag } from "@stodex-ai/core/flag/flag"
import { Global } from "@stodex-ai/core/global"
import { ConfigDirectory } from "@stodex-ai/core/config/directory"
import * as Effect from "effect/Effect"
import { FSUtil } from "@stodex-ai/core/fs-util"

export const files = Effect.fn("ConfigPaths.projectFiles")(function* (
  name: string,
  directory: string,
  worktree?: string,
) {
  const afs = yield* FSUtil.Service
  return (yield* afs.up({
    targets: [`${name}.jsonc`, `${name}.json`],
    start: directory,
    stop: worktree,
  })).toReversed()
})

export const directories = Effect.fn("ConfigPaths.directories")(function* (directory: string, worktree?: string) {
  const afs = yield* FSUtil.Service
  return [...new Set([
    Global.make().config,
    ...(!Flag.STODEX_DISABLE_PROJECT_CONFIG && path.relative(Global.make().config, directory) !== ""
      ? yield* afs.up({
          targets: ConfigDirectory.names.toReversed(),
          start: directory,
          stop: worktree,
        })
      : []),
    ...(yield* afs.up({
      targets: ConfigDirectory.names.toReversed(),
      start: Global.Path.home,
      stop: Global.Path.home,
    })),
    ...(Flag.STODEX_CONFIG_DIR ? [Flag.STODEX_CONFIG_DIR] : []),
  ])]
})

export function fileInDirectory(dir: string, name: string) {
  return [path.join(dir, `${name}.json`), path.join(dir, `${name}.jsonc`)]
}
