import { expect } from "bun:test"
import { Effect } from "effect"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { parse } from "jsonc-parser"
import { cliIt, isolatedEnv } from "../lib/cli-process"

const root = path.resolve(import.meta.dir, "../..")
const entry = pathToFileURL(path.join(root, "src/index.ts")).href
const clack = pathToFileURL(Bun.resolveSync("@clack/prompts", root)).href

for (const scenario of [
  {
    name: "quoted command arguments",
    source: ".config/stodex/stodex.jsonc",
    command: '"C:\\Program Files\\node.exe"  server.js --label "two words" --empty ""',
    expected: ["C:\\Program Files\\node.exe", "server.js", "--label", "two words", "--empty", ""],
  },
  { name: "project JSONC", source: "stodex.jsonc", command: "fixture arg", expected: ["fixture", "arg"] },
  {
    name: "project directory JSONC",
    source: ".stodex/stodex.jsonc",
    command: "fixture arg",
    expected: ["fixture", "arg"],
  },
  {
    name: "bare Windows paths",
    source: ".config/stodex/stodex.jsonc",
    command: String.raw`C:\Tools\node.exe  server.js --root C:\repo`,
    expected: ["C:\\Tools\\node.exe", "server.js", "--root", "C:\\repo"],
  },
  {
    name: "literal variables, globs and operators",
    source: ".config/stodex/stodex.jsonc",
    command: "node --pattern *.js --token ${TOKEN} --tag #name --value foo|bar",
    expected: ["node", "--pattern", "*.js", "--token", "${TOKEN}", "--tag", "#name", "--value", "foo|bar"],
  },
  {
    name: "single and adjacent quotes",
    source: ".config/stodex/stodex.jsonc",
    command: `node\t--path 'two words' --name pre"two words"post`,
    expected: ["node", "--path", "two words", "--name", "pretwo wordspost"],
  },
  {
    name: "escaped quotes and trailing backslashes",
    source: ".config/stodex/stodex.jsonc",
    command: String.raw`node -e "console.log(\"ok\")" --path "C:\repo\\" --share "\\host\share"`,
    expected: ["node", "-e", 'console.log("ok")', "--path", "C:\\repo\\", "--share", "\\\\host\\share"],
  },
  {
    name: "unclosed quote validation",
    source: ".config/stodex/stodex.jsonc",
    command: 'node "unclosed',
    error: "Close the quoted argument",
  },
  {
    name: "empty command validation",
    source: ".config/stodex/stodex.jsonc",
    command: " \t ",
    error: "Command is required",
  },
  {
    name: "empty executable validation",
    source: ".config/stodex/stodex.jsonc",
    command: '"" arg',
    error: "Command is required",
  },
]) {
  cliIt.live(
    `interactive MCP preserves ${scenario.name}`,
    ({ home }) =>
      Effect.gen(function* () {
        if (!scenario.source.startsWith(".config")) {
          const git = Bun.spawnSync(["git", "init", "--quiet", home])
          expect(git.exitCode, git.stderr.toString()).toBe(0)
        }
        const file = path.join(home, scenario.source)
        const before = '{\n // keep this comment\n "mcp": { "untouched": { "enabled": false } }\n}'
        yield* Effect.promise(() => Bun.write(file, before))
        const script = path.join(home, "mcp-interactive.ts")
        yield* Effect.promise(() =>
          Bun.write(
            script,
            `
      import { mock } from "bun:test"
      const prompts = await import(${JSON.stringify(clack)})
      mock.module(${JSON.stringify(clack)}, () => ({
        ...prompts,
        text: async (input) => {
          if (input.message === "Enter MCP server name") return "fixture"
          const command = ${JSON.stringify(scenario.command)}
          await Bun.write("validation.json", JSON.stringify({ error: input.validate(command) }))
          return command
        },
        select: async (input) => input.options[0].value,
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
              env: { ...process.env, ...isolatedEnv(home, config), OPENCODE_DISABLE_PROJECT_CONFIG: "0" },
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
        const saved = yield* Effect.promise(() => Bun.file(file).text())
        const validation = yield* Effect.promise(() => Bun.file(path.join(home, "validation.json")).json())
        if (scenario.error) {
          expect(output[0], output[1] + output[2]).not.toBe(0)
          expect(validation.error).toBe(scenario.error)
          expect(saved).toBe(before)
          return
        }
        expect(output[0], output[1] + output[2]).toBe(0)
        expect(validation).toEqual({})
        expect(parse(saved).mcp.fixture?.command).toEqual(scenario.expected)
        expect(parse(saved).mcp.untouched).toEqual({ enabled: false })
        expect(saved).toContain("// keep this comment")
      }),
    90_000,
  )
}
