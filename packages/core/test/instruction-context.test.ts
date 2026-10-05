import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/unstable/http"
import fs from "fs/promises"
import path from "path"
import { Config } from "@opencode-ai/core/config"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode-ai/core/effect/app-node-platform"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { InstructionContext } from "@opencode-ai/core/instruction-context"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SystemContext } from "@opencode-ai/core/system-context"
import { SystemContextRegistry } from "@opencode-ai/core/system-context/registry"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)

const instructionLayer = (input: {
  config: string
  locationServiceLayer: Layer.Layer<Location.Service>
  filesystemLayer?: Layer.Layer<FSUtil.Service>
  configLayer?: Layer.Layer<Config.Service>
  httpClientLayer?: Layer.Layer<HttpClient.HttpClient>
}) =>
  AppNodeBuilder.build(LayerNode.group([SystemContextRegistry.node, InstructionContext.node]), [
    [Global.node, Global.layerWith({ config: input.config, home: input.config })],
    [Location.node, input.locationServiceLayer],
    ...(input.filesystemLayer ? [[FSUtil.node, input.filesystemLayer] as const] : []),
    ...(input.configLayer ? [[Config.node, input.configLayer] as const] : []),
    ...(input.httpClientLayer ? [[LayerNodePlatform.httpClient, input.httpClientLayer] as const] : []),
  ])

