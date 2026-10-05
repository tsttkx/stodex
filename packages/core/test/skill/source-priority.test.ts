import path from "node:path"
import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SkillV2 } from "@opencode-ai/core/skill"
import { location } from "../fixture/location"
import { tmpdir } from "../fixture/tmpdir"
import { it } from "../lib/effect"

for (const source of [
  "config-skill",
  "config-skills",
  "home-stodex",
  "home-agents",
  "reversed",
  "additional",
  "sibling",
  "invalid",
  "off",
] as const) {
  it.live(`V2 personal skill priority: ${source}`, () =>
    Effect.gen(function* () {
      const temporary = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
      )
      const directory = AbsolutePath.make(path.join(temporary.path, "project"))
      const global = Global.make({
        home: path.join(temporary.path, "home"),
        config: path.join(temporary.path, "config"),
      })
      const personal = AbsolutePath.make(
        source === "home-stodex"
          ? path.join(global.home, ".stodex", "skills")
          : source === "home-agents"
            ? path.join(global.home, ".agents", "skills")
            : path.join(
                global.config,
                source === "config-skill" ? "skill" : source === "sibling" ? "skills-other" : "skills",
              ),
      )
      const project = AbsolutePath.make(path.join(directory, ".stodex", "skills"))
      const additional = path.join(temporary.path, "additional")
      yield* Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        const skills = yield* SkillV2.Service
        yield* fs.writeWithDirs(
          path.join(personal, "shared", "SKILL.md"),
          `---\nname: shared\ndescription: ${source === "invalid" ? "123" : "Personal definition"}\n---\npersonal body`,
        )
        yield* fs.writeWithDirs(
          path.join(project, "shared", "SKILL.md"),
          "---\nname: shared\ndescription: Project definition\n---\nproject body",
        )
        yield* skills.transform((draft) => {
          for (const root of source === "reversed" || source === "additional"
            ? [project, personal]
            : [personal, project])
            draft.source({ type: "directory", path: root })
        })
        const initial = yield* skills.sources()
        expect((yield* skills.list()).find((skill) => skill.name === "shared")?.content).toBe(
          source === "sibling" || source === "invalid" ? "project body" : "personal body",
        )
        if (source !== "additional" && source !== "off") return
        if (source === "off") {
          yield* fs.writeWithDirs(
            path.join(directory, ".stodex", "skill-settings.json"),
            JSON.stringify({ shared: "off" }),
          )
          expect((yield* skills.list()).find((skill) => skill.name === "shared")?.mode).toBe("off")
        }
        yield* fs.writeWithDirs(
          path.join(additional, ".stodex", "skills", "shared", "SKILL.md"),
          "---\nname: shared\ndescription: Attached definition\n---\nattached body",
        )
        yield* fs.writeWithDirs(
          path.join(additional, ".stodex", "skills", "extra", "SKILL.md"),
          "---\nname: extra\ndescription: Additional only\n---\nextra body",
        )
        yield* fs.writeWithDirs(
          path.join(project, "project-only", "SKILL.md"),
          "---\nname: project-only\ndescription: Project only\n---\nproject-only body",
        )
        yield* fs.writeWithDirs(
          path.join(additional, ".stodex", "skills", "project-only", "SKILL.md"),
          "---\nname: project-only\ndescription: Additional project\n---\nadditional project body",
        )
        yield* skills.reload()
        expect(
          (yield* skills.listAdditional([additional])).map((skill) => ({ name: skill.name, content: skill.content })),
        ).toEqual([
          { name: "extra", content: "extra body" },
          { name: "project-only", content: "additional project body" },
        ])
        expect(yield* skills.sources()).toEqual(initial)
        expect((yield* skills.list()).find((skill) => skill.name === "shared")?.content).toBe("personal body")
        expect((yield* skills.list()).find((skill) => skill.name === "project-only")?.content).toBe("project-only body")
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(LayerNode.group([SkillV2.node, FSUtil.node]), [
            [Global.node, Layer.succeed(Global.Service, global)],
            [Location.node, Layer.succeed(Location.Service, location({ directory }))],
          ]),
        ),
      )
    }),
  )
}
