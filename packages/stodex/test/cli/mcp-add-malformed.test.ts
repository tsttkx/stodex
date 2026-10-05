import { expect } from "bun:test"
import { Effect } from "effect"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { cliIt, isolatedEnv } from "../lib/cli-process"

const root = path.resolve(import.meta.dir, "../..")
const entry = pathToFileURL(path.join(root, "src/index.ts")).href
const clack = pathToFileURL(Bun.resolveSync("@clack/prompts", root)).href

for (const malformed of ['{"mcp": {', '{"username":"keep" "mcp":{}}', "[]"]) {
  cliIt.live(
    `MCP add preserves a config that becomes invalid during its prompt: ${malformed}`,
    ({ home }) =>
      Effect.gen(function* () {
        const file = path.join(home, ".config/stodex/stodex.jsonc")
        yield* Effect.promise(() => Bun.write(file, '{"mcp":{}}'))
        const script = path.join(home, "mcp-malformed.ts")
        yield* Effect.promise(() =>
          Bun.write(
            script,
            `
      import { mock } from "bun:test"
      const prompts = await import(${JSON.stringify(clack)})
      mock.module(${JSON.stringify(clack)}, () => ({ ...prompts,
        select: async (input) => input.options[0].value,
        text: async (input) => {
          if (input.message === "Enter MCP server name") return "fixture"
          await Bun.write(${JSON.stringify(file)}, ${JSON.stringify(malformed)})
          return "fixture arg"
        },
      }))
      await import(${JSON.stringify(entry)})
    `,
          ),
        )
        const config = yield* Effect.promise(() => Bun.file(path.join(home, "stodex.json")).text())
        const child = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.spawn({
              cmd: [process.execPath, "run", "--conditions=browser", script, "mcp", "add"],
              cwd: home,
              env: { ...process.env, ...isolatedEnv(home, config) },
              stdin: "ignore",
              stdout: "pipe",
              stderr: "pipe",
            }),
          ),
          (child) => Effect.sync(() => child.kill()),
        )
        const output = yield* Effect.promise(() =>
          Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]),
        ).pipe(Effect.timeout("60 seconds"))
        expect(yield* Effect.promise(() => Bun.file(file).text())).toBe(malformed)
        expect(output[0], output[1] + output[2]).not.toBe(0)
      }),
    90_000,
  )
}
