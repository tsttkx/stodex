import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

for (const scenario of [
  "same-title",
  "revert-target",
  "renamed-revert",
  "revert-revert",
  "revert-before-base",
  "title-only-revert",
  "split-packages",
]) {
  test(`raw changelog retains the correct commits: ${scenario}`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "stodex-raw-changelog-"))
    try {
      const git = async (args: string[]) => {
        const child = Bun.spawn(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" })
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        if (code !== 0) throw new Error(`Fixture git ${args[0]} failed: ${stderr}`)
        return stdout.trim()
      }
      await git(["init", "-b", "dev"])
      await git(["config", "user.name", "Fixture"])
      await git(["config", "user.email", "fixture@example.invalid"])
      await git(["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "base"])
      await git(["tag", "base"])
      const history: Array<{ sha: string; login: string; message: string }> = []
      const record = async () => {
        const sha = await git(["rev-parse", "HEAD"])
        history.push({ sha, login: "fixture-contributor", message: await git(["log", "-1", "--format=%B"]) })
        return sha
      }
      const commit = async (file: string, message: string) => {
        await Bun.write(path.join(root, file), message)
        await git(["add", file])
        await git(["-c", "commit.gpgsign=false", "commit", "-m", message])
        return record()
      }
      const expected = new Map<string, string>()
      if (scenario === "split-packages") {
        for (const [pkg, area] of Object.entries({
          core: "core",
          schema: "core",
          protocol: "core",
          server: "core",
          llm: "core",
          codemode: "core",
          "workflow-engine": "core",
          "effect-sqlite-node": "core",
          "effect-drizzle-sqlite": "core",
          omp: "core",
          tui: "tui",
          ink: "tui",
          "session-ui": "tui",
          cli: "tui",
          ui: "app",
          client: "sdk",
          "sdk-next": "sdk",
          extensions: "extensions/vscode",
        }))
          expected.set(await commit(`packages/${pkg}/src/change.ts`, `fix(${pkg}): retain this change`), area)
        await commit("packages/web/src/unrelated.ts", "fix(web): unrelated website change")
      } else {
        const first = await commit("packages/opencode/src/first.ts", "fix: repeated title")
        const second = await commit("packages/opencode/src/second.ts", "fix: repeated title")
        expected.set(first, "core")
        expected.set(second, "core")
        if (scenario === "revert-before-base") {
          await git(["tag", "-f", "base", first])
          expected.delete(first)
          await git(["-c", "commit.gpgsign=false", "revert", "--no-edit", first])
          expected.set(await record(), "core")
        }
        if (scenario === "revert-target" || scenario === "revert-revert" || scenario === "renamed-revert") {
          await git(["-c", "commit.gpgsign=false", "revert", "--no-edit", second])
          if (scenario === "renamed-revert") {
            await git([
              "-c",
              "commit.gpgsign=false",
              "commit",
              "--amend",
              "-m",
              `fix: undo the second change\n\nThis reverts commit ${second}.`,
            ])
          }
          const undo = await record()
          expected.delete(second)
          if (scenario === "revert-revert") {
            await git(["-c", "commit.gpgsign=false", "revert", "--no-edit", undo])
            await record()
            expected.set(second, "core")
          }
        }
        if (scenario === "title-only-revert") {
          expected.set(await commit("packages/opencode/src/third.ts", 'Revert "fix: repeated title"'), "core")
        }
      }
      const file = path.resolve(import.meta.dir, "../../../script/raw-changelog.ts")
      const source = (await Bun.file(file).text()).replace(/\r\n/g, "\n")
      const end = source.indexOf("if (import.meta.main)")
      expect(end).toBeGreaterThan(0)
      const body = new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(
        source
          .slice(0, end)
          .replace(/^import .*\n/gm, "")
          .replaceAll("import.meta.url", "moduleUrl"),
      )
      // Use actual script functions and actual temporary Git history. The only remote
      // boundary returns fixture GitHub commit metadata and never launches gh.
      const shell = (strings: TemplateStringsArray, ...values: unknown[]) => {
        const command = strings.reduce(
          (text, part, index) => text + part + (index < values.length ? String(values[index]) : ""),
          "",
        )
        return {
          text: async () => {
            if (command.startsWith("gh api ")) return history.map((item) => JSON.stringify(item)).join("\n")
            if (command.startsWith("git ")) return git(command.trim().split(/\s+/).slice(1))
            throw new Error(`Unexpected command: ${command}`)
          },
        }
      }
      const load = new Function("$", "Bun", "moduleUrl", `return (async () => {${body}\nreturn { commits, format }})()`)
      const script = (await load(shell, Bun, pathToFileURL(file).href)) as {
        commits: (from: string, to: string) => Promise<Array<{ hash: string; message: string; areas: Set<string> }>>
        format: (from: string, to: string, commits: unknown[], thanks: string[]) => string
      }
      const changes = await script.commits("base", "HEAD")
      expect(changes.map((item) => item.hash.slice(0, 7)).sort()).toEqual(
        [...expected.keys()].map((hash) => hash.slice(0, 7)).sort(),
      )
      const formatted = script.format("base", "HEAD", changes, [])
      for (const [hash, area] of expected) {
        expect(changes.find((item) => hash.startsWith(item.hash))?.areas).toEqual(new Set([area]))
        expect(formatted).toContain(`\`${hash.slice(0, 7)}\``)
      }
    } finally {
      if (path.dirname(root) !== path.resolve(tmpdir()) || !path.basename(root).startsWith("stodex-raw-changelog-"))
        throw new Error(`Unexpected fixture path: ${root}`)
      await rm(root, { recursive: true, force: true })
    }
  }, 60_000)
}
