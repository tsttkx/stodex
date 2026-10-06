import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { SkillPlugin } from "@stodex-ai/core/plugin/skill"
import { SkillV2 } from "@stodex-ai/core/skill"
import { Location } from "@stodex-ai/core/location"
import { tempLocationLayer } from "../fixture/location"
import { testEffect } from "../lib/effect"
import { host } from "./host"

const it = testEffect(AppNodeBuilder.build(SkillV2.node, [[Location.node, tempLocationLayer]]))

describe("SkillPlugin.Plugin", () => {
  it.live("registers the built-in customize-stodex skill", () =>
    Effect.gen(function* () {
      const skill = yield* SkillV2.Service
      yield* SkillPlugin.Plugin.effect(host({ skill: { ...skill, reload: skill.reload } }))

      expect(yield* skill.list()).toContainEqual(
        expect.objectContaining({
          name: "customize-stodex",
          description: expect.stringContaining("Stodex's own configuration"),
        }),
      )
      expect(yield* skill.list()).toContainEqual(
        expect.objectContaining({
          name: "ultracode",
          description: SkillPlugin.UltracodeDescription,
          content: SkillPlugin.UltracodeContent,
        }),
      )
      yield* skill.reload()
      expect((yield* skill.list()).filter((item) => item.name === "ultracode")).toHaveLength(1)
    }),
  )
})
