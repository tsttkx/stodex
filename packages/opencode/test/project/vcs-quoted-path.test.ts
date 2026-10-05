import { expect } from "bun:test"
import { Effect, Stream } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Git } from "../../src/git"
import { Vcs } from "../../src/project/vcs"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(LayerNode.group([Vcs.node, Git.node, EventV2Bridge.node, CrossSpawnSpawner.node])),
)

for (const binary of [false, true]) {
  it.instance(
    `Git quoted filenames keep independent ${binary ? "binary" : "text"} patches`,
    () =>
      Effect.gen(function* () {
        const instance = yield* TestInstance
        const git = yield* Git.Service
        const vcs = yield* Vcs.Service
        const names = [
          "back\bspace.txt",
          "backbspace.txt",
          "bell\x07name.txt",
          "bellaname.txt",
          "form\fname.txt",
          "formfname.txt",
          "vertical\vname.txt",
          "verticalvname.txt",
          "control\x01name.txt",
          "control001name.txt",
          "unicode中\tname.txt",
          "unicode中",
          'quote"name.txt',
          "slash\\name.txt",
          "line\nname.txt",
          "return\rname.txt",
        ]
        const command = Effect.fnUntraced(function* (args: string[], input?: string) {
          const result = yield* git.run(args, {
            cwd: instance.directory,
            ...(input === undefined ? {} : { stdin: Stream.make(new TextEncoder().encode(input)) }),
          })
          if (result.exitCode !== 0) throw new Error(result.stderr.toString())
          return result.text().trim()
        })
        const entries = yield* Effect.forEach(names, (name, index) =>
          Effect.gen(function* () {
            const blob = yield* command(["hash-object", "-w", "--stdin"], `${binary ? "\0" : ""}unique ${index}\n`)
            return { name, blob }
          }),
        )
        // Git trees permit these names even on Windows. Leave the index/worktree empty
        // so actual Git reports deletions without trying to create unsupported files.
        const tree = yield* command(
          ["mktree", "-z"],
          entries.map((entry) => `100644 blob ${entry.blob}\t${entry.name}\0`).join(""),
        )
        const commit = yield* command(["commit-tree", tree, "-m", "quoted path fixture"])
        yield* command(["update-ref", "HEAD", commit])
        const changes = yield* vcs.diff("git")
        expect(changes).toHaveLength(names.length)
        for (const [index, entry] of entries.entries()) {
          const change = changes.find((item) => item.file === entry.name)
          expect(change?.status).toBe("deleted")
          expect(change?.patch?.match(/^diff --git /gm)).toHaveLength(1)
          const object = /^index ([0-9a-f]+)\.\.0+/m.exec(change?.patch ?? "")?.[1]
          expect(object).toBeDefined()
          expect(entry.blob.startsWith(object!)).toBe(true)
          if (!binary) expect(change?.patch).toContain(`-unique ${index}\n`)
        }
      }),
    { git: true },
  )
}
