import { Config } from "@/config/config"
import { emptyConsoleState } from "@opencode-ai/core/v1/config/console-state"
import { Effect, Layer } from "effect"

export function make(overrides: Partial<Config.Interface> = {}) {
  return Config.Service.of({
    get: () => Effect.succeed({}),
    getGlobal: () => Effect.succeed({}),
    getPermissionSource: () => Effect.succeed({ permission: {} }),
    permissionSourceFile: () => Effect.die("permissionSourceFile must be provided by the test"),
    getConsoleState: () => Effect.succeed(emptyConsoleState),
    diagnostics: () => Effect.succeed({ agentParseErrors: [] }),
    update: () => Effect.void,
    updateGlobal: (config) => Effect.succeed({ info: config, changed: false }),
    updatePermissionSource: (input) =>
      Effect.succeed({
        permission: input.permission,
        ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      }),
    invalidate: () => Effect.void,
    directories: () => Effect.succeed([]),
    waitForDependencies: () => Effect.void,
    ...overrides,
  })
}

export function layer(overrides?: Partial<Config.Interface>) {
  return Layer.succeed(Config.Service, make(overrides))
}

export * as TestConfig from "./config"
