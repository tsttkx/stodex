import path from "node:path"
import { expect } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SkillV2 } from "@opencode-ai/core/skill"
import { SkillSettings } from "@opencode-ai/core/skill/settings"
import { tempLocationLayer } from "../fixture/location"
import { testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([SkillV2.node, SkillSettings.node, FSUtil.node, Location.node]), [
    [Location.node, tempLocationLayer],
  ]),
)

for (const expected of [true, false]) {
  const spellings = expected
    ? [
        "true",
        "TRUE",
        "TrUe",
        "yes",
        "YES",
        "Yes",
        "on",
        "ON",
        "On",
        "1",
        '"true"',
        '"TRUE"',
        '"yes"',
        '"YES"',
        '"on"',
        '"ON"',
        '"1"',
      ]
    : [
        "false",
        "FALSE",
        "FaLsE",
        "no",
        "NO",
        "No",
        "off",
        "OFF",
        "Off",
        "0",
        '"false"',
        '"FALSE"',
        '"no"',
        '"NO"',
        '"off"',
        '"OFF"',
        '"0"',
      ]
  for (const spelling of spellings) {
    it.live(`skill invocation flags accept YAML ${spelling} as ${expected}`, () =>
      Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        const active = yield* Location.Service
        const skills = yield* SkillV2.Service
        const settings = yield* SkillSettings.Service
        const source = AbsolutePath.make(path.join(active.directory, ".stodex", "skills"))
        yield* fs.writeWithDirs(
          path.join(source, "flag", "SKILL.md"),
          `---\nname: flag\ndescription: Invocation flags\ndisable-model-invocation: ${spelling}\nuser-invocable: ${spelling}\n---\nFlag body`,
        )
        yield* skills.transform((draft) => draft.source({ type: "directory", path: source }))
        const selected = (yield* skills.list())[0]
        expect(selected).toMatchObject({ disableModelInvocation: expected, userInvocable: expected })
        expect(SkillSettings.modelInvocable(selected)).toBe(!expected)
        expect(SkillSettings.userInvocable(selected)).toBe(expected)
        if (!expected) return
        yield* settings.update("flag", "on")
        expect((yield* skills.list())[0]?.mode).toBe("user-only")
      }),
    )
  }
}

it.live("documented true and false aliases can disable both invocation paths", () =>
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const active = yield* Location.Service
    const skills = yield* SkillV2.Service
    const settings = yield* SkillSettings.Service
    const source = AbsolutePath.make(path.join(active.directory, ".stodex", "skills"))
    yield* fs.writeWithDirs(
      path.join(source, "hidden", "SKILL.md"),
      "---\nname: hidden\ndisable-model-invocation: YES\nuser-invocable: NO\n---\nHidden body",
    )
    yield* skills.transform((draft) => draft.source({ type: "directory", path: source }))
    for (const mode of ["on", "name-only", "user-only"] as const) {
      yield* settings.update("hidden", mode)
      const selected = (yield* skills.list())[0]
      expect(selected.mode).toBe("off")
      expect(SkillSettings.modelInvocable(selected)).toBe(false)
      expect(SkillSettings.userInvocable(selected)).toBe(false)
    }
  }),
)
