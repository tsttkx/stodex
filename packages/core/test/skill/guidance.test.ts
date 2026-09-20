import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AgentV2 } from "@opencode-ai/core/agent"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SkillV2 } from "@opencode-ai/core/skill"
import { SystemContext } from "@opencode-ai/core/system-context"
import { SkillGuidance } from "@opencode-ai/core/skill/guidance"
import { it } from "../lib/effect"

const build = AgentV2.ID.make("build")
const effect = SkillV2.Info.make({
  name: "effect",
  description: "Build applications with Effect",
  location: AbsolutePath.make(path.resolve("/skills/effect/SKILL.md")),
  content: "Effect guidance",
})
const hidden = SkillV2.Info.make({
  name: "hidden",
  location: AbsolutePath.make(path.resolve("/skills/hidden/SKILL.md")),
  content: "Undescribed guidance",
})
const denied = SkillV2.Info.make({
  name: "denied",
  description: "Must not be advertised",
  location: AbsolutePath.make(path.resolve("/skills/denied/SKILL.md")),
  content: "Denied guidance",
})

const layer = (list: () => SkillV2.Info[]) =>
  AppNodeBuilder.build(SkillGuidance.node, [
    [SkillV2.node, Layer.mock(SkillV2.Service, { list: () => Effect.succeed(list()) })],
  ])

