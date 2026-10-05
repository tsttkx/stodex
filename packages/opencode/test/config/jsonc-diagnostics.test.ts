import { expect, test } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Cause, Effect, Exit } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { JsonError } from "@opencode-ai/core/v1/config/error"
import { ConfigParse } from "../../src/config/parse"
import { ConfigVariable } from "../../src/config/variable"
import { FormatError } from "../../src/cli/error"
import { tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(CrossSpawnSpawner.node))

for (const source of ["plain", "env", "file"] as const) {
  for (const placement of ["separate", "same"] as const) {
    it.live(`JSONC ${source} values stay out of diagnostics for a ${placement} error line`, () =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped()
        const file = path.join(directory, "config.jsonc")
        const secret = `placeholder-${source}-credential`
        yield* Effect.promise(() => Bun.write(path.join(directory, "credential.txt"), secret))
        const value =
          source === "plain" ? secret : source === "env" ? "{env:DIAGNOSTIC_SECRET}" : "{file:./credential.txt}"
        const text =
          placement === "separate"
            ? `{\r\n  "apiKey": "${value}",\r\n  "broken":\r\n}\r\n`
            : `{\n  "apiKey": "${value}" "broken": true\n}`
        const expanded = yield* Effect.promise(() =>
          ConfigVariable.substitute({ text, type: "path", path: file, env: { DIAGNOSTIC_SECRET: secret } }),
        )
        expect(expanded).toContain(secret)
        const result = yield* Effect.exit(Effect.sync(() => ConfigParse.jsonc(expanded, file)))
        expect(Exit.isFailure(result)).toBe(true)
        if (Exit.isSuccess(result)) throw new Error("Malformed JSONC was accepted")
        const error = Cause.squash(result.cause)
        expect(error).toBeInstanceOf(JsonError)
        const formatted = FormatError(error)
        expect(formatted).toContain(file)
        expect(formatted).toContain(
          placement === "separate" ? "ValueExpected at line 4, column 1" : "CommaExpected at line 2, column",
        )
        expect(formatted).not.toContain(secret)
        expect(formatted).not.toContain("apiKey")
        expect(formatted).not.toContain("JSONC Input")
        expect(JSON.stringify(error)).not.toContain(secret)
      }),
    )
  }

  it.live(`valid JSONC still resolves the ${source} value`, () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const secret = `placeholder-${source}-credential`
      yield* Effect.promise(() => Bun.write(path.join(directory, "credential.txt"), secret))
      const value =
        source === "plain" ? secret : source === "env" ? "{env:DIAGNOSTIC_SECRET}" : "{file:./credential.txt}"
      const expanded = yield* Effect.promise(() =>
        ConfigVariable.substitute({
          text: `{\n// keep JSONC support\n"apiKey":"${value}",\n}`,
          type: "path",
          path: path.join(directory, "config.jsonc"),
          env: { DIAGNOSTIC_SECRET: secret },
        }),
      )
      expect(ConfigParse.jsonc(expanded, "valid.jsonc")).toEqual({ apiKey: secret })
    }),
  )
}

test("JSONC preserves all parse error codes and locations without source excerpts", () => {
  const error = (() => {
    try {
      ConfigParse.jsonc('{\n  "first": ,\n  "second":\n}', "multiple.jsonc")
    } catch (error) {
      return error
    }
    throw new Error("Malformed JSONC was accepted")
  })()
  expect(error).toBeInstanceOf(JsonError)
  expect(FormatError(error)).toBe(
    "Config file at multiple.jsonc is not valid JSON(C): ValueExpected at line 2, column 12\nValueExpected at line 4, column 1",
  )
})

for (const valid of [false, true]) {
  it.live(
    `TUI configuration ${valid ? "accepts valid values" : "logs a safe diagnostic and keeps its fallback"}`,
    () =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped()
        const file = path.join(directory, "tui.jsonc")
        const secret = "placeholder-tui-file-credential"
        yield* Effect.promise(() => Bun.write(path.join(directory, "credential.txt"), secret))
        yield* Effect.promise(() =>
          Bun.write(
            file,
            valid
              ? '{"theme":"{file:./credential.txt}","syntax_highlighting_disabled":true}'
              : '{\n"theme":"{file:./credential.txt}",\n"syntax_highlighting_disabled":\n}',
          ),
        )
        const log = path.join(directory, "data/stodex/log/opencode.log")
        const code = `
        import { Effect, Layer } from ${JSON.stringify(import.meta.resolve("effect"))};
        import { LayerNode } from ${JSON.stringify(import.meta.resolve("@opencode-ai/core/effect/layer-node"))};
        import { Observability } from ${JSON.stringify(import.meta.resolve("@opencode-ai/core/observability"))};
        import { TuiConfig } from ${JSON.stringify(pathToFileURL(path.resolve(import.meta.dir, "../../src/config/tui.ts")).href)};
        const config = await Effect.runPromise(Effect.gen(function* () {
          const service = yield* TuiConfig.Service;
          return yield* service.get();
        }).pipe(Effect.provide(Layer.provideMerge(LayerNode.compile(TuiConfig.node), Observability.layer))));
        console.log(JSON.stringify({ theme: config.theme, syntax_highlighting_disabled: config.syntax_highlighting_disabled }));
      `
        const child = Bun.spawn([process.execPath, "--conditions=browser", "-e", code], {
          cwd: directory,
          env: {
            SystemRoot: process.env.SystemRoot,
            WINDIR: process.env.WINDIR,
            PATH: process.env.PATH,
            TEMP: directory,
            TMP: directory,
            OPENCODE_TEST_HOME: directory,
            OPENCODE_TEST_MANAGED_CONFIG_DIR: path.join(directory, "managed"),
            STODEX_CONFIG_DIR: path.join(directory, "user-config"),
            OPENCODE_TUI_CONFIG: file,
            OPENCODE_DISABLE_PROJECT_CONFIG: "1",
            OPENCODE_PRINT_LOGS: "1",
            XDG_CONFIG_HOME: path.join(directory, "config"),
            XDG_DATA_HOME: path.join(directory, "data"),
            XDG_CACHE_HOME: path.join(directory, "cache"),
            XDG_STATE_HOME: path.join(directory, "state"),
          },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          signal: AbortSignal.timeout(15_000),
        })
        const result = yield* Effect.promise(async () => {
          try {
            const [exitCode, stdout, stderr] = await Promise.all([
              child.exited,
              new Response(child.stdout).text(),
              new Response(child.stderr).text(),
            ])
            return { exitCode, stdout, stderr }
          } finally {
            if (child.exitCode === null) {
              child.kill()
              await child.exited
            }
          }
        })
        expect(result.exitCode).toBe(0)
        expect(JSON.parse(result.stdout)).toEqual(valid ? { theme: secret, syntax_highlighting_disabled: true } : {})
        const logged = yield* Effect.promise(() => Bun.file(log).text())
        for (const output of [result.stderr, logged]) {
          expect(output).toContain("tui.jsonc")
          expect(output).not.toContain(secret)
          expect(output).not.toContain("JSONC Input")
          if (valid) {
            expect(output).not.toContain("skipping invalid tui config")
            continue
          }
          expect(output).toContain("skipping invalid tui config")
          expect(output).toContain("ValueExpected at line 4, column 1")
        }
      }),
    20_000,
  )
}
