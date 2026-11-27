export * as ConfigExternalPlugin from "./external"

import type { Plugin as EffectPlugin } from "@stodex-ai/plugin/v2/effect"
import type { Plugin as PromisePlugin } from "@stodex-ai/plugin/v2/promise"
import { Effect, Option, Schema } from "effect"
import path from "path"
import { fileURLToPath, pathToFileURL } from "url"
import { Config } from "../../config"
import { FSUtil } from "../../fs-util"
import { Global } from "../../global"
import { personalPluginId } from "../../plugin/marketplace"
import { Location } from "../../location"
import { Npm } from "../../npm"
import { define } from "../../plugin/internal"
import { PluginPromise } from "../../plugin/promise"

const PluginModule = Schema.Struct({
  default: Schema.Union([
    Schema.Struct({
      id: Schema.String,
      effect: Schema.declare<EffectPlugin["effect"]>(
        (input): input is EffectPlugin["effect"] => typeof input === "function",
      ),
    }),
    Schema.Struct({
      id: Schema.String,
      setup: Schema.declare<PromisePlugin["setup"]>(
        (input): input is PromisePlugin["setup"] => typeof input === "function",
      ),
    }),
  ]),
})

export const Plugin = define({
  id: "config-plugin",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const fs = yield* FSUtil.Service
    const global = Option.getOrElse(yield* Effect.serviceOption(Global.Service), Global.make)
    const location = yield* Location.Service
    const npm = yield* Npm.Service
    yield* Effect.gen(function* () {
      const configured: { package: string; options?: Record<string, any> }[] = []
      const entries = yield* config.entries()
      const discovered = yield* Effect.forEach(entries, (entry) =>
        entry.type === "directory"
          ? fs.glob("{plugin,plugins}/*.{ts,js}", {
              cwd: entry.path,
              absolute: true,
              include: "file",
              dot: true,
              symlink: true,
            }).pipe(Effect.map((files) => files.toSorted()), Effect.orElseSucceed(() => []))
          : Effect.succeed([] as string[]),
        { concurrency: 4 },
      )

      for (const [index, entry] of entries.entries()) {
        if (entry.type === "document") {
          const directory = entry.path ? path.dirname(entry.path) : location.directory
          for (const item of entry.info.plugins ?? []) {
            const ref = typeof item === "string" ? { package: item } : item
            const packageName = (() => {
              if (ref.package.startsWith("file://")) return fileURLToPath(ref.package)
              if (ref.package.startsWith("./") || ref.package.startsWith("../")) {
                return path.resolve(directory, ref.package)
              }
              return ref.package
            })()
            if (!personalPluginId(global.data, packageName)) configured.push({ package: packageName, options: ref.options })
          }
        }

        if (entry.type === "directory") {
          for (const file of discovered[index]!) configured.push({ package: file })
        }
      }

      for (const ref of configured) {
        yield* Effect.gen(function* () {
          const entrypoint = path.isAbsolute(ref.package)
            ? pathToFileURL(ref.package).href
            : (yield* npm.add(ref.package)).entrypoint
          if (!entrypoint) return

          const mod = yield* Effect.promise(() => import(entrypoint))
          const value = (yield* Schema.decodeUnknownEffect(PluginModule)(mod)).default
          const plugin = "effect" in value ? value : PluginPromise.fromPromise(value)
          yield* ctx.plugin.add({
            id: plugin.id,
            effect: (host) =>
              plugin.effect({
                ...host,
                options: ref.options ?? {},
                agent: {
                  ...host.agent,
                  transform: (callback) =>
                    host.agent.transform((draft) => {
                      const previous = new Map(draft.list().map((agent) => [agent.id, JSON.stringify(agent)]))
                      const result = callback(draft)
                      return (Effect.isEffect(result) ? result : Effect.void).pipe(
                        Effect.andThen(
                          Effect.sync(() => {
                            for (const agent of draft.list()) {
                              if (previous.get(agent.id) === JSON.stringify(agent)) continue
                              draft.update(agent.id, (current) => {
                                current.definitionSource = {
                                  kind: "plugin",
                                  path: entrypoint.startsWith("file:") ? fileURLToPath(entrypoint) : entrypoint,
                                }
                                // Plugin agent frontmatter cannot install per-agent hooks,
                                // change its permission mode, or launch inline MCP servers.
                                current.permissionMode = undefined
                                current.hooks = undefined
                                current.mcpServers = undefined
                              })
                            }
                          }),
                        ),
                      )
                    }),
                },
              }),
          })
        }).pipe(Effect.ignoreCause)
      }
    }).pipe(Effect.forkScoped({ startImmediately: true }))
  }),
})
