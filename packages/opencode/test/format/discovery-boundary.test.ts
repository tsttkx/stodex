import { expect } from "bun:test"
import { Effect } from "effect"
import path from "node:path"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Agent } from "../../src/agent/agent"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Format } from "../../src/format"
import { LSP } from "../../src/lsp/lsp"
import { MessageID, SessionID } from "../../src/session/schema"
import { Truncate } from "../../src/tool/truncate"
import { WriteTool } from "../../src/tool/write"
import { provideInstance, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(
    LayerNode.group([
      Format.node,
      CrossSpawnSpawner.node,
      FSUtil.node,
      Agent.node,
      EventV2Bridge.node,
      LSP.node,
      Truncate.node,
    ]),
  ),
)

it.instance(
  "formatter status survives a malformed Composer manifest",
  () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const fs = yield* FSUtil.Service
      const format = yield* Format.Service
      yield* fs.writeFileString(path.join(instance.directory, "composer.json"), '{"require-dev": broken}')
      const status = yield* format.status()
      expect(status.find((item) => item.name === "pint")).toMatchObject({ enabled: false })
      expect(status.some((item) => item.name === "gofmt")).toBe(true)
    }),
  { git: true, config: { formatter: true } },
)

it.instance(
  "formatter discovery recovers after the Composer manifest is repaired in the same instance",
  () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const fs = yield* FSUtil.Service
      const format = yield* Format.Service
      const manifest = path.join(instance.directory, "composer.json")
      yield* fs.writeFileString(manifest, '{"require-dev": broken}')
      expect((yield* format.status()).find((item) => item.name === "pint")).toMatchObject({ enabled: false })
      yield* fs.writeFileString(manifest, '{"require-dev":{"laravel/pint":"1"}}')
      expect((yield* format.status()).find((item) => item.name === "pint")).toMatchObject({ enabled: true })
    }),
  { git: true, config: { formatter: true } },
)

it.instance(
  "a malformed Composer manifest does not fail a completed Write tool call",
  () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const fs = yield* FSUtil.Service
      const info = yield* WriteTool
      const tool = yield* info.init()
      const file = path.join(instance.directory, "written.php")
      yield* fs.writeFileString(path.join(instance.directory, "composer.json"), '{"require-dev": broken}')
      const result = yield* tool.execute(
        { filePath: file, content: "<?php echo 'saved';" },
        {
          sessionID: SessionID.make("ses_formatter-write"),
          messageID: MessageID.make("msg_formatter-write"),
          callID: "formatter-write",
          agent: "build",
          abort: AbortSignal.any([]),
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )
      expect(result.output).toContain("Wrote file successfully")
      expect(result.metadata.exists).toBe(false)
      expect(yield* fs.readFileString(file)).toBe("<?php echo 'saved';")
    }),
  { git: true, config: { formatter: true, lsp: false } },
)

it.instance(
  "a broken built-in formatter does not prevent another matching formatter from running",
  () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const fs = yield* FSUtil.Service
      const format = yield* Format.Service
      const file = path.join(instance.directory, "example.php")
      yield* fs.writeFileString(path.join(instance.directory, "composer.json"), '{"require-dev": broken}')
      yield* fs.writeFileString(file, "original")
      expect(yield* format.file(file)).toBe(true)
      expect(yield* fs.readFileString(file)).toBe("formatted")
    }),
  {
    git: true,
    config: {
      formatter: {
        fixture: {
          command: [process.execPath, "-e", 'await Bun.write(process.argv[1], "formatted")', "$FILE"],
          extensions: [".php"],
        },
      },
    },
  },
)

it.instance(
  "Pint discovered in a parent Composer project runs from a nested instance",
  () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const fs = yield* FSUtil.Service
      const format = yield* Format.Service
      const nested = path.join(instance.directory, "nested")
      const file = path.join(nested, "example.php")
      const source = path.join(instance.directory, "pint-fixture.ts")
      const binary = path.join(instance.directory, "vendor", "bin", process.platform === "win32" ? "pint.exe" : "pint")
      yield* fs.writeFileString(path.join(instance.directory, "composer.json"), '{"require-dev":{"laravel/pint":"1"}}')
      yield* fs.writeWithDirs(path.join(nested, "composer.json"), "{}")
      yield* fs.writeFileString(file, "original")
      yield* fs.ensureDir(path.dirname(binary))
      yield* fs.writeFileString(source, 'await Bun.write(process.argv[2], "formatted by parent Pint")')
      const build = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.spawn([process.execPath, "build", "--compile", "--outfile", binary, source], {
            cwd: instance.directory,
            stdout: "pipe",
            stderr: "pipe",
            timeout: 30_000,
          }),
        ),
        (build) =>
          Effect.promise(async () => {
            build.kill()
            await build.exited
          }),
      )
      const compiled = yield* Effect.promise(() =>
        Promise.all([build.exited, new Response(build.stdout).text(), new Response(build.stderr).text()]),
      )
      expect(compiled[0], compiled[1] + compiled[2]).toBe(0)
      expect(yield* format.file(file).pipe(provideInstance(nested))).toBe(true)
      expect(yield* fs.readFileString(file)).toBe("formatted by parent Pint")
    }),
  { git: true, config: { formatter: true } },
  60_000,
)
