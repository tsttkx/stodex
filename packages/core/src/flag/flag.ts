import { Config } from "effect"
import { Flags } from "./values"

export const truthy = Flags.truthy

// Keep the same object, including its live getters and writable test overrides.
export const Flag = Object.assign(Flags.Flag, {
  STODEX_EXPERIMENTAL_FILEWATCHER: Config.boolean("STODEX_EXPERIMENTAL_FILEWATCHER").pipe(
    Config.withDefault(false),
  ),
  STODEX_EXPERIMENTAL_DISABLE_FILEWATCHER: Config.boolean("STODEX_EXPERIMENTAL_DISABLE_FILEWATCHER").pipe(
    Config.withDefault(false),
  ),
})
