import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { ConfigOutputStyle } from "../src/config/output-style"
import { FSUtil } from "../src/fs-util"
import { Global } from "../src/global"
import { LayerNode } from "../src/effect/layer-node"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(LayerNode.compile(FSUtil.node))

describe("Claude output styles", () => {
  test("keeps default style out of the system prompt", () => {
    expect(ConfigOutputStyle.systemPrompt(undefined)).toBeUndefined()
  })

  test("formats the selected style as a Claude output-style section", () => {
    const style = ConfigOutputStyle.BUILT_INS.Explanatory
    expect(ConfigOutputStyle.systemPrompt(style)).toBe(`# Output Style: Explanatory\n${style?.prompt}`)
  })

  test("selects the highest-priority configured document", () => {
    expect(
      ConfigOutputStyle.selected([
        { type: "document", info: { output_style: "Learning" } },
        { type: "directory" },
        { type: "document", info: { output_style: "Explanatory" } },
      ]),
    ).toBe("Explanatory")
  })

  test("accepts Claude's outputStyle settings key", () => {
    expect(ConfigOutputStyle.selected([{ type: "document", info: { outputStyle: "Learning" } }])).toBe("Learning")
  })

  it.live("loads user and project output styles with project precedence", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(async () => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const home = path.join(tmp.path, "home")
          const config = path.join(home, ".config", "stodex")
          const directory = path.join(tmp.path, "project")
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(config, "output-styles"), { recursive: true })
            await fs.mkdir(path.join(directory, ".stodex", "output-styles"), { recursive: true })
            await fs.writeFile(path.join(config, "output-styles", "review.md"), "---\nname: Review\ndescription: User review\n---\nuser")
            await fs.writeFile(path.join(directory, ".stodex", "output-styles", "review.md"), "---\nname: Review\ndescription: Project review\n---\nproject")
          })
          const styles = yield* ConfigOutputStyle.loadAll({ directory }).pipe(
            Effect.provideService(Global.Service, Global.Service.of({ ...Global.make(), home, config })),
          )
          expect(styles.find((style) => style.name === "Review")?.description).toBe("Project review")
          expect(styles.find((style) => style.name === "Review")?.prompt).toBe("project")
        }),
      ),
    ),
  )
})
