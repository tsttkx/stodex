export * as SkillGuidance from "./guidance"

import { Message, type ContentPart } from "@stodex-ai/llm"
import { makeLocationNode } from "../effect/app-node"
import { Context, Effect, Layer, Schema } from "effect"
import { AgentV2 } from "../agent"
import { PermissionV2 } from "../permission"
import { SkillV2 } from "../skill"
import { SkillSettings } from "./settings"
import { SystemContext } from "../system-context/index"
import { ToolRegistry } from "../tool/registry"

const Summary = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
})
type Summary = typeof Summary.Type

export const applicability = [
  "Choose skills for the current task and stage of work. When you select a skill yourself, use its applicable methods within the user's requested workflow.",
  "After loading a skill, follow its required sequence, mandatory steps, and hard gates until that skill reaches its stated terminal state. Do not treat required workflow steps as optional guidance, collapse several required stages into one response, or claim the skill was followed after completing only part of it.",
  "When a loaded skill requires an answer, approval, clarification, or choice from the user, invoke AskUserQuestion when that tool is available instead of writing the question as ordinary assistant text. Ask one question per tool call when the skill requires questions one at a time. Follow an explicit skill instruction that requires a plain-text message for a particular interaction.",
  "User instructions take precedence over skill guidance. Loading a skill does not reset the task to an earlier planning or approval phase. A clear selection or confirmation approves the scope you just presented; do not ask the user to approve that same scope again. When the user has authorized implementation through delivery, continue that work without inserting a skill's design approval checkpoint. Ask only about a genuinely new decision outside the authorized scope or a required input that cannot be resolved from the conversation. Honor an explicit user request to pause for review. Runtime tool permissions remain enforced separately.",
].join("\n")

const catalogHeader = [
  "Skills provide specialized instructions and workflows for specific tasks.",
  "Use the skill tool to load a skill when a task matches its description.",
].join("\n")
const catalogUpdate = "The available skills have changed. This list supersedes the previous available skills list."
const emptyCatalog = "No skills are currently available."

