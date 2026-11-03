export * as DatabaseFile from "./filename"

import { isAbsolute, join } from "node:path"
import { GlobalPaths } from "../global-paths"
import { Flag } from "../flag/values"
import { InstallationChannel } from "../installation/version"

export function path(input: {
  data?: string
  channel?: string
  configured?: string
  disableChannel?: boolean
} = {}) {
  const data = input.data ?? GlobalPaths.Path.data
  const configured = input.configured ?? process.env.STODEX_DB ?? Flag.STODEX_DB
  if (configured) {
    if (configured === ":memory:" || isAbsolute(configured)) return configured
    return join(data, configured)
  }
  const channel = input.channel ?? InstallationChannel
  const disableChannel = input.disableChannel ?? ["1", "true"].includes(
    process.env.STODEX_DISABLE_CHANNEL_DB ?? "",
  )
  const suffix = ["latest", "beta", "prod"].includes(channel) || disableChannel
    ? ""
    : `-${channel.replace(/[^a-zA-Z0-9._-]/g, "-")}`
  return join(data, `stodex${suffix}.db`)
}
