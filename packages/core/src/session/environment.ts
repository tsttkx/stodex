export * as SessionEnvironment from "./environment"

import path from "node:path"
import { Context, Effect, Layer } from "effect"
import { makeLocationNode } from "../effect/app-node"
import { FSUtil } from "../fs-util"
import { Global } from "../global"
import { SessionSchema } from "./schema"

export type HookEvent = "Setup" | "SessionStart" | "CwdChanged" | "FileChanged"

export interface Interface {
  readonly clearCwdFiles: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  readonly hookFilePath: (input: {
    readonly sessionID: SessionSchema.ID
    readonly event: HookEvent
    readonly hookIndex: number
  }) => Effect.Effect<string>
  readonly invalidate: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  readonly script: (sessionID: SessionSchema.ID) => Effect.Effect<string | null>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionEnvironment") {}

const HOOK_ENV_PRIORITY: Record<string, number> = {
  setup: 0,
  sessionstart: 1,
  cwdchanged: 2,
  filechanged: 3,
}
const HOOK_ENV_REGEX = /^(setup|sessionstart|cwdchanged|filechanged)-hook-(\d+)\.sh$/

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const cache = new Map<SessionSchema.ID, string | null>()

    const directory = Effect.fn("SessionEnvironment.directory")(function* (sessionID: SessionSchema.ID) {
      const result = path.join(global.config, "session-env", encodeURIComponent(sessionID).replace(/\./g, "%2E"))
      yield* fs.makeDirectory(result, { recursive: true }).pipe(Effect.orDie)
      return result
    })

    const hookFilePath = Effect.fn("SessionEnvironment.hookFilePath")(function* (input: {
      readonly sessionID: SessionSchema.ID
      readonly event: HookEvent
      readonly hookIndex: number
    }) {
      return path.join(yield* directory(input.sessionID), `${input.event.toLowerCase()}-hook-${input.hookIndex}.sh`)
    })

    const clearCwdFiles = Effect.fn("SessionEnvironment.clearCwdFiles")(function* (sessionID: SessionSchema.ID) {
      const sessionDirectory = yield* directory(sessionID)
      const files = yield* fs
        .readDirectory(sessionDirectory)
        .pipe(
          Effect.catch((error) =>
            Effect.logDebug("Failed to list cwd environment hook files", error).pipe(
              Effect.as([] as ReadonlyArray<string>),
            ),
          ),
        )
      yield* Effect.forEach(
        files.filter(
          (file) =>
            (file.startsWith("filechanged-hook-") || file.startsWith("cwdchanged-hook-")) && HOOK_ENV_REGEX.test(file),
        ),
        (file) => fs.writeFileString(path.join(sessionDirectory, file), ""),
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.catch((error) => Effect.logDebug("Failed to clear cwd environment hook files", error)))
    })

    const invalidate = Effect.fn("SessionEnvironment.invalidate")((sessionID: SessionSchema.ID) =>
      Effect.sync(() => cache.delete(sessionID)),
    )

    const script = Effect.fn("SessionEnvironment.script")(function* (sessionID: SessionSchema.ID) {
      if (process.platform === "win32") return null
      if (cache.has(sessionID)) return cache.get(sessionID) ?? null

      const scripts: string[] = []
      const parentFile = process.env.CLAUDE_ENV_FILE
      if (parentFile) {
        const content = yield* fs.readFileString(parentFile).pipe(
          Effect.map((value) => value.trim()),
          Effect.catch((error) => Effect.logDebug("Failed to read CLAUDE_ENV_FILE", error).pipe(Effect.as(""))),
        )
        if (content) scripts.push(content)
      }

      const sessionDirectory = yield* directory(sessionID)
      const files = yield* fs
        .readDirectory(sessionDirectory)
        .pipe(
          Effect.catch((error) =>
            Effect.logDebug("Failed to load session environment hooks", error).pipe(
              Effect.as([] as ReadonlyArray<string>),
            ),
          ),
        )
      const contents = yield* Effect.forEach(
        [...files].filter((file) => HOOK_ENV_REGEX.test(file)).sort(sortHookEnvFiles),
        (file) =>
          fs.readFileString(path.join(sessionDirectory, file)).pipe(
            Effect.map((value) => value.trim()),
            Effect.catch((error) =>
              Effect.logDebug(`Failed to read session environment hook file ${file}`, error).pipe(Effect.as("")),
            ),
          ),
      )
      scripts.push(...contents.filter((content) => content.length > 0))

      const value = scripts.length > 0 ? scripts.join("\n") : null
      cache.set(sessionID, value)
      return value
    })

    return Service.of({ clearCwdFiles, hookFilePath, invalidate, script })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [FSUtil.node, Global.node],
})

function sortHookEnvFiles(a: string, b: string) {
  const aMatch = a.match(HOOK_ENV_REGEX)
  const bMatch = b.match(HOOK_ENV_REGEX)
  const aType = aMatch?.[1] ?? ""
  const bType = bMatch?.[1] ?? ""
  if (aType !== bType) return (HOOK_ENV_PRIORITY[aType] ?? 99) - (HOOK_ENV_PRIORITY[bType] ?? 99)
  return Number.parseInt(aMatch?.[2] ?? "0", 10) - Number.parseInt(bMatch?.[2] ?? "0", 10)
}
