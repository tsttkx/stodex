import path from "node:path"
import { Effect, Layer, Schema } from "effect"
import { Config } from "@/config/config"
import { Global } from "@opencode-ai/core/global"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { PermissionV2 } from "@opencode-ai/core/permission"
import { Tool } from "@opencode-ai/core/tool/tool"
import { Tools } from "@opencode-ai/core/tool/tools"
import { ToolRegistry } from "@opencode-ai/core/tool/registry"
import { makeLocationNode } from "@opencode-ai/core/effect/app-node"

export const Settings = {
  model: { source: "global", type: "string" },
  outputStyle: { source: "global", type: "string", key: "output_style" },
  autoMemoryEnabled: { source: "global", type: "boolean" },
  autoDreamEnabled: { source: "global", type: "boolean" },
  autoCompactEnabled: { source: "global", type: "boolean", path: ["compaction", "auto"] },
  fileCheckpointingEnabled: { source: "global", type: "boolean", key: "snapshot" },
  theme: {
    source: "tui",
    type: "string",
    options: ["auto", "dark", "light", "dark-daltonized", "light-daltonized", "dark-ansi", "light-ansi"],
  },
} as const

const Input = Schema.Struct({
  setting: Schema.String.annotate({ description: 'The setting key (for example, "theme" or "model")' }),
  value: Schema.Union([Schema.String, Schema.Boolean, Schema.Number]).pipe(Schema.optional),
})

const Output = Schema.Struct({
  success: Schema.Boolean,
  operation: Schema.Literals(["get", "set"]).pipe(Schema.optional),
  setting: Schema.String.pipe(Schema.optional),
  value: Schema.Unknown.pipe(Schema.optional),
  previousValue: Schema.Unknown.pipe(Schema.optional),
  newValue: Schema.Unknown.pipe(Schema.optional),
  error: Schema.String.pipe(Schema.optional),
})

type Result = typeof Output.Type

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const config = yield* Config.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const permission = yield* PermissionV2.Service

    yield* tools
      .register({
        Config: Tool.make({
          description: "Get or set local Stodex settings such as the model, memory behavior, and terminal theme.",
          searchHint: "get or set Claude Code settings",
          shouldDefer: true,
          input: Input,
          output: Output,
          toModelOutput: ({ output }) => [{ type: "text", text: outputText(output) }],
          execute: (input, context) =>
            Effect.gen(function* () {
              const definition = Object.hasOwn(Settings, input.setting)
                ? Settings[input.setting as keyof typeof Settings]
                : undefined
              if (!definition) return { success: false, error: `Unknown setting: "${input.setting}"` } satisfies Result

              if (input.value === undefined) {
                return {
                  success: true,
                  operation: "get",
                  setting: input.setting,
                  value: yield* readSetting(input.setting, definition, config, fs, global),
                } satisfies Result
              }

              yield* permission.assert({
                sessionID: context.sessionID,
                agent: context.agent,
                action: "config",
                resources: [input.setting],
                save: ["*"],
                source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
                metadata: { setting: input.setting },
              })

              const finalValue = coerceValue(definition.type, input.value)
              if (
                typeof finalValue === "string" &&
                "options" in definition &&
                !definition.options.some((option) => option === finalValue)
              ) {
                return {
                  success: false,
                  operation: "set",
                  setting: input.setting,
                  error: `Invalid value "${input.value}". Options: ${definition.options.join(", ")}`,
                } satisfies Result
              }
              if (finalValue === undefined) {
                return {
                  success: false,
                  operation: "set",
                  setting: input.setting,
                  error: `${input.setting} requires ${definition.type === "boolean" ? "true or false" : "a string"}.`,
                } satisfies Result
              }

              const previousValue = yield* readSetting(input.setting, definition, config, fs, global)
              yield* writeSetting(input.setting, definition, finalValue, config, fs, global)
              return {
                success: true,
                operation: "set",
                setting: input.setting,
                previousValue,
                newValue: finalValue,
              } satisfies Result
            }).pipe(Effect.mapError((error) => new Tool.Failure({ message: String(error) }))),
        }),
      })
      .pipe(Effect.orDie)
  }),
)

export function coerceValue(type: "string" | "boolean", value: string | boolean | number) {
  if (type === "string") return typeof value === "string" ? value : String(value)
  if (typeof value === "boolean") return value
  if (typeof value !== "string") return undefined
  const normalized = value.trim().toLowerCase()
  if (normalized === "true") return true
  if (normalized === "false") return false
  return undefined
}

function readSetting(
  setting: string,
  definition: (typeof Settings)[keyof typeof Settings],
  config: Config.Interface,
  fs: FSUtil.Interface,
  global: Global.Interface,
) {
  if (setting === "theme") {
    return readThemeConfig(fs, path.join(global.config, "tui.json")).pipe(Effect.map((value) => value.theme))
  }
  const keys = "path" in definition ? definition.path : ["key" in definition ? definition.key : setting]
  return config.getGlobal().pipe(Effect.map((value) => readPath(value, keys)))
}

function writeSetting(
  setting: string,
  definition: (typeof Settings)[keyof typeof Settings],
  value: string | boolean,
  config: Config.Interface,
  fs: FSUtil.Interface,
  global: Global.Interface,
) {
  if (setting === "theme") {
    const file = path.join(global.config, "tui.json")
    return readThemeConfig(fs, file).pipe(Effect.flatMap((current) => fs.writeJson(file, { ...current, theme: value })))
  }
  const update =
    "path" in definition
      ? buildNestedObject(definition.path, value)
      : { ["key" in definition ? definition.key : setting]: value }
  return config.updateGlobal(update)
}

function readThemeConfig(fs: FSUtil.Interface, file: string) {
  return fs.readJson(file).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed({})),
    Effect.flatMap((value) =>
      isRecord(value)
        ? Effect.succeed(value)
        : Effect.fail(
            new FSUtil.FileSystemError({
              method: "readJson",
              cause: new Error("Theme configuration must be an object"),
            }),
          ),
    ),
  )
}

function outputText(output: Result) {
  if (!output.success) return `Error: ${output.error}`
  if (output.operation === "get") return `${output.setting} = ${JSON.stringify(output.value)}`
  return `Set ${output.setting} to ${JSON.stringify(output.newValue)}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readPath(value: unknown, path: readonly string[]) {
  let current = value
  for (const key of path) {
    if (!isRecord(current) || !Object.hasOwn(current, key)) return undefined
    current = current[key]
  }
  return current
}

function buildNestedObject(path: readonly string[], value: unknown): Record<string, unknown> {
  const key = path[0]
  if (!key) return {}
  if (path.length === 1) return { [key]: value }
  return { [key]: buildNestedObject(path.slice(1), value) }
}

export const node = makeLocationNode({
  name: "tool/config-v2",
  layer,
  deps: [ToolRegistry.toolsNode, Config.node, FSUtil.node, Global.node, PermissionV2.node],
})

export * as ConfigV2Tool from "./config-v2"
