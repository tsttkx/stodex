export * as DatabaseFile from "./filename"

import { isAbsolute, join } from "node:path"
import { GlobalPaths } from "../global-paths"
import { Flag } from "../flag/values"

export function path(
  input: {
    data?: string
    channel?: string
    configured?: string
    disableChannel?: boolean
  } = {},
) {
  const data = input.data ?? GlobalPaths.Path.data
  const configured = input.configured ?? process.env.STODEX_DB ?? Flag.STODEX_DB
  if (configured) {
    if (configured === ":memory:" || isAbsolute(configured)) return configured
    return join(data, configured)
  }
  // CLI, Web and desktop share local history regardless of build channel.
  return join(data, "stodex.db")
}
