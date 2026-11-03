import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Exit, Layer } from "effect"
import { systemError } from "effect/PlatformError"
import { ChildProcess } from "effect/unstable/process"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { FSUtil } from "../src/fs-util"
import { Git } from "../src/git"
import { AppProcess } from "../src/process"
import { AbsolutePath, RelativePath } from "../src/schema"
import { tmpdir } from "./fixture/tmpdir"

// The control executes the original eight real Git commands, independently of
// the optimized writer. Compare Git's effective values, not a second parser.
const settings = [
  ["core.autocrlf", "false"], ["core.longpaths", "true"], ["core.symlinks", "true"],
  ["core.fsmonitor", "false"], ["feature.manyFiles", "true"], ["index.version", "4"],
  ["index.threads", "true"], ["core.untrackedCache", "true"],
]

async function fixture(template = "") {
  const root = await tmpdir()
  const worktree = AbsolutePath.make(path.join(root.path, "project with spaces"))
  const templates = path.join(root.path, "template")
  const storage = AbsolutePath.make(path.join(root.path, "snapshot"))
  const control = AbsolutePath.make(path.join(root.path, "control"))
  const env = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(root.path, "global") }
  await fs.mkdir(worktree)
  await fs.mkdir(templates)
  await fs.writeFile(env.GIT_CONFIG_GLOBAL, "")
  if (template) await fs.writeFile(path.join(templates, "config"), template)
  const run = async (args: string[]) => {
    const child = Bun.spawn(["git", ...args], { cwd: worktree, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" })
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    return { code, stdout, stderr }
  }
  const command = async (args: string[]) => {
    const result = await run(args)
    if (result.code) throw new Error(result.stderr)
    return result.stdout
  }
  await command(["init", "--template=" + templates])
  // Source config belongs to the user and is intentionally different.
  await command(["config", "core.autocrlf", "input"])
  await fs.mkdir(path.join(worktree, "scope"))
  await fs.writeFile(path.join(worktree, "scope", "tracked.txt"), "initial\n")
  await fs.writeFile(path.join(worktree, "outside.txt"), "outside\n")
  await command(["add", "."])
  const sourceConfig = await fs.readFile(path.join(worktree, ".git", "config"))
  const sourceIndex = await fs.readFile(path.join(worktree, ".git", "index"))
  const args = (directory: string, tail: string[]) => ["--git-dir", directory, "--work-tree", worktree, ...tail]
  await command(args(control, ["init", "--template=" + templates]))
  return { root, worktree, templates, storage, control, env, run, command, args, sourceConfig, sourceIndex,
    async [Symbol.asyncDispose]() { await root[Symbol.asyncDispose]() },
  }
}

type Fixture = Awaited<ReturnType<typeof fixture>>

function withGit<A, E>(input: Fixture, body: (git: Git.Interface, calls: string[][]) => Effect.Effect<A, E>, options: {
  fault?: "write" | "rename"
  afterInit?: () => Promise<void>
  afterRename?: () => Promise<void>
  beforeConfig?: () => Promise<void>
} = {}) {
  const calls: string[][] = []
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const proc = yield* AppProcess.Service.pipe(Effect.provide(AppNodeBuilder.build(AppProcess.node)))
    const filesystem = yield* FSUtil.Service.pipe(Effect.provide(AppNodeBuilder.build(FSUtil.node)))
    const failure = () => Effect.fail(systemError({ _tag: "PermissionDenied", module: "FileSystem", method: options.fault ?? "rename" }))
    return yield* Git.Service.pipe(Effect.flatMap(git => body(git, calls)), Effect.provide(AppNodeBuilder.build(Git.node, [
      [AppProcess.node, Layer.succeed(AppProcess.Service, AppProcess.Service.of({ ...proc,
        run: (command, runOptions) => Effect.gen(function* () {
          if (command._tag !== "StandardCommand") return yield* proc.run(command, runOptions)
          calls.push([...command.args])
          if (command.args.includes("config") && options.beforeConfig) yield* Effect.promise(options.beforeConfig)
          const result = yield* proc.run(ChildProcess.make(command.command,
            [...command.args, ...(command.args.at(-1) === "init" ? ["--template=" + input.templates] : [])],
            { ...command.options, env: { ...command.options.env, ...input.env } }), runOptions)
          if (command.args.at(-1) === "init" && result.exitCode === 0 && options.afterInit) yield* Effect.promise(options.afterInit)
          return result
        }),
      }))],
      [FSUtil.node, Layer.succeed(FSUtil.Service, FSUtil.Service.of({ ...filesystem,
        writeFileString: (file, content, writeOptions) => file === path.join(input.storage, "config.lock") && content && options.fault === "write"
          ? filesystem.writeFileString(file, "partial").pipe(Effect.andThen(failure()))
          : filesystem.writeFileString(file, content, writeOptions),
        rename: (from, to) => from === path.join(input.storage, "config.lock") && options.fault === "rename"
          ? failure() : filesystem.rename(from, to).pipe(Effect.tap(() =>
            from === path.join(input.storage, "config.lock") && options.afterRename ? Effect.promise(options.afterRename) : Effect.void)),
        copyFile: (from, to) => Effect.suspend(() => {
          if (to === path.join(input.storage, "index")) calls.push(["copy-index"])
          return filesystem.copyFile(from, to)
        }),
      }))],
    ])))
  })))
}