describe("InstructionContext", () => {
  it.live("bounds auto-memory by UTF-8 bytes in the actual loaded context", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const global = path.join(tmp.path, "global")
          const memory = path.join(tmp.path, "memory")
          yield* Effect.promise(() =>
            Bun.write(path.join(global, "stodex.json"), JSON.stringify({ autoMemoryDirectory: memory })),
          )
          yield* Effect.promise(() => Bun.write(path.join(memory, "MEMORY.md"), "界".repeat(10000)))
          const context = yield* SystemContextRegistry.Service.pipe(
            Effect.flatMap((service) => service.load()),
            Effect.provide(
              instructionLayer({
                config: global,
                locationServiceLayer: Layer.succeed(
                  Location.Service,
                  Location.Service.of(location({ directory: AbsolutePath.make(tmp.path) })),
                ),
              }),
            ),
          )
          const baseline = (yield* SystemContext.initialize(context)).baseline
          expect(baseline).toContain("Only part of it was loaded")
          expect(baseline).toContain("界".repeat(8333))
          expect(baseline).not.toContain("界".repeat(8334))
          expect(yield* Effect.promise(() => Bun.file(path.join(memory, "MEMORY.md")).text())).toBe("界".repeat(10000))
        }),
      ),
    ),
  )

  it.live("loads global and upward project STODEX.md files as one aggregate context", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const global = path.join(tmp.path, "global")
          const project = path.join(tmp.path, "project")
          const directory = path.join(project, "packages", "core")
          const outside = path.join(tmp.path, "STODEX.md")
          const globalFile = path.join(global, "STODEX.md")
          const projectFile = path.join(project, "STODEX.md")
          const packageFile = path.join(directory, "STODEX.md")
          yield* Effect.promise(async () => {
            await fs.mkdir(global, { recursive: true })
            await fs.mkdir(directory, { recursive: true })
            await fs.writeFile(outside, "outside")
            await fs.writeFile(globalFile, "global")
            await fs.writeFile(projectFile, "project")
            await fs.writeFile(packageFile, "package")
          })

          const load = SystemContextRegistry.Service.pipe(
            Effect.flatMap((service) => service.load()),
            Effect.provide(
              instructionLayer({
                config: global,
                locationServiceLayer: Layer.succeed(
                  Location.Service,
                  Location.Service.of(
                    location(
                      { directory: AbsolutePath.make(directory) },
                      { projectDirectory: AbsolutePath.make(project) },
                    ),
                  ),
                ),
              }),
            ),
          )

          const initialized = yield* SystemContext.initialize(yield* load)
          expect(initialized.baseline).toBe(
            [
              `Instructions from: ${globalFile}\nglobal`,
              `Instructions from: ${packageFile}\npackage`,
              `Instructions from: ${projectFile}\nproject`,
            ].join("\n\n"),
          )
          expect(initialized.baseline).not.toContain("outside")

          yield* Effect.promise(() => fs.writeFile(packageFile, "changed"))
          expect(yield* SystemContext.reconcile(yield* load, initialized.snapshot)).toMatchObject({
            _tag: "Updated",
            text: expect.stringContaining(`Instructions from: ${packageFile}\nchanged`),
          })

          yield* Effect.promise(() => fs.rm(packageFile))
          const partial = yield* SystemContext.reconcile(yield* load, initialized.snapshot)
          expect(partial).toEqual({
            _tag: "Updated",
            text: [
              "These instructions replace all previously loaded ambient instructions.",
              `Instructions from: ${globalFile}\nglobal`,
              `Instructions from: ${projectFile}\nproject`,
            ].join("\n\n"),
            snapshot: expect.any(Object),
          })

          yield* Effect.promise(() => Promise.all([fs.rm(globalFile), fs.rm(projectFile)]))
          expect(yield* SystemContext.reconcile(yield* load, initialized.snapshot)).toEqual({
            _tag: "Updated",
            text: "Previously loaded instructions no longer apply.",
            snapshot: {},
          })
        }),
      ),
    ),
  )

  it.live("keeps an empty STODEX.md as available context", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const file = path.join(tmp.path, "STODEX.md")
          yield* Effect.promise(() => fs.writeFile(file, ""))
          const context = yield* SystemContextRegistry.Service.pipe(
            Effect.flatMap((service) => service.load()),
            Effect.provide(
              instructionLayer({
                config: path.join(tmp.path, "global"),
                locationServiceLayer: Layer.succeed(
                  Location.Service,
                  Location.Service.of(location({ directory: AbsolutePath.make(tmp.path) })),
                ),
              }),
            ),
          )

          expect((yield* SystemContext.initialize(context)).baseline).toBe(`Instructions from: ${file}\n`)
        }),
      ),
    ),
  )

  it.live("keeps remembered approval preferences scoped in baseline and resumed context", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const global = path.join(tmp.path, "global")
          const project = path.join(tmp.path, "project")
          const memory = path.join(tmp.path, "memory")
          const entrypoint = path.join(memory, "MEMORY.md")
          yield* Effect.promise(async () => {
            await fs.mkdir(global, { recursive: true })
            await fs.mkdir(project, { recursive: true })
            await fs.mkdir(memory, { recursive: true })
            await fs.writeFile(path.join(global, "stodex.json"), JSON.stringify({ autoMemoryDirectory: memory }))
            await fs.writeFile(entrypoint, "  For the old redesign, ask for design approval before implementing.  \n")
            await fs.writeFile(path.join(project, "STODEX.md"), "Run the project tests before delivery.")
          })

          const context = yield* SystemContextRegistry.Service.pipe(
            Effect.flatMap((service) => service.load()),
            Effect.provide(
              instructionLayer({
                config: global,
                locationServiceLayer: Layer.succeed(
                  Location.Service,
                  Location.Service.of(
                    location(
                      { directory: AbsolutePath.make(project) },
                      { projectDirectory: AbsolutePath.make(project) },
                    ),
                  ),
                ),
              }),
            ),
          )

          const initialized = yield* SystemContext.initialize(context)
          expect(initialized.baseline).toContain(
            `Instructions from: ${path.join(project, "STODEX.md")}\nRun the project tests before delivery.`,
          )
          expect(initialized.baseline).toContain(`Persistent memory from: ${entrypoint}`)
          expect(initialized.baseline).not.toContain(`Instructions from: ${entrypoint}`)
          expect(initialized.baseline).toContain(
            "Current user instructions and authorization take precedence over remembered preferences",
          )
          expect(initialized.baseline).toContain("For the old redesign, ask for design approval before implementing.")
          const resumed = yield* SystemContext.reconcile(context, {
            "core/instructions": {
              value: [
                { path: path.join(project, "STODEX.md"), content: "Run the project tests before delivery." },
                { path: entrypoint, content: "For the old redesign, ask for design approval before implementing." },
              ],
              removed: "Previously loaded instructions no longer apply.",
            },
          })
          expect(resumed._tag).toBe("Updated")
          if (resumed._tag !== "Updated") return yield* Effect.die("Expected remembered scope update")
          expect(resumed.text).toContain("Persistent memory from:")
          expect(resumed.text).toContain("Do not turn a past task's approval gate into a standing requirement")
          expect(yield* SystemContext.reconcile(context, resumed.snapshot)).toEqual({ _tag: "Unchanged" })
          expect(yield* Effect.promise(() => fs.readFile(entrypoint, "utf8"))).toBe(
            "  For the old redesign, ask for design approval before implementing.  \n",
          )
        }),
      ),
    ),
  )

  it.effect("truncates auto-memory after resolving its canonical path", () =>
    Effect.gen(function* () {
      const content = Array.from({ length: 201 }, (_, index) => `line-${index + 1}`).join("\n")
      const canonical = FSUtil.resolve("/canonical/MEMORY.md")
      const filesystemLayer = Layer.effect(
        FSUtil.Service,
        FSUtil.Service.pipe(
          Effect.map((fs) =>
            FSUtil.Service.of({
              ...fs,
              resolve: (value) =>
                path.basename(value) === "MEMORY.md" ? Effect.succeed(canonical) : fs.resolve(value),
              up: () => Effect.succeed([]),
              readFileStringSafe: (value) =>
                value === canonical ? Effect.succeed(content) : fs.readFileStringSafe(value),
            }),
          ),
        ),
      ).pipe(Layer.provide(LayerNode.compile(FSUtil.node)))
      const context = yield* SystemContextRegistry.Service.pipe(
        Effect.flatMap((service) => service.load()),
        Effect.provide(
          instructionLayer({
            config: "/global",
            filesystemLayer,
            locationServiceLayer: Layer.succeed(
              Location.Service,
              Location.Service.of(
                location({ directory: AbsolutePath.make("/repo") }, { projectDirectory: AbsolutePath.make("/repo") }),
              ),
            ),
          }),
        ),
      )

      const baseline = (yield* SystemContext.initialize(context)).baseline
      expect(baseline).toContain(`Persistent memory from: ${canonical}`)
      expect(baseline).toContain("line-1\n")
      expect(baseline).toContain("line-200\n\n> WARNING: MEMORY.md is 201 lines (limit: 200)")
      expect(baseline).not.toContain("line-201")
    }),
  )

  it.effect("preserves admitted instructions while observation is unavailable", () =>
    Effect.gen(function* () {
      const failingFS = Layer.effect(
        FSUtil.Service,
        FSUtil.Service.pipe(
          Effect.map((fs) =>
            FSUtil.Service.of({
              ...fs,
              up: (options) =>
                options.targets.includes("STODEX.md")
                  ? Effect.fail(new FSUtil.FileSystemError({ method: "up" }))
                  : fs.up(options),
            }),
          ),
        ),
      ).pipe(Layer.provide(LayerNode.compile(FSUtil.node)))
      const context = yield* SystemContextRegistry.Service.pipe(
        Effect.flatMap((service) => service.load()),
        Effect.provide(
          instructionLayer({
            config: "/global",
            filesystemLayer: failingFS,
            locationServiceLayer: Layer.succeed(
              Location.Service,
              Location.Service.of(location({ directory: AbsolutePath.make("/repo") })),
            ),
          }),
        ),
      )

      expect(
        yield* SystemContext.reconcile(context, {
          "core/instructions": {
            value: [{ path: "/repo/STODEX.md", content: "old" }],
            removed: "Previously loaded instructions no longer apply.",
          },
        }),
      ).toEqual({ _tag: "Unchanged" })
    }),
  )

  it.effect("preserves admitted instructions when a discovered file disappears before read", () =>
    Effect.gen(function* () {
      const file = AbsolutePath.make("/repo/STODEX.md")
      const racingFS = Layer.effect(
        FSUtil.Service,
        FSUtil.Service.pipe(
          Effect.map((fs) =>
            FSUtil.Service.of({
              ...fs,
              up: () => Effect.succeed([file]),
              readFileStringSafe: () => Effect.succeed(undefined),
            }),
          ),
        ),
      ).pipe(Layer.provide(LayerNode.compile(FSUtil.node)))
      const context = yield* SystemContextRegistry.Service.pipe(
        Effect.flatMap((service) => service.load()),
        Effect.provide(
          instructionLayer({
            config: "/global",
            filesystemLayer: racingFS,
            locationServiceLayer: Layer.succeed(
              Location.Service,
              Location.Service.of(location({ directory: AbsolutePath.make("/repo") })),
            ),
          }),
        ),
      )

      expect(
        yield* SystemContext.reconcile(context, {
          "core/instructions": {
            value: [{ path: file, content: "old" }],
            removed: "Previously loaded instructions no longer apply.",
          },
        }),
      ).toEqual({ _tag: "Unchanged" })
    }),
  )

  it.effect("canonicalizes upward discovery boundaries", () =>
    Effect.gen(function* () {
      let observed: { targets: string[]; start: string; stop?: string } | undefined
      const observingFS = Layer.effect(
        FSUtil.Service,
        FSUtil.Service.pipe(
          Effect.map((fs) =>
            FSUtil.Service.of({
              ...fs,
              up: (options) =>
                Effect.sync(() => {
                  observed = options
                  return []
                }),
            }),
          ),
        ),
      ).pipe(Layer.provide(LayerNode.compile(FSUtil.node)))

      yield* SystemContextRegistry.Service.pipe(
        Effect.flatMap((service) => service.load()),
        Effect.provide(
          instructionLayer({
            config: "/global",
            filesystemLayer: observingFS,
            locationServiceLayer: Layer.succeed(
              Location.Service,
              Location.Service.of(
                location({ directory: AbsolutePath.make("/repo/") }, { projectDirectory: AbsolutePath.make("/repo") }),
              ),
            ),
          }),
        ),
      )

      expect(observed).toEqual({
        targets: ["STODEX.md", "STODEX.local.md"],
        start: FSUtil.resolve("/repo"),
        stop: FSUtil.resolve("/repo"),
      })
    }),
  )

  it.effect("honors the project instruction opt-out", () =>
    Effect.gen(function* () {
      const previous = process.env.OPENCODE_DISABLE_PROJECT_CONFIG
      let scanned = false
      process.env.OPENCODE_DISABLE_PROJECT_CONFIG = "1"

      yield* SystemContextRegistry.Service.pipe(
        Effect.flatMap((service) => service.load()),
        Effect.provide(
          instructionLayer({
            config: "/global",
            filesystemLayer: Layer.effect(
              FSUtil.Service,
              FSUtil.Service.pipe(
                Effect.map((fs) =>
                  FSUtil.Service.of({
                    ...fs,
                    up: (options) =>
                      options.targets.includes("STODEX.md")
                        ? Effect.sync(() => ((scanned = true), []))
                        : fs.up(options),
                  }),
                ),
              ),
            ).pipe(Layer.provide(LayerNode.compile(FSUtil.node))),
            locationServiceLayer: Layer.succeed(
              Location.Service,
              Location.Service.of(location({ directory: AbsolutePath.make("/repo") })),
            ),
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (previous === undefined) delete process.env.OPENCODE_DISABLE_PROJECT_CONFIG
            else process.env.OPENCODE_DISABLE_PROJECT_CONFIG = previous
          }),
        ),
      )

      expect(scanned).toBe(false)
    }),
  )

  it.effect("does not discover project instructions outside the canonical project root", () =>
    Effect.gen(function* () {
      let scanned = false
      yield* SystemContextRegistry.Service.pipe(
        Effect.flatMap((service) => service.load()),
        Effect.provide(
          instructionLayer({
            config: "/global",
            filesystemLayer: Layer.effect(
              FSUtil.Service,
              FSUtil.Service.pipe(
                Effect.map((fs) =>
                  FSUtil.Service.of({
                    ...fs,
                    up: (options) =>
                      options.targets.includes("STODEX.md")
                        ? Effect.sync(() => ((scanned = true), []))
                        : fs.up(options),
                  }),
                ),
              ),
            ).pipe(Layer.provide(LayerNode.compile(FSUtil.node))),
            locationServiceLayer: Layer.succeed(
              Location.Service,
              Location.Service.of(
                location(
                  { directory: AbsolutePath.make("/outside") },
                  { projectDirectory: AbsolutePath.make("/repo") },
                ),
              ),
            ),
          }),
        ),
      )

      expect(scanned).toBe(false)
    }),
  )

  it.live("loads configured local and glob instructions in order and reconciles their files independently", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const global = path.join(tmp.path, "global")
          const project = path.join(tmp.path, "project")
          const directory = path.join(project, "packages", "core")
          const docs = path.join(project, "docs")
          const first = path.join(docs, "a.md")
          const second = path.join(docs, "b.md")
          const single = path.join(project, "single.md")
          yield* Effect.promise(async () => {
            await fs.mkdir(global, { recursive: true })
            await fs.mkdir(directory, { recursive: true })
            await fs.mkdir(docs, { recursive: true })
            await Promise.all([
              fs.writeFile(
                path.join(global, "stodex.json"),
                JSON.stringify({ instructions: ["docs/*.md", "single.md"] }),
              ),
              fs.writeFile(first, "first"),
              fs.writeFile(second, "second"),
              fs.writeFile(single, "single"),
            ])
          })
          const load = SystemContextRegistry.Service.pipe(
            Effect.flatMap((service) => service.load()),
            Effect.provide(
              instructionLayer({
                config: global,
                locationServiceLayer: Layer.succeed(
                  Location.Service,
                  Location.Service.of(
                    location(
                      { directory: AbsolutePath.make(directory) },
                      { projectDirectory: AbsolutePath.make(project) },
                    ),
                  ),
                ),
              }),
            ),
          )

          const initialized = yield* SystemContext.initialize(yield* load)
          expect(initialized.baseline).toBe(
            [
              `Instructions from: ${first}\nfirst`,
              `Instructions from: ${second}\nsecond`,
              `Instructions from: ${single}\nsingle`,
            ].join("\n\n"),
          )

          yield* Effect.promise(() => fs.writeFile(second, "changed"))
          const updated = yield* SystemContext.reconcile(yield* load, initialized.snapshot)
          expect(updated).toMatchObject({
            _tag: "Updated",
            text: [
              "These instructions replace all previously loaded instructions from configured source docs/*.md.",
              `Instructions from: ${first}\nfirst`,
              `Instructions from: ${second}\nchanged`,
            ].join("\n\n"),
          })
          if (updated._tag !== "Updated") return yield* Effect.die("Expected configured instruction update")

          yield* Effect.promise(() => Promise.all([fs.rm(first), fs.rm(second)]))
          expect(yield* SystemContext.reconcile(yield* load, updated.snapshot)).toMatchObject({
            _tag: "Updated",
            text: "Previously loaded instructions from configured source docs/*.md no longer apply.",
          })
        }),
      ),
    ),
  )

  it.effect("updates and removes remote configured instructions while preserving unavailable sources", () =>
    Effect.gen(function* () {
      const first = "https://instructions.example/first.md"
      const second = "https://instructions.example/second.md"
      const configured = { values: [first, second] }
      const responses = new Map([
        [first, { body: "first-old", status: 200 }],
        [second, { body: "second-old", status: 200 }],
      ])
      const configLayer = Layer.succeed(
        Config.Service,
        Config.Service.of({
          entries: () =>
            Effect.sync(() => [
              new Config.Document({
                type: "document",
                info: new Config.Info({ instructions: configured.values }),
              }),
            ]),
        }),
      )
      const httpClientLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          const response = responses.get(request.url) ?? { body: "not found", status: 404 }
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response(response.body, { status: response.status })),
          )
        }),
      )
      const load = SystemContextRegistry.Service.pipe(
        Effect.flatMap((service) => service.load()),
        Effect.provide(
          instructionLayer({
            config: "/global",
            configLayer,
            httpClientLayer,
            locationServiceLayer: Layer.succeed(
              Location.Service,
              Location.Service.of(
                location({ directory: AbsolutePath.make("/repo") }, { projectDirectory: AbsolutePath.make("/repo") }),
              ),
            ),
          }),
        ),
      )

      const initialized = yield* SystemContext.initialize(yield* load)
      expect(initialized.baseline).toBe(
        [`Instructions from: ${first}\nfirst-old`, `Instructions from: ${second}\nsecond-old`].join("\n\n"),
      )

      responses.set(first, { body: "unavailable", status: 404 })
      responses.set(second, { body: "second-new", status: 200 })
      const updated = yield* SystemContext.reconcile(yield* load, initialized.snapshot)
      expect(updated).toMatchObject({
        _tag: "Updated",
        text: [
          `These instructions replace all previously loaded instructions from configured source ${second}.`,
          `Instructions from: ${second}\nsecond-new`,
        ].join("\n\n"),
      })
      if (updated._tag !== "Updated") return yield* Effect.die("Expected remote instruction update")
      expect(Object.values(updated.snapshot).map((entry) => entry.value)).toEqual(
        expect.arrayContaining(["first-old", "second-new"]),
      )

      configured.values = [first]
      const removed = yield* SystemContext.reconcile(yield* load, updated.snapshot)
      expect(removed).toMatchObject({
        _tag: "Updated",
        text: `Previously loaded instructions from configured source ${second} no longer apply.`,
      })
      if (removed._tag !== "Updated") return yield* Effect.die("Expected remote instruction removal")
      expect(Object.values(removed.snapshot).map((entry) => entry.value)).toEqual(["first-old"])
    }),
  )

  it.live("updates, removes, and preserves unavailable Claude instruction context independently", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const global = path.join(tmp.path, "global")
          const project = path.join(tmp.path, "project")
          const file = path.join(project, "CLAUDE.md")
          const state = { unavailable: false }
          yield* Effect.promise(async () => {
            await Promise.all([fs.mkdir(global, { recursive: true }), fs.mkdir(project, { recursive: true })])
            await fs.writeFile(file, "first")
          })
          const load = SystemContextRegistry.Service.pipe(
            Effect.flatMap((service) => service.load()),
            Effect.provide(
              instructionLayer({
                config: global,
                configLayer: Layer.succeed(
                  Config.Service,
                  Config.Service.of({
                    entries: () => (state.unavailable ? Effect.die("configuration unavailable") : Effect.succeed([])),
                  }),
                ),
                locationServiceLayer: Layer.succeed(
                  Location.Service,
                  Location.Service.of(
                    location(
                      { directory: AbsolutePath.make(project) },
                      { projectDirectory: AbsolutePath.make(project) },
                    ),
                  ),
                ),
              }),
            ),
          )

          const initialized = yield* SystemContext.initialize(yield* load)
          expect(initialized.baseline).toContain(
            `Contents of ${file} (project instructions, checked into the codebase):\n\nfirst`,
          )
          expect(Object.keys(initialized.snapshot)).toContain("core/claude-instructions")

          yield* Effect.promise(() => fs.writeFile(file, "second"))
          const updated = yield* SystemContext.reconcile(yield* load, initialized.snapshot)
          expect(updated).toMatchObject({
            _tag: "Updated",
            text: expect.stringContaining(
              `Contents of ${file} (project instructions, checked into the codebase):\n\nsecond`,
            ),
          })
          if (updated._tag !== "Updated") return yield* Effect.die("Expected Claude instruction update")

          state.unavailable = true
          expect(yield* SystemContext.reconcile(yield* load, updated.snapshot)).toEqual({ _tag: "Unchanged" })

          state.unavailable = false
          yield* Effect.promise(() => fs.rm(file))
          expect(yield* SystemContext.reconcile(yield* load, updated.snapshot)).toMatchObject({
            _tag: "Updated",
            text: "Previously loaded Claude Code instructions no longer apply.",
          })
        }),
      ),
    ),
  )
})
