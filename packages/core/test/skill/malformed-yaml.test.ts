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
  AppNodeBuilder.build(LayerNode.group([SkillV2.node, FSUtil.node, Location.node]), [
    [Location.node, tempLocationLayer],
  ]),
)

for (const entry of [
  { label: "unterminated collection", metadata: "description: [broken", eol: "\n", prefix: "" },
  { label: "unterminated quote", metadata: 'description: "broken', eol: "\n", prefix: "" },
  { label: "duplicate key", metadata: "description: first\ndescription: second", eol: "\n", prefix: "" },
  {
    label: "partially repairable metadata",
    metadata: "description: Broken: metadata\nhooks: [broken",
    eol: "\n",
    prefix: "",
  },
  { label: "BOM and CRLF", metadata: "description: [broken", eol: "\r\n", prefix: "\uFEFF" },
  { label: "YAML header", metadata: "description: [broken", eol: "\n", prefix: "", opening: "---yaml \t" },
  { label: "yml alias", metadata: "description: [broken", eol: "\n", prefix: "", opening: "---yml" },
  { label: "uppercase YAML", metadata: "description: [broken", eol: "\n", prefix: "", opening: "---YAML" },
  { label: "mixed-case alias", metadata: "description: [broken", eol: "\n", prefix: "", opening: "---YmL" },
]) {
  it.live(`V2 malformed skill YAML retains its body: ${entry.label}`, () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const active = yield* Location.Service
      const skills = yield* SkillV2.Service
      const source = AbsolutePath.make(path.join(active.directory, ".stodex", "skills"))
      const file = AbsolutePath.make(path.join(source, "recovered", "SKILL.md"))
      const body = ["", "  Recover the requested task.  ", "", "---", "Keep this body separator.", ""].join(entry.eol)
      yield* fs.writeWithDirs(
        file,
        entry.prefix +
          [
            entry.opening ?? "---",
            "name: discarded-name",
            "disable-model-invocation: true",
            "user-invocable: false",
            entry.metadata.replaceAll("\n", entry.eol),
            "---",
            body,
          ].join(entry.eol),
      )
      yield* skills.transform((draft) => draft.source({ type: "directory", path: source }))
      for (const reload of [false, true]) {
        if (reload) yield* skills.reload()
        const selected = (yield* skills.list())[0]
        expect(selected?.name).toBe("recovered")
        expect(selected?.description).toBe("Recover the requested task.")
        expect(selected?.content).toBe(body)
        expect(selected?.location).toBe(file)
        expect(selected?.disableModelInvocation).toBeUndefined()
        expect(selected?.userInvocable).toBeUndefined()
        expect(selected?.hooks).toBeUndefined()
        expect(SkillSettings.userInvocable(selected)).toBe(true)
        expect(SkillSettings.modelInvocable(selected)).toBe(true)
      }
    }),
  )
}

it.live("V2 skill recovery preserves valid metadata and rejects invalid field types", () =>
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const active = yield* Location.Service
    const skills = yield* SkillV2.Service
    const source = AbsolutePath.make(path.join(active.directory, ".stodex", "skills"))
    yield* fs.writeWithDirs(
      path.join(source, "valid", "SKILL.md"),
      "---\nname: manual\ndescription: Review code: carefully\ndisable-model-invocation: YES\nuser-invocable: ON\n---\nValid body",
    )
    yield* fs.writeWithDirs(path.join(source, "invalid", "SKILL.md"), "---\nname: [invalid]\n---\nInvalid type body")
    yield* skills.transform((draft) => draft.source({ type: "directory", path: source }))
    const selected = yield* skills.list()
    expect(selected).toHaveLength(1)
    expect(selected[0]).toMatchObject({
      name: "manual",
      description: "Review code: carefully",
      content: "Valid body",
      disableModelInvocation: true,
      userInvocable: true,
      mode: "user-only",
    })
  }),
)
