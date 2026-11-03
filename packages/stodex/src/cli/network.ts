import { Effect } from "effect"
import { resolveNetworkOptionsNoConfig } from "./network-options"
import type { NetworkOptions } from "./network-options"

export { withNetworkOptions, hasArg, resolveNetworkOptionsNoConfig } from "./network-options"
export type { NetworkOptions } from "./network-options"

export const resolveNetworkOptions = Effect.fn("Cli.resolveNetworkOptions")(function* (args: NetworkOptions) {
  const { Config } = yield* Effect.promise(() => import("@/config/config"))
  const config = yield* Config.Service.use((cfg) => cfg.getGlobal())
  return resolveNetworkOptionsNoConfig(args, config)
})
