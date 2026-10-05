import { expect } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import { cliIt, isolatedEnv } from "../lib/cli-process"

cliIt.live(
  "db shell reports missing sqlite3 as a command failure",
  ({ opencode }) =>
    Effect.gen(function* () {
      const result = yield* opencode.spawn(["db"], { env: { PATH: path.dirname(process.execPath) }, timeoutMs: 20_000 })
      expect(result.exitCode, result.stdout + result.stderr).toBe(1)
      expect(result.stdout + result.stderr).toMatch(/Unable to start sqlite3|sqlite3 exited with code/)
    }),
  30_000,
)

for (const code of [0, 7]) {
  cliIt.live(
    `db shell forwards input and preserves exit ${code}`,
    ({ home }) =>
      Effect.gen(function* () {
        const source = path.join(home, "sqlite3.ts")
        const binary = path.join(home, process.platform === "win32" ? "sqlite3.exe" : "sqlite3")
        yield* Effect.promise(() =>
          Bun.write(
            source,
            `
      console.log(JSON.stringify({args: process.argv.slice(2), input: await Bun.stdin.text()}))
      console.error("sqlite3-fixture-stderr")
      process.exit(${code})
    `,
          ),
        )
        const build = Bun.spawn([process.execPath, "build", "--compile", "--outfile", binary, source], {
          stdout: "pipe",
          stderr: "pipe",
          timeout: 30_000,
        })
        const compiled = yield* Effect.promise(() =>
          Promise.all([build.exited, new Response(build.stdout).text(), new Response(build.stderr).text()]),
        )
        expect(compiled[0], compiled[1] + compiled[2]).toBe(0)
        const config = yield* Effect.promise(() => Bun.file(path.join(home, "stodex.json")).text())
        const child = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.spawn(
              [
                process.execPath,
                "run",
                "--conditions=browser",
                path.resolve(import.meta.dir, "../../src/index.ts"),
                "db",
              ],
              {
                cwd: home,
                env: {
                  ...process.env,
                  ...isolatedEnv(home, config),
                  PATH: home + path.delimiter + path.dirname(process.execPath),
                },
                stdin: "pipe",
                stdout: "pipe",
                stderr: "pipe",
                timeout: 20_000,
              },
            ),
          ),
          (child) =>
            Effect.promise(async () => {
              child.kill()
              await child.exited
            }),
        )
        yield* Effect.promise(async () => {
          await child.stdin.write("select 1;\n")
          await child.stdin.end()
        })
        const result = yield* Effect.promise(() =>
          Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]),
        )
        expect(result[0], result[1] + result[2]).toBe(code)
        expect(result[1]).toContain(JSON.stringify({ args: [path.join(home, "stodex-test.db")], input: "select 1;\n" }))
        expect(result[2]).toContain("sqlite3-fixture-stderr")
      }),
    60_000,
  )
}

cliIt.live(
  "db queries execute without the external sqlite3 shell",
  ({ opencode }) =>
    Effect.gen(function* () {
      const result = yield* opencode.spawn(["db", "select 1 AS value", "--format", "json"], {
        env: { PATH: path.dirname(process.execPath) },
        timeoutMs: 20_000,
      })
      expect(result.exitCode, result.stdout + result.stderr).toBe(0)
      expect(JSON.parse(result.stdout)).toEqual([{ value: 1 }])
    }),
  30_000,
)
