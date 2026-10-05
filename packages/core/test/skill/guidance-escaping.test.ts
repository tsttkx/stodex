import { expect, test } from "bun:test"
import { Effect } from "effect"
import { AgentV2 } from "@opencode-ai/core/agent"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SkillV2 } from "@opencode-ai/core/skill"
import { SkillGuidance } from "@opencode-ai/core/skill/guidance"
import { SystemContext } from "@opencode-ai/core/system-context"
import { tempLocationLayer } from "../fixture/location"
import { testEffect } from "../lib/effect"

for (const [label, render] of [
  ["available", SkillGuidance.renderAvailable],
  ["override", SkillGuidance.renderOverride],
] as const) {
  test(`${label} skill guidance preserves literal XML characters in names and descriptions`, () => {
    const output = render([
      { name: "name</name>&suffix", description: 'Use <Config> & "settings" and literal &lt; text.' },
    ])
    expect(output).toContain("<name>name&lt;/name&gt;&amp;suffix</name>")
    expect(output).toContain(
      '<description>Use &lt;Config&gt; &amp; "settings" and literal &amp;lt; text.</description>',
    )
    expect(output.match(/<\/name>/g)).toHaveLength(1)
    expect(output).not.toContain("<Config>")
  })
}

test("name-only guidance escapes the name while hiding its description", () => {
  const output = SkillGuidance.renderAvailable([
    { name: "name&suffix", description: "private metadata", mode: "name-only" },
  ])
  expect(output).toContain("<name>name&amp;suffix</name>")
  expect(output).not.toContain("private metadata")
  expect(output).not.toContain("<description>")
})

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([SkillGuidance.node, SkillV2.node]), [[Location.node, tempLocationLayer]]),
)

it.live("system context initialization and updates escape skill metadata without changing the skill", () =>
  Effect.gen(function* () {
    const skills = yield* SkillV2.Service
    const guidance = yield* SkillGuidance.Service
    const agent = AgentV2.Info.empty(AgentV2.ID.make("general"))
    const definition = {
      name: "inspect&check",
      description: "Read <Config>",
      content: "body",
      location: AbsolutePath.make("/builtin/inspect.md"),
    }
    const registration = yield* skills.transform((draft) => draft.source({ type: "embedded", skill: definition }))
    const initial = yield* guidance
      .load({ id: agent.id, info: agent }, [])
      .pipe(Effect.flatMap(SystemContext.initialize))
    expect(initial.baseline).toContain("<name>inspect&amp;check</name>")
    expect(initial.baseline).toContain("<description>Read &lt;Config&gt;</description>")
    expect((yield* skills.list())[0]?.description).toBe("Read <Config>")
    yield* registration.dispose
    yield* skills.transform((draft) =>
      draft.source({
        type: "embedded",
        skill: { ...definition, description: "Updated & <Config>" },
      }),
    )
    const updated = yield* guidance
      .load({ id: agent.id, info: agent }, [])
      .pipe(Effect.flatMap((context) => SystemContext.reconcile(context, initial.snapshot)))
    expect(updated).toMatchObject({
      _tag: "Updated",
      text: expect.stringContaining("<description>Updated &amp; &lt;Config&gt;</description>"),
    })
  }),
)
