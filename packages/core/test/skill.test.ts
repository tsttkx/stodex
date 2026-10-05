import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { ConfigHook } from "@opencode-ai/core/config/hook"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SkillV2 } from "@opencode-ai/core/skill"
import { SkillDiscovery } from "@opencode-ai/core/skill/discovery"
import { Location } from "@opencode-ai/core/location"
import { tempLocationLayer } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const urls = new Map<string, AbsolutePath[]>()
const pending = new Map<string, Effect.Effect<AbsolutePath[]>>()
let pulls = 0
const discovery = Layer.succeed(
  SkillDiscovery.Service,
  SkillDiscovery.Service.of({
    pull: (url) => {
      pulls++
      return pending.get(url) ?? Effect.succeed(urls.get(url) ?? [])
    },
  }),
)
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([SkillV2.node]), [
    [SkillDiscovery.node, discovery],
    [Location.node, tempLocationLayer],
  ]),
)

function write(directory: string, name: string, description: string) {
  return fs.writeFile(
    path.join(directory, name, "SKILL.md"),
    `---
name: ${name}
description: ${description}
---
# ${name}`,
  )
}

describe("SkillV2", () => {
  it.live("uses the containing directory when SKILL.md omits frontmatter name", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          yield* Effect.promise(async () => {
            await Bun.write(
              path.join(tmp.path, "local", "review", "SKILL.md"),
              "---\ndescription: Review changes\n---\nReview body",
            )
            await Bun.write(
              path.join(tmp.path, "remote", "deploy", "SKILL.md"),
              "---\ndescription: Deploy changes\n---\nDeploy body",
            )
          })
          urls.set("https://example.test/nameless/", [AbsolutePath.make(path.join(tmp.path, "remote", "deploy"))])
          const skill = yield* SkillV2.Service
          yield* skill.transform((draft) => {
            draft.source({ type: "directory", path: AbsolutePath.make(path.join(tmp.path, "local")) })
            draft.source({ type: "url", url: "https://example.test/nameless/" })
          })
          expect((yield* skill.list()).map((item) => ({ name: item.name, content: item.content }))).toEqual([
            { name: "review", content: "Review body" },
            { name: "deploy", content: "Deploy body" },
          ])
        }),
      ),
    ),
  )

  it.live("reload prevents an older in-flight source from repopulating the current cache", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const old = AbsolutePath.make(path.join(tmp.path, "old"))
          const updated = AbsolutePath.make(path.join(tmp.path, "updated"))
          yield* Effect.promise(() => Bun.write(path.join(old, "review.md"), "Old content"))
          yield* Effect.promise(() => Bun.write(path.join(updated, "review.md"), "New content"))
          const url = "https://example.test/reload-race/"
          const started = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          pending.set(
            url,
            Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as([old])),
          )
          const skill = yield* SkillV2.Service
          yield* skill.transform((draft) => draft.source({ type: "url", url }))
          const previous = yield* skill.list().pipe(Effect.forkChild)
          yield* Deferred.await(started)
          pending.delete(url)
          urls.set(url, [updated])
          yield* skill.reload()
          expect((yield* skill.list()).map((item) => item.content)).toEqual(["New content"])
          yield* Deferred.succeed(release, undefined)
          expect((yield* Fiber.join(previous)).map((item) => item.content)).toEqual(["Old content"])
          expect((yield* skill.list()).map((item) => item.content)).toEqual(["New content"])
        }),
      ),
    ),
  )

  it.live("reload refreshes edited and removed skill files", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const file = path.join(tmp.path, "review", "SKILL.md")
          yield* Effect.promise(() => Bun.write(file, "---\nname: review\n---\nOriginal definition"))
          const skill = yield* SkillV2.Service
          yield* skill.transform((draft) => draft.source({ type: "directory", path: AbsolutePath.make(tmp.path) }))
          expect((yield* skill.list()).map((item) => item.content)).toEqual(["Original definition"])
          yield* Effect.promise(() => Bun.write(file, "---\nname: review\n---\nUpdated definition"))
          yield* skill.reload()
          expect((yield* skill.list()).map((item) => item.content)).toEqual(["Updated definition"])
          yield* Effect.promise(() => fs.unlink(file))
          yield* skill.reload()
          expect(yield* skill.list()).toEqual([])
        }),
      ),
    ),
  )

  it.live("loads explicit add-dir skills without mutating Location sources", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const skills = path.join(tmp.path, ".stodex", "skills")
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(skills, "attached"), { recursive: true })
            await write(skills, "attached", "Attached project workflow")
          })

          const skill = yield* SkillV2.Service
          expect(yield* skill.listAdditional([tmp.path])).toEqual([
            SkillV2.Info.make({
              name: "attached",
              description: "Attached project workflow",
              location: AbsolutePath.make(path.join(skills, "attached", "SKILL.md")),
              content: "# attached",
            }),
          ])
          expect(yield* skill.sources()).toEqual([])
          expect(yield* skill.list()).toEqual([])
        }),
      ),
    ),
  )

  it.live("registers sources and resolves later source precedence", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const first = path.join(tmp.path, "first")
          const second = path.join(tmp.path, "second")
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(first, "review"), { recursive: true })
            await fs.mkdir(path.join(first, "hooked"), { recursive: true })
            await fs.mkdir(path.join(second, "review"), { recursive: true })
            await write(first, "review", "First")
            await write(second, "review", "Second")
            await fs.writeFile(
              path.join(first, "hooked", "SKILL.md"),
              `---
name: hooked
description: Hooked
hooks:
  Stop:
    - hooks:
        - type: command
          command: echo done
          once: true
---
# hooked`,
            )
            await fs.writeFile(path.join(first, "foo.md"), "---\nslash: true\n---\n# foo")
          })

          const skill = yield* SkillV2.Service
          yield* skill.transform((editor) => {
            editor.source({ type: "directory", path: AbsolutePath.make(first) })
            editor.source({ type: "directory", path: AbsolutePath.make(first) })
            editor.source({ type: "directory", path: AbsolutePath.make(second) })
            expect(editor.list()).toEqual([
              { type: "directory", path: AbsolutePath.make(first) },
              { type: "directory", path: AbsolutePath.make(second) },
            ])
          })

          expect(yield* skill.sources()).toEqual([
            { type: "directory", path: AbsolutePath.make(first) },
            { type: "directory", path: AbsolutePath.make(second) },
          ])
          expect(yield* skill.list()).toEqual([
            SkillV2.Info.make({
              name: "foo",
              description: "# foo",
              slash: true,
              location: AbsolutePath.make(path.join(first, "foo.md")),
              content: "# foo",
            }),
            SkillV2.Info.make({
              name: "hooked",
              description: "Hooked",
              hooks: new ConfigHook.Info({
                Stop: [
                  new ConfigHook.Matcher({
                    hooks: [new ConfigHook.Command({ type: "command", command: "echo done", once: true })],
                  }),
                ],
              }),
              location: AbsolutePath.make(path.join(first, "hooked", "SKILL.md")),
              content: "# hooked",
            }),
            {
              name: "review",
              description: "Second",
              location: AbsolutePath.make(path.join(second, "review", "SKILL.md")),
              content: "# review",
            },
          ])
        }),
      ),
    ),
  )

  it.live("loads and caches URL sources", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(tmp.path, "deploy"), { recursive: true })
            await write(tmp.path, "deploy", "Deploy production")
          })
          pulls = 0
          urls.set("https://example.test/skills/", [AbsolutePath.make(tmp.path)])

          const skill = yield* SkillV2.Service
          yield* skill.transform((editor) => editor.source({ type: "url", url: "https://example.test/skills/" }))

          expect((yield* skill.list()).map((item) => item.name)).toEqual(["deploy"])
          expect((yield* skill.list()).map((item) => item.name)).toEqual(["deploy"])
          expect(pulls).toBe(1)
        }),
      ),
    ),
  )
})
