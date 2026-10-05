import path from "node:path"
import { expect } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SkillV2 } from "@opencode-ai/core/skill"
import { SkillGuidance } from "@opencode-ai/core/skill/guidance"
import { SkillSettings } from "@opencode-ai/core/skill/settings"
import { tempLocationLayer } from "../fixture/location"
import { testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([SkillV2.node, SkillSettings.node, FSUtil.node, Location.node]), [
    [Location.node, tempLocationLayer],
  ]),
)

for (const entry of [
  {
    label: "description only",
    text: "---\ndescription: Explicit description\n---\nBody",
    name: "directory-name",
    description: "Explicit description",
  },
  {
    label: "no frontmatter",
    text: "# Read configuration\n\nBody",
    name: "directory-name",
    description: "# Read configuration",
  },
  {
    label: "name only",
    text: "---\nname: explicit-name\n---\n\nRead configuration\nBody",
    name: "explicit-name",
    description: "Read configuration",
  },
  {
    label: "blank CRLF lines",
    text: "---\r\nname: explicit-name\r\n---\r\n\r\n  \r\n  Inspect <Config> & settings.  \r\nBody",
    name: "explicit-name",
    description: "Inspect <Config> & settings.",
  },
  {
    label: "explicit description",
    text: "---\nname: explicit-name\ndescription: Preferred description\n---\nBody fallback",
    name: "explicit-name",
    description: "Preferred description",
  },
  { label: "empty body", text: "---\nname: explicit-name\n---\n\n  \n", name: "explicit-name", description: undefined },
]) {
  it.live(`V2 skill metadata defaults: ${entry.label}`, () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const active = yield* Location.Service
      const skills = yield* SkillV2.Service
      const settings = yield* SkillSettings.Service
      const source = AbsolutePath.make(path.join(active.directory, ".stodex", "skills"))
      const file = AbsolutePath.make(path.join(source, "directory-name", "SKILL.md"))
      yield* fs.writeWithDirs(file, entry.text)
      yield* skills.transform((draft) => draft.source({ type: "directory", path: source }))
      const selected = (yield* skills.list())[0]
      expect(selected?.name).toBe(entry.name)
      expect(selected?.description).toBe(entry.description)
      expect(selected?.location).toBe(file)
      yield* settings.update(entry.name, "name-only")
      const summary = SkillGuidance.renderAvailable(yield* skills.list())
      expect(summary).toContain(`<name>${entry.name}</name>`)
      expect(summary).not.toContain("<description>")
    }),
  )
}
