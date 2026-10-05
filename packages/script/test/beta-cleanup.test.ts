import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

for (const scenario of ["dirty", "stage-failure", "commit-failure", "clean"] as const) {
  test(`beta release command lifecycle: ${scenario}`, async () => {
    const source = (await Bun.file(path.resolve(import.meta.dir, "../../../script/beta.ts")).text()).replace(
      /\r\n/g,
      "\n",
    )
    const end = source.indexOf("\nmain().catch(")
    expect(end).toBeGreaterThan(0)
    const commands: string[] = []
    const state = { merging: false, staged: false, committed: false }
    // Execute the script's actual functions with an inert command boundary. No git,
    // gh, model, build, install, filesystem cleanup or publication can run here.
    const shell = (strings: TemplateStringsArray, ...values: unknown[]) => {
      const command = strings.reduce(
        (text, part, index) => text + part + (index < values.length ? String(values[index]) : ""),
        "",
      )
      commands.push(command)
      const result = Promise.resolve().then(() => {
        if (command === "git status --porcelain")
          return scenario === "dirty" ? " M user-file.ts\n?? user-notes.txt\n" : ""
        if (command.startsWith("gh pr list"))
          return JSON.stringify(
            [1, 2].map((number) => ({ number, title: `Fixture ${number}`, author: { login: "fixture" }, labels: [] })),
          )
        if (command.startsWith("git merge --no-commit")) {
          if (state.merging) throw new Error("Previous merge was not concluded")
          state.merging = true
        }
        if (command === "git merge --abort") state.merging = false
        if (command === "git add -A" && scenario === "stage-failure" && !state.staged) {
          state.staged = true
          throw new Error("fixture staging failure")
        }
        if (command.startsWith("git commit -m")) {
          if (scenario === "commit-failure" && !state.committed) {
            state.committed = true
            throw new Error("fixture commit failure")
          }
          state.merging = false
        }
        if (command === "git rev-parse -q --verify MERGE_HEAD") return "fixture-merge"
        if (command === "git rev-parse beta^{tree}") return "fixture-tree"
        if (command === "git rev-parse refs/remotes/origin/beta") return "expected-remote-head"
        if (command === "git log origin/dev..origin/beta --format=%T") return "different-tree"
        return ""
      })
      return Object.assign(result, { text: () => result, cwd: () => result })
    }
    const body = new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(
      source.slice(0, end).replace(/^import .*\n/gm, ""),
    )
    const run = new Function("$", "fs", body + "\nreturn main()")
    const error = await run(shell, {
      rm: () => {
        throw new Error("Unexpected filesystem operation")
      },
    }).then(
      () => undefined,
      (error: unknown) => error,
    )
    if (scenario === "dirty") {
      expect(error).toBeInstanceOf(Error)
      expect(commands).toEqual(["git status --porcelain"])
      return
    }
    if (scenario === "clean") {
      expect(error).toBeUndefined()
      expect(commands.at(-1)).toBe(
        "git push origin beta --force-with-lease=refs/heads/beta:expected-remote-head --no-verify",
      )
      return
    }
    expect(error).toBeInstanceOf(Error)
    const next = commands.indexOf("git merge --no-commit --no-ff pr/2")
    expect(next).toBeGreaterThan(0)
    expect(commands.slice(0, next)).toContain("git merge --abort")
    expect(commands).toContain("git commit -m Apply PR #2: Fixture 2")
    expect(state.merging).toBe(false)
    expect(commands.some((command) => command.startsWith("git push"))).toBe(false)
  })
}

test("beta publication rejects a remote update even after a background fetch", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "stodex-beta-lease-"))
  try {
    const work = path.join(root, "work")
    const remote = path.join(root, "remote.git")
    const other = path.join(root, "other")
    await mkdir(work)
    const git = async (cwd: string, args: string[], success = true) => {
      const child = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      if (success) expect(code, stderr).toBe(0)
      return { code, stdout: stdout.trim(), stderr }
    }
    await git(root, ["init", "--bare", remote])
    await git(work, ["init", "-b", "beta"])
    await git(work, ["config", "user.name", "Fixture"])
    await git(work, ["config", "user.email", "fixture@example.invalid"])
    await Bun.write(path.join(work, "file.txt"), "original")
    await git(work, ["add", "file.txt"])
    await git(work, ["-c", "commit.gpgsign=false", "commit", "-m", "original"])
    await git(work, ["remote", "add", "origin", remote])
    await git(work, ["push", "-u", "origin", "beta"])
    const expected = (await git(work, ["rev-parse", "HEAD"])).stdout
    await git(root, ["clone", "--branch", "beta", remote, other])
    await git(other, ["config", "user.name", "Fixture"])
    await git(other, ["config", "user.email", "fixture@example.invalid"])
    await Bun.write(path.join(other, "file.txt"), "concurrent remote work")
    await git(other, ["add", "file.txt"])
    await git(other, ["-c", "commit.gpgsign=false", "commit", "-m", "concurrent"])
    await git(other, ["push", "origin", "beta"])
    const concurrent = (await git(other, ["rev-parse", "HEAD"])).stdout
    await Bun.write(path.join(work, "file.txt"), "validated beta candidate")
    await git(work, ["add", "file.txt"])
    await git(work, ["-c", "commit.gpgsign=false", "commit", "-m", "candidate"])
    await git(work, ["fetch", "origin"])
    const source = await Bun.file(path.resolve(import.meta.dir, "../../../script/beta.ts")).text()
    const command = source.match(/await \$`(git push origin beta [^`]+)`/)?.[1]
    expect(command).toBeString()
    const result = await git(work, command!.replace("${remoteHead}", expected).split(" ").slice(1), false)
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain("stale info")
    expect((await git(root, ["--git-dir", remote, "rev-parse", "refs/heads/beta"])).stdout).toBe(concurrent)
  } finally {
    if (path.dirname(root) !== path.resolve(tmpdir()) || !path.basename(root).startsWith("stodex-beta-lease-"))
      throw new Error(`Unexpected fixture path: ${root}`)
    await rm(root, { recursive: true, force: true })
  }
}, 30000)
