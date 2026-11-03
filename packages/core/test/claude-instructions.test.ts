import { describe, expect } from "bun:test"
import { Effect } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { ClaudeInstructions } from "@stodex-ai/core/claude-instructions"
import { Config } from "@stodex-ai/core/config"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { Global } from "@stodex-ai/core/global"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(LayerNode.compile(FSUtil.node))

const config = (info: Config.Info = new Config.Info({})) =>
  Config.Service.of({
    entries: () => Effect.succeed([new Config.Document({ type: "document", info })]),
  })

const context = (input: { directory: string; project: string; home: string; config?: Config.Interface }) => ({
  config: input.config ?? config(),
  global: Global.make({ home: input.home, config: path.join(input.home, ".config", "stodex") }),
  location: location(
    { directory: AbsolutePath.make(input.directory) },
    { projectDirectory: AbsolutePath.make(input.project) },
  ),
})

const requireFiles = <A>(value: ReadonlyArray<A> | symbol) => {
  if (!Array.isArray(value)) throw new Error("Expected Claude instruction discovery to be available")
  return value as ReadonlyArray<A>
}

describe("ClaudeInstructions", () => {
  it.live("probes ambient roots concurrently without retaining missing files across discoveries", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const filesystem = yield* FSUtil.Service
          const project = path.join(tmp.path, "project")
          yield* Effect.promise(() => fs.mkdir(project, { recursive: true }))
          let pending = 0
          let peak = 0
          const input = {
            fs: {
              ...filesystem,
              exists: (filename: string) =>
                Effect.gen(function* () {
                  pending++
                  peak = Math.max(peak, pending)
                  return yield* filesystem.exists(filename)
                }).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      pending--
                    }),
                  ),
                ),
            },
            ...context({ directory: project, project, home: path.join(tmp.path, "home") }),
          }
          expect(
            requireFiles(yield* ClaudeInstructions.discover(input)).filter((file) => file.path.startsWith(project)),
          ).toEqual([])
          expect(peak).toBeGreaterThan(1)
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(project, ".stodex", "rules"), { recursive: true })
            await fs.writeFile(path.join(project, "CLAUDE.md"), "Root instructions @shared.md")
            await fs.writeFile(path.join(project, "shared.md"), "Included instructions")
            await fs.writeFile(path.join(project, ".stodex", "rules", "general.md"), "New rules")
            await fs.writeFile(path.join(project, "CLAUDE.local.md"), "Local instructions")
          })
          expect(
            requireFiles(yield* ClaudeInstructions.discover(input))
              .filter((file) => file.path.startsWith(project))
              .map((file) => file.content),
          ).toEqual(["Root instructions @shared.md", "Included instructions", "New rules", "Local instructions"])
          yield* Effect.promise(() => fs.rm(path.join(project, "CLAUDE.md")))
          expect(
            requireFiles(yield* ClaudeInstructions.discover(input))
              .filter((file) => file.path.startsWith(project))
              .map((file) => file.content),
          ).toEqual(["New rules", "Local instructions"])
        }),
      ),
    ),
  )

  for (const scenario of ["exact limit", "deep groups"] as const) {
    it.live(`handles brace expansion at ${scenario} without dropping plain patterns`, () =>
      Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
      ).pipe(
        Effect.flatMap((tmp) =>
          Effect.gen(function* () {
            const filesystem = yield* FSUtil.Service
            const project = path.join(tmp.path, "project")
            const rule = path.join(project, ".stodex", "rules", "boundary.md")
            const pattern =
              scenario === "exact limit"
                ? `{${Array.from({ length: 1_000 }, (_, index) => index).join(",")}}.ts`
                : `${"{a}".repeat(12_000)}.ts`
            yield* Effect.promise(async () => {
              await fs.mkdir(path.dirname(rule), { recursive: true })
              await fs.writeFile(
                rule,
                `---\npaths: ${JSON.stringify([pattern, "other/{c,d}.ts", "*.ts"])}\n---\nBoundary rules`,
              )
              await fs.writeFile(path.join(project, "main.ts"), "export {}")
            })
            const files = requireFiles(
              yield* ClaudeInstructions.discoverNested({
                fs: filesystem,
                ...context({ directory: project, project, home: path.join(tmp.path, "home") }),
                target: path.join(project, "main.ts"),
                loaded: new Set(),
              }),
            )
            expect(files).toHaveLength(1)
            expect(files[0]?.globs?.length).toBe(scenario === "exact limit" ? 1_002 : 4)
            expect(files[0]?.globs?.at(-1)).toBe("*.ts")
            if (scenario === "exact limit") {
              expect(files[0]?.globs?.slice(-3)).toEqual(["999.ts", "other/{c,d}.ts", "*.ts"])
              return
            }
            expect(files[0]?.globs?.[0]?.length).toBe(12_003)
            expect(files[0]?.globs?.slice(-3)).toEqual(["other/c.ts", "other/d.ts", "*.ts"])
          }),
        ),
      ),
    )
  }

  it.live("imports Unicode paths and matches in-project names beginning with two dots", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const filesystem = yield* FSUtil.Service
          const project = path.join(tmp.path, "project")
          const rule = path.join(project, ".stodex", "rules", "typescript.md")
          yield* Effect.promise(async () => {
            await fs.mkdir(path.dirname(rule), { recursive: true })
            await fs.writeFile(path.join(project, "CLAUDE.md"), "Read @指南.md")
            await fs.writeFile(path.join(project, "指南.md"), "Unicode instructions")
            await fs.writeFile(rule, "---\npaths: '*.ts'\n---\nTypeScript instructions")
            await fs.writeFile(path.join(project, "..config.ts"), "export {}")
          })
          const input = {
            fs: filesystem,
            ...context({ directory: project, project, home: path.join(tmp.path, "home") }),
          }
          const discovered = requireFiles(yield* ClaudeInstructions.discover(input))
          expect(discovered.map((file) => file.content)).toContain("Unicode instructions")
          const nested = requireFiles(
            yield* ClaudeInstructions.discoverNested({
              ...input,
              target: path.join(project, "..config.ts"),
              loaded: new Set(discovered.map((file) => file.path)),
            }),
          )
          expect(nested.map((file) => String(file.path))).toEqual([rule])
        }),
      ),
    ),
  )

  it.live("bounds brace expansion across the full rule paths list", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const filesystem = yield* FSUtil.Service
          const project = path.join(tmp.path, "project")
          const rule = path.join(project, ".stodex", "rules", "bounded.md")
          const second = `second/${"{a,b}".repeat(9)}.ts`
          yield* Effect.promise(async () => {
            await fs.mkdir(path.dirname(rule), { recursive: true })
            await fs.writeFile(
              rule,
              `---\npaths: ${JSON.stringify([
                `first/${"{a,b}".repeat(9)}.ts`,
                second,
                "last/{c,d}.ts",
                "*.ts",
              ])}\n---\nBounded rules`,
            )
            await fs.writeFile(path.join(project, "main.ts"), "export {}")
          })
          const files = requireFiles(
            yield* ClaudeInstructions.discoverNested({
              fs: filesystem,
              ...context({ directory: project, project, home: path.join(tmp.path, "home") }),
              target: path.join(project, "main.ts"),
              loaded: new Set(),
            }),
          )
          expect(files).toHaveLength(1)
          expect(files[0]?.globs).toHaveLength(516)
          expect(files[0]?.globs?.slice(-4)).toEqual([second, "last/c.ts", "last/d.ts", "*.ts"])
        }),
      ),
    ),
  )

  it.live("bounds brace expansion by UTF-8 bytes and preserves other valid patterns", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const filesystem = yield* FSUtil.Service
          const project = path.join(tmp.path, "project")
          const rule = path.join(project, ".stodex", "rules", "bytes.md")
          const oversized = `${"界".repeat(3000)}{${Array.from({ length: 500 }, (_, index) => index).join(",")}}.ts`
          yield* Effect.promise(async () => {
            await fs.mkdir(path.dirname(rule), { recursive: true })
            await fs.writeFile(rule, `---\npaths: ${JSON.stringify([oversized, "*.ts"])}\n---\nBounded bytes`)
            await fs.writeFile(path.join(project, "main.ts"), "export {}")
          })
          const files = requireFiles(
            yield* ClaudeInstructions.discoverNested({
              fs: filesystem,
              ...context({ directory: project, project, home: path.join(tmp.path, "home") }),
              target: path.join(project, "main.ts"),
              loaded: new Set(),
            }),
          )
          expect(files).toHaveLength(1)
          expect(files[0]?.globs?.length).toBe(2)
          expect(files[0]?.globs?.[0] === oversized).toBe(true)
        }),
      ),
    ),
  )

  it.live("loads User, Project, and Local instructions from project root to CWD in Claude source order", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const filesystem = yield* FSUtil.Service
          const home = path.join(tmp.path, "home")
          const project = path.join(tmp.path, "project")
          const directory = path.join(project, "packages", "core")
          const user = path.join(home, ".config", "stodex", "CLAUDE.md")
          const userRule = path.join(home, ".config", "stodex", "rules", "user.md")
          const projectFile = path.join(project, "CLAUDE.md")
          const projectDot = path.join(project, ".stodex", "CLAUDE.md")
          const projectRule = path.join(project, ".stodex", "rules", "project.md")
          const projectLocal = path.join(project, "CLAUDE.local.md")
          const packageFile = path.join(directory, "CLAUDE.md")
          const packageDot = path.join(directory, ".stodex", "CLAUDE.md")
          const packageRule = path.join(directory, ".stodex", "rules", "package.md")
          const packageLocal = path.join(directory, "CLAUDE.local.md")
          yield* Effect.promise(async () => {
            await Promise.all([
              fs.mkdir(path.dirname(userRule), { recursive: true }),
              fs.mkdir(path.dirname(projectRule), { recursive: true }),
              fs.mkdir(path.dirname(packageRule), { recursive: true }),
            ])
            await Promise.all([
              fs.writeFile(user, "user"),
              fs.writeFile(userRule, "user rule"),
              fs.writeFile(projectFile, "project"),
              fs.writeFile(projectDot, "project dot"),
              fs.writeFile(projectRule, "project rule"),
              fs.writeFile(
                path.join(project, ".stodex", "rules", "conditional.md"),
                "---\npaths: src/**\n---\nconditional",
              ),
              fs.writeFile(projectLocal, "project local"),
              fs.writeFile(packageFile, "package"),
              fs.writeFile(packageDot, "package dot"),
              fs.writeFile(packageRule, "package rule"),
              fs.writeFile(packageLocal, "package local"),
            ])
          })

          const files = requireFiles(
            yield* ClaudeInstructions.discover({
              fs: filesystem,
              ...context({ directory, project, home }),
            }),
          )
          expect(files.map((file) => [String(file.path), file.scope, file.content])).toEqual([
            [user, "User", "user"],
            [userRule, "User", "user rule"],
            [projectFile, "Project", "project"],
            [projectDot, "Project", "project dot"],
            [projectRule, "Project", "project rule"],
            [projectLocal, "Local", "project local"],
            [packageFile, "Project", "package"],
            [packageDot, "Project", "package dot"],
            [packageRule, "Project", "package rule"],
            [packageLocal, "Local", "package local"],
          ])
          expect(ClaudeInstructions.render(files)).toContain(
            `Contents of ${projectFile} (project instructions, checked into the codebase):\n\nproject`,
          )
          expect(ClaudeInstructions.render(files)).toContain(
            `Contents of ${projectLocal} (user's private project instructions, not checked in):\n\nproject local`,
          )
        }),
      ),
    ),
  )

  it.live("processes Markdown-aware includes parent-first with cycle and depth protection", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const filesystem = yield* FSUtil.Service
          const project = path.join(tmp.path, "project")
          const root = path.join(project, "CLAUDE.md")
          const files = ["a.md", "b.md", "c.md", "d.md", "e.md", "residual.md", "plain.md"].map((name) =>
            path.join(project, name),
          )
          yield* Effect.promise(async () => {
            await fs.mkdir(project, { recursive: true })
            await Promise.all([
              fs.writeFile(
                root,
                [
                  "root",
                  "@./a.md",
                  "`@./inline.md`",
                  "```text",
                  "@./fenced.md",
                  "```",
                  "<!-- @./comment.md -->",
                  "<!-- note --> @./residual.md",
                  "@./plain.md",
                ].join("\n"),
              ),
              fs.writeFile(files[0], "a\n@./b.md\n@./CLAUDE.md"),
              fs.writeFile(files[1], "b\n@./c.md"),
              fs.writeFile(files[2], "c\n@./d.md"),
              fs.writeFile(files[3], "d\n@./e.md"),
              fs.writeFile(files[4], "too deep"),
              fs.writeFile(files[5], "residual"),
              fs.writeFile(files[6], "first\r\nsecond\r\n"),
            ])
          })

          const discovered = requireFiles(
            yield* ClaudeInstructions.discover({
              fs: filesystem,
              ...context({ directory: project, project, home: path.join(tmp.path, "home") }),
            }),
          )
          expect(discovered.map((file) => String(file.path))).toEqual([root, ...files.slice(0, 4), files[5], files[6]])
          expect(discovered.at(-1)?.content).toBe("first\r\nsecond\r\n")
          expect(discovered[0]?.content).not.toContain("@./comment.md")
          expect(discovered[0]?.content).toContain("`@./inline.md`")
          expect(discovered[0]?.content).toContain("@./fenced.md")
        }),
      ),
    ),
  )

  it.live("requires approval for external project includes and applies Claude excludes", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const filesystem = yield* FSUtil.Service
          const project = path.join(tmp.path, "project")
          const root = path.join(project, "CLAUDE.md")
          const outside = path.join(tmp.path, "outside.md")
          const current = { info: new Config.Info({}) }
          const configured = Config.Service.of({
            entries: () => Effect.succeed([new Config.Document({ type: "document", info: current.info })]),
          })
          yield* Effect.promise(async () => {
            await fs.mkdir(project, { recursive: true })
            await Promise.all([fs.writeFile(root, "root\n@../outside.md"), fs.writeFile(outside, "outside")])
          })
          const input = {
            fs: filesystem,
            ...context({ directory: project, project, home: path.join(tmp.path, "home"), config: configured }),
          }

          expect(requireFiles(yield* ClaudeInstructions.discover(input)).map((file) => String(file.path))).toEqual([
            root,
          ])
          current.info = new Config.Info({ claudeMdExternalIncludesApproved: true })
          expect(requireFiles(yield* ClaudeInstructions.discover(input)).map((file) => String(file.path))).toEqual([
            root,
            outside,
          ])
          current.info = new Config.Info({
            claudeMdExternalIncludesApproved: true,
            claudeMdExcludes: ["**/outside.md"],
          })
          expect(requireFiles(yield* ClaudeInstructions.discover(input)).map((file) => String(file.path))).toEqual([
            root,
          ])
        }),
      ),
    ),
  )

  it.live("loads nested Claude files and matching conditional rules in the three source phases", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const filesystem = yield* FSUtil.Service
          const home = path.join(tmp.path, "home")
          const project = path.join(tmp.path, "project")
          const directory = path.join(project, "src")
          const feature = path.join(directory, "feature")
          const deep = path.join(feature, "deep")
          const target = path.join(deep, "index.ts")
          const userRule = path.join(home, ".config", "stodex", "rules", "typescript.md")
          const featureFile = path.join(feature, "CLAUDE.md")
          const featureLocal = path.join(feature, "CLAUDE.local.md")
          const featureRule = path.join(feature, ".stodex", "rules", "unconditional.md")
          const featureConditional = path.join(feature, ".stodex", "rules", "conditional.md")
          const deepFile = path.join(deep, "CLAUDE.md")
          const deepRule = path.join(deep, ".stodex", "rules", "unconditional.md")
          const deepConditional = path.join(deep, ".stodex", "rules", "conditional.md")
          const rootConditional = path.join(project, ".stodex", "rules", "conditional.md")
          const cwdConditional = path.join(directory, ".stodex", "rules", "conditional.md")
          yield* Effect.promise(async () => {
            await Promise.all([
              fs.mkdir(path.dirname(userRule), { recursive: true }),
              fs.mkdir(path.dirname(featureRule), { recursive: true }),
              fs.mkdir(path.dirname(deepRule), { recursive: true }),
              fs.mkdir(path.dirname(rootConditional), { recursive: true }),
              fs.mkdir(path.dirname(cwdConditional), { recursive: true }),
            ])
            await Promise.all([
              fs.writeFile(userRule, "---\npaths: feature/**/*.ts\n---\nuser conditional"),
              fs.writeFile(featureFile, "feature"),
              fs.writeFile(featureLocal, "feature local"),
              fs.writeFile(featureRule, "feature rule"),
              fs.writeFile(featureConditional, "---\npaths: deep/**/*.{ts,tsx}\n---\nfeature conditional"),
              fs.writeFile(path.join(feature, ".stodex", "rules", "other.md"), "---\npaths: test/**\n---\nother"),
              fs.writeFile(deepFile, "deep"),
              fs.writeFile(deepRule, "deep rule"),
              fs.writeFile(deepConditional, "---\npaths: '*.ts'\n---\ndeep conditional"),
              fs.writeFile(rootConditional, "---\npaths: src/**/*.ts\n---\nroot conditional"),
              fs.writeFile(cwdConditional, "---\npaths: feature/**/*.ts\n---\ncwd conditional"),
              fs.writeFile(target, "export {}"),
            ])
          })

          const discovered = requireFiles(
            yield* ClaudeInstructions.discoverNested({
              fs: filesystem,
              ...context({ directory, project, home }),
              target,
              loaded: new Set(),
            }),
          )
          expect(discovered.map((file) => String(file.path))).toEqual([
            userRule,
            featureFile,
            featureLocal,
            featureRule,
            featureConditional,
            deepFile,
            deepRule,
            deepConditional,
            rootConditional,
            cwdConditional,
          ])
          expect(discovered.filter((file) => file.globs).map((file) => file.globs)).toEqual([
            ["feature/**/*.ts"],
            ["deep/**/*.ts", "deep/**/*.tsx"],
            ["*.ts"],
            ["src/**/*.ts"],
            ["feature/**/*.ts"],
          ])
        }),
      ),
    ),
  )
})