describe("SkillGuidance", () => {
  it.effect("adds applicability to an unchanged legacy skill list without restarting the conversation", () => {
    const agent = AgentV2.Info.empty(build)
    return Effect.gen(function* () {
      const guidance = yield* SkillGuidance.Service
      const context = yield* guidance.load({ id: agent.id, info: agent }, [])
      const resumed = yield* SystemContext.reconcile(context, {
        "core/skill-guidance": {
          value: [{ name: effect.name, description: "Build applications with Effect" }],
          removed: "Skill guidance is no longer available. Do not use any previously listed skill.",
        },
      })
      expect(resumed).toMatchObject({ _tag: "Updated" })
      if (resumed._tag !== "Updated") return yield* Effect.die("Expected applicability guidance")
      expect(resumed.text).toContain("current task and stage of work")
      expect(resumed.text).toContain("follow its required sequence, mandatory steps, and hard gates")
      expect(resumed.text).toContain("invoke AskUserQuestion when that tool is available")
      expect(resumed.text).toContain("Ask one question per tool call")
      expect(resumed.text).toContain("Loading a skill does not reset the task to an earlier planning or approval phase")
      expect(resumed.text).toContain("genuinely new decision outside the authorized scope")
      expect(resumed.text).toContain("Runtime tool permissions remain enforced separately")
      expect(yield* SystemContext.reconcile(context, resumed.snapshot)).toEqual({ _tag: "Unchanged" })
    }).pipe(Effect.provide(layer(() => [effect])))
  })

  it.effect("reconciles a mode change in an existing conversation", () => {
    const agent = AgentV2.Info.empty(build)
    let current: SkillV2.Info[] = [effect]
    return Effect.gen(function* () {
      const guidance = yield* SkillGuidance.Service
      const original = yield* guidance
        .load({ id: agent.id, info: agent }, [])
        .pipe(Effect.flatMap(SystemContext.initialize))
      current = [{ ...effect, mode: "name-only" }]
      const named = yield* guidance
        .load({ id: agent.id, info: agent }, [])
        .pipe(Effect.flatMap((context) => SystemContext.reconcile(context, original.snapshot)))
      expect(named._tag).toBe("Updated")
      if (named._tag === "Updated") {
        expect(named.text).toContain("<name>effect</name>")
        expect(named.text).not.toContain("Build applications with Effect")
      }
      current = [{ ...effect, mode: "off" }]
      const disabled = yield* guidance
        .load({ id: agent.id, info: agent }, [])
        .pipe(Effect.flatMap((context) => SystemContext.reconcile(context, original.snapshot)))
      expect(disabled).toMatchObject({
        _tag: "Updated",
        text: expect.stringContaining("No skills are currently available."),
      })
    }).pipe(Effect.provide(layer(() => current)))
  })

  it.effect("renders described skills while per-skill denial remains a call-time check", () => {
    const agent = AgentV2.Info.empty(build)
    const permissions = [{ action: "skill", resource: "denied", effect: "deny" }] as const
    let skills = [hidden, denied, effect]
    return Effect.gen(function* () {
      const guidance = yield* SkillGuidance.Service
      const initialized = yield* guidance
        .load({ id: agent.id, info: agent }, permissions)
        .pipe(Effect.flatMap(SystemContext.initialize))

      expect(initialized.baseline).toBe(
        SkillGuidance.applicability +
          "\n\n" +
          [
            "Skills provide specialized instructions and workflows for specific tasks.",
            "Use the skill tool to load a skill when a task matches its description.",
            "<available_skills>",
            "  <skill>",
            "    <name>denied</name>",
            "    <description>Must not be advertised</description>",
            "  </skill>",
            "  <skill>",
            "    <name>effect</name>",
            "    <description>Build applications with Effect</description>",
            "  </skill>",
            "</available_skills>",
          ].join("\n"),
      )

      skills = []
      expect(
        yield* guidance
          .load({ id: agent.id, info: agent }, permissions)
          .pipe(Effect.flatMap((context) => SystemContext.reconcile(context, initialized.snapshot))),
      ).toMatchObject({
        _tag: "Updated",
        text: expect.stringContaining("No skills are currently available."),
      })
    }).pipe(Effect.provide(layer(() => skills)))
  })

  it.effect("omits guidance when the selected agent denies all skills", () => {
    const agent = AgentV2.Info.make({
      ...AgentV2.Info.empty(build),
      permissions: [{ action: "skill", resource: "*", effect: "deny" }],
    })
    return Effect.gen(function* () {
      const guidance = yield* SkillGuidance.Service
      expect(
        yield* guidance
          .load({ id: agent.id, info: agent }, agent.permissions)
          .pipe(Effect.flatMap(SystemContext.initialize)),
      ).toEqual({
        baseline: "",
        snapshot: {},
      })
    }).pipe(Effect.provide(layer(() => [effect])))
  })

  it.effect("retains guidance when a resource-specific rule follows the global denial", () => {
    const agent = AgentV2.Info.make({
      ...AgentV2.Info.empty(build),
      permissions: [
        { action: "skill", resource: "*", effect: "deny" },
        { action: "skill", resource: "hidden", effect: "deny" },
      ],
    })
    return Effect.gen(function* () {
      const guidance = yield* SkillGuidance.Service
      expect(
        (yield* guidance
          .load({ id: agent.id, info: agent }, agent.permissions)
          .pipe(Effect.flatMap(SystemContext.initialize))).baseline,
      ).toContain("<name>effect</name>")
    }).pipe(Effect.provide(layer(() => [effect])))
  })

  it.effect("retains specifically allowed skills after a global denial", () => {
    const agent = AgentV2.Info.make({
      ...AgentV2.Info.empty(build),
      permissions: [
        { action: "skill", resource: "*", effect: "deny" },
        { action: "skill", resource: "effect", effect: "allow" },
      ],
    })
    return Effect.gen(function* () {
      const guidance = yield* SkillGuidance.Service
      expect(
        (yield* guidance
          .load({ id: agent.id, info: agent }, agent.permissions)
          .pipe(Effect.flatMap(SystemContext.initialize))).baseline,
      ).toContain("<name>effect</name>")
    }).pipe(Effect.provide(layer(() => [effect])))
  })

  it.effect("omits guidance when the final matching action rule is a global denial", () => {
    const agent = AgentV2.Info.make({
      ...AgentV2.Info.empty(build),
      permissions: [
        { action: "skill", resource: "effect", effect: "allow" },
        { action: "skill", resource: "*", effect: "deny" },
      ],
    })
    return Effect.gen(function* () {
      const guidance = yield* SkillGuidance.Service
      expect(
        yield* guidance
          .load({ id: agent.id, info: agent }, agent.permissions)
          .pipe(Effect.flatMap(SystemContext.initialize)),
      ).toEqual({
        baseline: "",
        snapshot: {},
      })
    }).pipe(Effect.provide(layer(() => [effect])))
  })
})