async function configureControl(input: Fixture) {
  for (const [key, value] of settings) await input.command(input.args(input.control, ["config", key, value]))
}

async function assertEquivalent(input: Fixture) {
  const values = async (directory: string) => (await input.command(input.args(directory, ["config", "--local", "--list", "--includes"]))).trim().split(/\r?\n/).sort()
  expect(await values(input.storage)).toEqual(await values(input.control))
  expect(await fs.readFile(path.join(input.worktree, ".git", "config"))).toEqual(input.sourceConfig)
  expect(await fs.readFile(path.join(input.worktree, ".git", "index"))).toEqual(input.sourceIndex)
  expect(await Bun.file(path.join(input.storage, "config.lock")).exists()).toBe(false)
}

describe("private snapshot Git configuration", () => {
  for (const [name, template, fast] of [
    ["default init", "", true],
    ["simple custom template", "# preserved comment\r\n[custom]\r\n\tanswer = forty two ; untouched\r\n[CORE]\r\n\tSymlinks = false\r\n\tLongpaths = false # retained\r\n[feature]\r\n\tmanyFiles = false\r\n[index]\r\n\tthreads = false\r\n", true],
    ["quoted value", '[custom]\n\tanswer = "forty two"\n', false],
    ["subsection", '[remote "custom"]\n\turl = https://example.invalid/repo\n', false],
    ["escaped continuation", '[custom]\n\tanswer = forty\\\n two\n', false],
    ["worktree configuration extension", '[extensions]\n\tworktreeConfig = true\n', false],
  ] as const) {
    test(`${name} preserves effective values and unknown keys`, async () => {
      await using input = await fixture(template)
      await configureControl(input)
      await withGit(input, (git, calls) => Effect.gen(function* () {
        yield* git.repo.create({ worktree: input.worktree, gitDirectory: input.storage })
        expect(calls.filter(args => args.includes("config"))).toHaveLength(fast ? 0 : 8)
      }))
      await assertEquivalent(input)
      if (name === "simple custom template") {
        const text = await fs.readFile(path.join(input.storage, "config"), "utf8")
        expect(text).toContain("answer = forty two ; untouched\r\n")
        expect(text).toContain("Longpaths = true # retained")
      }
    })
  }

  test("includes retain Git ordering and use the original config commands", async () => {
    await using input = await fixture()
    const included = path.join(input.root.path, "included").replaceAll("\\", "/")
    await fs.writeFile(included, "[core]\n\tlongpaths = false\n[custom]\n\tanswer = included\n")
    await fs.writeFile(path.join(input.templates, "config"), `[include]\n\tpath = ${included}\n`)
    await fs.rm(input.control, { recursive: true })
    await input.command(input.args(input.control, ["init", "--template=" + input.templates]))
    await configureControl(input)
    await withGit(input, (git, calls) => Effect.gen(function* () {
      yield* git.repo.create({ worktree: input.worktree, gitDirectory: input.storage })
      expect(calls.filter(args => args.includes("config"))).toHaveLength(8)
    }))
    await assertEquivalent(input)
  })

  test("duplicate owned keys preserve the original Git failure", async () => {
    await using input = await fixture()
    await fs.writeFile(path.join(input.templates, "config"), "[core]\n\tautocrlf = false\n\tautocrlf = input\n")
    await fs.rm(input.control, { recursive: true })
    await input.command(input.args(input.control, ["init", "--template=" + input.templates]))
    const before = await fs.readFile(path.join(input.control, "config"))
    const control = await input.run(input.args(input.control, ["config", "core.autocrlf", "false"]))
    expect(control.code).not.toBe(0)
    expect(control.stderr).toContain("multiple values")
    await withGit(input, (git, calls) => Effect.gen(function* () {
      const result = yield* git.repo.create({ worktree: input.worktree, gitDirectory: input.storage }).pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      expect(calls.filter(args => args.includes("config"))).toHaveLength(1)
    }))
    expect(await fs.readFile(path.join(input.storage, "config"))).toEqual(before)
    expect(await Bun.file(path.join(input.storage, "config.lock")).exists()).toBe(false)
  })

  test("another Git writer's config.lock is not overwritten or removed", async () => {
    await using input = await fixture()
    const lock = path.join(input.storage, "config.lock")
    await withGit(input, (git, calls) => Effect.gen(function* () {
      const result = yield* git.repo.create({ worktree: input.worktree, gitDirectory: input.storage }).pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      expect(calls.filter(args => args.includes("config"))).toHaveLength(1)
    }), { afterInit: () => fs.writeFile(lock, "other writer") })
    expect(await fs.readFile(lock, "utf8")).toBe("other writer")
    expect(await fs.readFile(path.join(input.storage, "config"))).toEqual(await fs.readFile(path.join(input.control, "config")))
  })

  test("a new lock created after publication belongs to the next Git writer", async () => {
    await using input = await fixture()
    const lock = path.join(input.storage, "config.lock")
    await withGit(input, (git, calls) => Effect.gen(function* () {
      yield* git.repo.create({ worktree: input.worktree, gitDirectory: input.storage })
      expect(calls.filter(args => args.includes("config"))).toHaveLength(0)
    }), { afterRename: () => fs.writeFile(lock, "next writer") })
    expect(await fs.readFile(lock, "utf8")).toBe("next writer")
  })

  for (const key of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"]) {
    test(`explicit ${key} delegates configuration to Git`, async () => {
      await using input = await fixture()
      await configureControl(input)
      const previous = process.env[key]
      process.env[key] = key === "GIT_CONFIG_COUNT" ? "0" : key === "GIT_CONFIG_PARAMETERS" ? "" : input.env.GIT_CONFIG_GLOBAL
      try {
        await withGit(input, (git, calls) => Effect.gen(function* () {
          yield* git.repo.create({ worktree: input.worktree, gitDirectory: input.storage })
          expect(calls.filter(args => args.includes("config"))).toHaveLength(8)
        }))
      } finally {
        if (previous === undefined) delete process.env[key]
        else process.env[key] = previous
      }
      await assertEquivalent(input)
    })
  }

  test("GIT_CONFIG preserves the explicitly selected write target", async () => {
    await using input = await fixture()
    const target = path.join(input.root.path, "explicit-config")
    const control = path.join(input.root.path, "explicit-control")
    await fs.writeFile(target, "[custom]\n\tanswer = retained\n")
    await fs.copyFile(target, control)
    for (const [key, value] of settings) await input.command(["config", "--file", control, key, value])
    const previous = process.env.GIT_CONFIG
    process.env.GIT_CONFIG = target
    try {
      await withGit(input, (git, calls) => Effect.gen(function* () {
        yield* git.repo.create({ worktree: input.worktree, gitDirectory: input.storage })
        expect(calls.filter(args => args.includes("config"))).toHaveLength(8)
      }))
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG
      else process.env.GIT_CONFIG = previous
    }
    expect(await fs.readFile(target)).toEqual(await fs.readFile(control))
    expect(await fs.readFile(path.join(input.storage, "config"))).toEqual(await fs.readFile(path.join(input.control, "config")))
  })

  for (const fault of ["write", "rename"] as const) {
    test(`${fault} failure keeps the original config intact and releases only its own lock`, async () => {
      await using input = await fixture("[custom]\n\tanswer = original\n")
      const before = await fs.readFile(path.join(input.control, "config"))
      await configureControl(input)
      const checked = { value: false }
      await withGit(input, (git, calls) => Effect.gen(function* () {
        yield* git.repo.create({ worktree: input.worktree, gitDirectory: input.storage })
        expect(calls.filter(args => args.includes("config"))).toHaveLength(8)
      }), { fault, beforeConfig: async () => {
        if (checked.value) return
        checked.value = true
        expect(await fs.readFile(path.join(input.storage, "config"))).toEqual(before)
        expect(await Bun.file(path.join(input.storage, "config.lock")).exists()).toBe(false)
      } })
      expect(checked.value).toBe(true)
      await assertEquivalent(input)
    })
  }

  test("concurrent creation copies the source index once and captures the same tree as the original configuration", async () => {
    await using input = await fixture()
    await configureControl(input)
    await fs.writeFile(path.join(input.control, "objects", "info", "alternates"), path.join(input.worktree, ".git", "objects").replaceAll("\\", "/") + "\n")
    await fs.copyFile(path.join(input.worktree, ".git", "index"), path.join(input.control, "index"))
    await fs.writeFile(path.join(input.worktree, "scope", "tracked.txt"), "changed\n")
    await fs.writeFile(path.join(input.worktree, "scope", "new.txt"), "new\n")
    await withGit(input, (git, calls) => Effect.gen(function* () {
      const source = yield* git.repo.discover(input.worktree)
      if (!source) throw new Error("Missing fixture repository")
      const repositories = yield* Effect.all(Array.from({ length: 8 }, () => git.repo.create({ worktree: input.worktree, gitDirectory: input.storage, seed: source })), { concurrency: "unbounded" })
      expect(calls.filter(args => args.at(-1) === "init")).toHaveLength(1)
      expect(calls.filter(args => args.includes("config"))).toHaveLength(0)
      expect(calls.filter(args => args[0] === "copy-index")).toHaveLength(1)
      expect(yield* Effect.promise(() => fs.readFile(path.join(input.storage, "index")))).toEqual(input.sourceIndex)
      const control = new Git.Repository({ worktree: input.worktree, gitDirectory: input.control, commonDirectory: input.control })
      const actual = yield* git.tree.capture({ repository: repositories[0], scopes: [RelativePath.make("scope")] })
      const expected = yield* git.tree.capture({ repository: control, scopes: [RelativePath.make("scope")] })
      expect(actual).toBe(expected)
      yield* git.tree.restore({ repository: repositories[0], files: new Map([[RelativePath.make("scope/tracked.txt"), actual]]) })
      expect(yield* Effect.promise(() => fs.readFile(path.join(input.worktree, "scope", "tracked.txt"), "utf8"))).toBe("changed\n")
    }))
    await assertEquivalent(input)
  })
})