// Only an explicit, standalone instruction affects the current request. Do not
// reinterpret quoted examples, pasted code, or a ban on a specific skill.
export const optedOut = (text: string) =>
  text.split(/^`{3,}|^~{3,}/m).some((part, index) => index % 2 === 0 &&
    /(?:^|[。！？；.!?;\n])\s*(?:请?(?:不使用|不用|不要使用|禁止使用|不调用|禁止调用)\s*(?:任何|任意|所有)?\s*(?:skills?|技能)|(?:please\s+)?(?:do not use|don't use|no)\s+(?:any\s+)?skills?)\s*(?=$|[。！？；.!?;\n])/i.test(part))

// Context epochs join sources with blank lines. Applicability and the catalog
// are independent sources, so resumed sessions can have updates to either one.
export function withoutCatalog(text: string) {
  if (!text.includes(catalogHeader) && !text.includes(applicability)) return text
  const header = text.lastIndexOf(`${catalogHeader}\n`)
  if (header < 0) return text.split("\n\n").filter((part) => part !== applicability).join("\n\n")
  const body = header + catalogHeader.length + 1
  const closing = "\n</available_skills>"
  const close = text.indexOf(closing, body)
  const end = text.startsWith(emptyCatalog, body) ? body + emptyCatalog.length
    : text.startsWith("<available_skills>\n", body) && close >= 0 ? close + closing.length : 0
  if (!end || (end < text.length && !text.startsWith("\n\n", end))) return text
  const prefix = text.slice(0, header)
  const update = prefix.endsWith(`${catalogUpdate}\n`) ? catalogUpdate.length + 1 : 0
  const before = prefix.slice(0, header - update)
  if (before && !before.endsWith("\n\n")) return text
  return [
    ...(before ? before.slice(0, -2).split("\n\n") : []),
    ...(end < text.length ? [text.slice(end + 2)] : []),
  ].filter((part) => part !== applicability && part !== `${catalogUpdate}\n${applicability}`).join("\n\n")
}

export function withoutSkills(messages: ReadonlyArray<Message>) {
  return messages.flatMap((message) => {
    const attachment = message.metadata?.compactionAttachment
    if (message.role === "user" && typeof attachment === "object" && attachment !== null &&
      "type" in attachment && attachment.type === "invoked_skills") return []
    if (message.role === "user") return [message]
    const content = message.content.flatMap<ContentPart>((part) => {
      if (message.role === "system" && part.type === "text") {
        const text = withoutCatalog(part.text)
        if (text === part.text) return [part]
        return text.trim() ? [{ ...part, text }] : []
      }
      // Preserve the original call/result pair, including its ID and provider metadata.
      if (part.type === "tool-result" && part.name === "skill" && part.result.type !== "error")
        return [{ ...part, result: { type: "text", value: "[Prior skill instructions omitted for this turn.]" } }]
      return [part]
    })
    if (content.length === message.content.length && content.every((part, i) => part === message.content[i])) return [message]
    return content.length ? [Message.make({ ...message, content })] : []
  })
}

const render = (skills: ReadonlyArray<Summary>) =>
  [
    catalogHeader,
    ...(skills.length === 0
      ? [emptyCatalog]
      : [
          "<available_skills>",
          ...skills.flatMap((skill) => [
            "  <skill>",
            `    <name>${escapeXml(skill.name)}</name>`,
            ...(skill.description === undefined ? [] : [`    <description>${escapeXml(skill.description)}</description>`]),
            "  </skill>",
          ]),
          "</available_skills>",
        ]),
  ].join("\n")

function escapeXml(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

function summaries(
  skills: ReadonlyArray<
    Pick<SkillV2.Info, "name" | "description" | "mode" | "disableModelInvocation" | "userInvocable">
  >,
) {
  return skills
    .filter(SkillSettings.modelInvocable)
    .flatMap((skill) =>
      SkillSettings.mode(skill) === "name-only"
        ? [{ name: skill.name }]
        : skill.description === undefined
          ? []
          : [{ name: skill.name, description: skill.description }],
    )
    .toSorted((a, b) => a.name.localeCompare(b.name))
}

export const renderAvailable = (skills: Parameters<typeof summaries>[0]) =>
  [applicability, render(summaries(skills))].join("\n\n")

export const renderOverride = (skills: Parameters<typeof summaries>[0]) =>
  [
    catalogUpdate,
    renderAvailable(skills),
  ].join("\n")

export interface Interface {
  readonly load: (
    agent: AgentV2.Selection,
    permissions: PermissionV2.Ruleset,
  ) => Effect.Effect<SystemContext.SystemContext>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/v2/SkillGuidance") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const skills = yield* SkillV2.Service

    return Service.of({
      load: Effect.fn("SkillGuidance.load")(function* (selection, permissions) {
        if (!selection.info || !ToolRegistry.isVisible("skill", permissions)) return SystemContext.empty
        const available = summaries(yield* skills.list())
        return SystemContext.combine([
          // A separate value admits applicability on resumed sessions even when the skill list is unchanged.
          SystemContext.make({
            key: SystemContext.Key.make("core/skill-applicability"),
            codec: Schema.toCodecJson(Schema.String),
            load: Effect.succeed(applicability),
            baseline: (value) => value,
            update: (_previous, value) => value,
            removed: () => "Skills are unavailable for the selected agent.",
          }),
          SystemContext.make({
            key: SystemContext.Key.make("core/skill-guidance"),
            codec: Schema.toCodecJson(Schema.Array(Summary)),
            load: Effect.succeed(available),
            baseline: render,
            update: (_previous, current) =>
              [
                catalogUpdate,
                render(current),
              ].join("\n"),
            removed: () => "Skill guidance is no longer available. Do not use any previously listed skill.",
          }),
        ])
      }),
    })
  }),
)

export const locationLayer = layer

export const node = makeLocationNode({ service: Service, layer, deps: [SkillV2.node] })
