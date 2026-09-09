import path from "node:path"
import { describe, expect } from "bun:test"
import { Effect, Layer, Exit } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SkillV2 } from "@opencode-ai/core/skill"
import { SkillSettings } from "@opencode-ai/core/skill/settings"
import { SkillGuidance } from "@opencode-ai/core/skill/guidance"
import { location, tempLocationLayer } from "../fixture/location"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([SkillV2.node, SkillSettings.node, FSUtil.node, Location.node]), [
  [Location.node, tempLocationLayer],
]))

describe("skill modes", () => {
  it.live("persists all four modes across service restart without rereading cached skill content", () => Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const active = yield* Location.Service
    const skills = yield* SkillV2.Service
    const settings = yield* SkillSettings.Service
    const source = AbsolutePath.make(path.join(active.directory, ".stodex", "skills"))
    const file = path.join(source, "docx", "SKILL.md")
    yield* fs.writeWithDirs(file, "---\nname: docx\ndescription: Word documents\n---\nDocument instructions")
    yield* skills.transform((draft) => draft.source({ type: "directory", path: source }))
    expect((yield* skills.list())[0]?.mode).toBeUndefined()
    for (const mode of ["name-only", "user-only", "off", "on"] as const) {
      yield* settings.update("docx", mode)
      expect((yield* skills.list())[0]?.mode).toBe(mode)
      const fresh = yield* SkillSettings.Service.use((service) => service.apply([{ name: "docx" }])).pipe(
        Effect.provide(AppNodeBuilder.build(SkillSettings.node, [[Location.node, Layer.succeed(Location.Service, location(active))]])),
      )
      expect(fresh[0]).toMatchObject({ name: "docx", mode })
    }
    yield* fs.remove(file)
    yield* settings.update("docx", "off")
    expect((yield* skills.list())[0]).toMatchObject({ name: "docx", mode: "off", content: "Document instructions" })
  }))

  it.live("merges concurrent updates, isolates projects, and does not modify skill files", () => Effect.gen(function* () {
    const settings = yield* SkillSettings.Service
    const active = yield* Location.Service
    const fs = yield* FSUtil.Service
    yield* Effect.all([settings.update("docx", "off"), settings.update("pdf", "user-only"), settings.update("pptx", "name-only")], { concurrency: "unbounded" })
    expect(yield* SkillSettings.read(fs, active.directory)).toEqual({ docx: "off", pdf: "user-only", pptx: "name-only" })
    expect(yield* SkillSettings.read(fs, path.join(active.directory, "other-project"))).toEqual({})
    expect((yield* fs.readDirectory(path.join(active.directory, ".stodex"))).toSorted()).toEqual(["skill-settings.json"])
  }))

  it.live("reads Claude invocation flags and prevents the panel from relaxing them", () => Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const active = yield* Location.Service
    const skills = yield* SkillV2.Service
    const settings = yield* SkillSettings.Service
    const source = AbsolutePath.make(path.join(active.directory, ".stodex", "skills"))
    yield* fs.writeWithDirs(path.join(source, "manual", "SKILL.md"), "---\nname: manual\ndescription: Manual only\ndisable-model-invocation: true\n---\nManual")
    yield* fs.writeWithDirs(path.join(source, "automatic", "SKILL.md"), "---\nname: automatic\ndescription: Model only\nuser-invocable: false\n---\nAutomatic")
    yield* skills.transform((draft) => draft.source({ type: "directory", path: source }))
    const initial = yield* skills.list()
    expect(initial.find((skill) => skill.name === "manual")).toMatchObject({ mode: "user-only", disableModelInvocation: true })
    expect(SkillSettings.userInvocable(initial.find((skill) => skill.name === "automatic")!)).toBe(false)
    yield* settings.update("manual", "on")
    expect((yield* skills.list()).find((skill) => skill.name === "manual")?.mode).toBe("user-only")
    yield* settings.update("manual", "off")
    expect((yield* skills.list()).find((skill) => skill.name === "manual")?.mode).toBe("off")
  }))

  it.live("accepts quoted Claude boolean flags without dropping skills", () => Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const active = yield* Location.Service
    const skills = yield* SkillV2.Service
    const source = AbsolutePath.make(path.join(active.directory, ".stodex", "skills"))
    yield* fs.writeWithDirs(path.join(source, "quoted", "SKILL.md"), '---\nname: quoted\ndisable-model-invocation: "true"\nuser-invocable: "false"\n---\nQuoted flags')
    yield* skills.transform((draft) => draft.source({ type: "directory", path: source }))
    expect((yield* skills.list())[0]).toMatchObject({ name: "quoted", disableModelInvocation: true, userInvocable: false, mode: "off" })
  }))

  it.live("fails closed on corrupt settings and leaves the existing file intact", () => Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const active = yield* Location.Service
    const settings = yield* SkillSettings.Service
    const file = path.join(active.directory, ".stodex", "skill-settings.json")
    yield* fs.writeWithDirs(file, '{"docx":"invalid"}')
    expect(Exit.isFailure(yield* settings.update("pdf", "off").pipe(Effect.exit))).toBe(true)
    expect(Exit.isFailure(yield* settings.apply([{ name: "docx" }]).pipe(Effect.exit))).toBe(true)
    expect(yield* fs.readFileString(file)).toBe('{"docx":"invalid"}')
  }))

  it.live("advertises only enabled skills and only names in name-only mode", () => Effect.gen(function* () {
    const settings = yield* SkillSettings.Service
    const items = ["on", "name-only", "user-only", "off"].map((name) => ({ name, description: `${name} description` }))
    for (const mode of ["on", "name-only", "user-only", "off"] as const) yield* settings.update(mode, mode)
    const effective = yield* settings.apply(items)
    const output = SkillGuidance.renderAvailable(effective)
    expect(output).toContain("<name>on</name>")
    expect(output).toContain("<description>on description</description>")
    expect(output).toContain("<name>name-only</name>")
    expect(output).not.toContain("name-only description")
    expect(output).not.toContain("user-only")
    expect(output).not.toContain("<name>off</name>")
    expect(effective.filter(SkillSettings.userInvocable).map((skill) => skill.name)).toEqual(["on", "name-only", "user-only"])
  }))
})
