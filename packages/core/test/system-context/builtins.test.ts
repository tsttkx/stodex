import path from "node:path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Location } from "@opencode-ai/core/location"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SystemContext } from "@opencode-ai/core/system-context"
import { SystemContextBuiltIns } from "@opencode-ai/core/system-context/builtins"
import { SystemContextRegistry } from "@opencode-ai/core/system-context/registry"
import { location } from "../fixture/location"
import { testEffect } from "../lib/effect"

const directory = AbsolutePath.make(FSUtil.resolve("/repo/packages/core"))
const projectDirectory = AbsolutePath.make(FSUtil.resolve("/repo"))
const instructionFile = FSUtil.resolve("/repo/STODEX.md")
const timestamp = Date.parse("2026-06-03T12:00:00.000Z")
const localDate = (time: number) => new Date(time).toDateString()
const locationLayer = Layer.succeed(
  Location.Service,
  Location.Service.of(
    location(
      { directory },
      { projectDirectory, vcs: { type: "git", store: AbsolutePath.make(FSUtil.resolve("/repo/.git")) } },
    ),
  ),
)
const builtInsNode = LayerNode.group([SystemContextBuiltIns.node, SystemContextRegistry.node])
const it = testEffect(
  AppNodeBuilder.build(builtInsNode, [
    [Location.node, locationLayer],
    [Global.node, Global.layerWith({ config: "/global", home: FSUtil.resolve("/isolated-home") })],
  ]),
)
const instructionFS = Layer.effect(
  FSUtil.Service,
  FSUtil.Service.pipe(
    Effect.map((fs) =>
      FSUtil.Service.of({
        ...fs,
        up: () => Effect.succeed([instructionFile]),
        readFileStringSafe: (path) => Effect.succeed(path === instructionFile ? "Be precise." : undefined),
      }),
    ),
  ),
).pipe(Layer.provide(LayerNode.compile(FSUtil.node)))
const itWithInstructions = testEffect(
  AppNodeBuilder.build(builtInsNode, [
    [Location.node, locationLayer],
    [FSUtil.node, instructionFS],
    [Global.node, Global.layerWith({ config: "/global", home: FSUtil.resolve("/isolated-home") })],
  ]),
)

describe("SystemContextBuiltIns", () => {
  it.effect("updates resumed environment snapshots with Stodex identity and current config paths once", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(timestamp)
      const registry = yield* SystemContextRegistry.Service
      const context = yield* registry.load()
      const initialized = yield* SystemContext.initialize(context)
      const previous = {
        ...initialized.snapshot,
        "core/environment": { ...initialized.snapshot["core/environment"]!, value: "<env>Working directory: /old-project</env>" },
      }
      const refreshed = yield* SystemContext.reconcile(context, previous)
      expect(refreshed._tag).toBe("Updated")
      if (refreshed._tag !== "Updated") throw new Error("Stodex environment was not refreshed")
      expect(refreshed.text).toContain("Application: Stodex")
      expect(refreshed.text).toContain("Stodex global config directory: /global")
      expect(refreshed.text).toContain("stodex.json or stodex.jsonc")
      expect(refreshed.text).toContain(".mcp.json")
      expect(yield* SystemContext.reconcile(context, refreshed.snapshot)).toEqual({ _tag: "Unchanged" })
    }),
  )
  it.effect("loads location-scoped environment and host-local date context", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(timestamp)
      const context = yield* SystemContextRegistry.Service
      const initialized = yield* SystemContext.initialize(yield* context.load())

      expect(initialized.baseline).toBe(
        [
          "Here is some useful information about the environment you are running in:",
          "<env>",
          "  Application: Stodex",
          `  Working directory: ${directory}`,
          `  Workspace root folder: ${projectDirectory}`,
          "  Is directory a git repo: yes",
          `  Platform: ${process.platform}`,
          "  Stodex global config directory: /global",
          `  Stodex project config directory: ${path.join(directory, ".stodex")}`,
          "  Stodex config filenames: stodex.json or stodex.jsonc (also supported at the project root)",
          "  Stodex config file override: none",
          "  Project MCP configuration: .mcp.json in the working directory and its parent directories",
          "  Stodex settings and permissions: settings.json and settings.local.json in the Stodex configuration directories",
          "  Use these Stodex configuration locations when giving configuration advice. Other applications' config files are not Stodex defaults.",
          "  In replies, refer to Workflows and subagents by their existing names, titles or labels. Internal run, execution, session and agent IDs are for tool control, not display names; show them only when the user asks for identifiers or diagnostics.",
          "</env>",
          "",
          `Today's date: ${localDate(timestamp)}`,
        ].join("\n"),
      )
    }),
  )

  it.effect("reconciles the date without repeating unchanged environment context", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(timestamp)
      const context = yield* SystemContextRegistry.Service
      const initialized = yield* SystemContext.initialize(yield* context.load())

      yield* TestClock.setTime(timestamp + 24 * 60 * 60 * 1000)
      const refreshed = yield* SystemContext.reconcile(yield* context.load(), initialized.snapshot)

      expect(refreshed).toMatchObject({
        _tag: "Updated",
        text: `Today's date is now: ${localDate(timestamp + 24 * 60 * 60 * 1000)}`,
      })
    }),
  )

  it.effect("does not update again within the same local calendar day", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(timestamp)
      const context = yield* SystemContextRegistry.Service
      const initialized = yield* SystemContext.initialize(yield* context.load())

      yield* TestClock.setTime(timestamp + 60 * 60 * 1000)
      expect(yield* SystemContext.reconcile(yield* context.load(), initialized.snapshot)).toEqual({ _tag: "Unchanged" })
    }),
  )

  itWithInstructions.effect("composes ambient instructions after built-in context", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(timestamp)
      const context = yield* SystemContextRegistry.Service

      expect((yield* SystemContext.initialize(yield* context.load())).baseline).toBe(
        [
          "Here is some useful information about the environment you are running in:",
          "<env>",
          "  Application: Stodex",
          `  Working directory: ${directory}`,
          `  Workspace root folder: ${projectDirectory}`,
          "  Is directory a git repo: yes",
          `  Platform: ${process.platform}`,
          "  Stodex global config directory: /global",
          `  Stodex project config directory: ${path.join(directory, ".stodex")}`,
          "  Stodex config filenames: stodex.json or stodex.jsonc (also supported at the project root)",
          "  Stodex config file override: none",
          "  Project MCP configuration: .mcp.json in the working directory and its parent directories",
          "  Stodex settings and permissions: settings.json and settings.local.json in the Stodex configuration directories",
          "  Use these Stodex configuration locations when giving configuration advice. Other applications' config files are not Stodex defaults.",
          "  In replies, refer to Workflows and subagents by their existing names, titles or labels. Internal run, execution, session and agent IDs are for tool control, not display names; show them only when the user asks for identifiers or diagnostics.",
          "</env>",
          "",
          `Today's date: ${localDate(timestamp)}`,
          "",
          `Instructions from: ${instructionFile}\nBe precise.`,
        ].join("\n"),
      )
    }),
  )
})
