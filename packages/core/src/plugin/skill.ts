/// <reference path="../markdown.d.ts" />

export * as SkillPlugin from "./skill"

import { define } from "./internal"
import { Effect } from "effect"
import customizeStodexContent from "./skill/customize-stodex.md" with { type: "text" }
import computerControl from "./skill/computer-control/SKILL.md" with { type: "text" }
import ultracodeContent from "./skill/ultracode.md" with { type: "text" }

export const ComputerControl = {
  name: "computer-control",
  description: "Use to inspect and operate visible Windows and macOS applications through the computer-control MCP.",
  location: "/builtin/computer-control/SKILL.md",
  content: computerControl.slice(computerControl.indexOf("---", 3) + 3).trim(),
}
export const CustomizeStodexContent = customizeStodexContent
export const UltracodeContent = ultracodeContent
export const UltracodeDescription =
  "Enter multi-agent workflow orchestration mode: when to use the workflow tool, script primitives, quality patterns, determinism constraints, resume/budget, and the Stodex Static Workflow boundary. Use when a task can be decomposed or parallelized, needs multi-perspective confidence, exceeds a single context, or needs resume/auditability."

export const Plugin = define({
  id: "skill",
  effect: Effect.fn(function* (ctx) {
    yield* ctx.skill.transform((draft) => {
      if (["win32", "darwin"].includes(process.platform)) draft.source({ type: "embedded", skill: ComputerControl })
      draft.source({
        type: "embedded",
        skill: {
          name: "ultracode",
          description: UltracodeDescription,
          location: "/builtin/ultracode.md",
          content: UltracodeContent,
        },
      })
      draft.source({
        type: "embedded",
        skill: {
          name: "customize-stodex",
          description:
            "Use ONLY when the user is editing or creating Stodex's own configuration: stodex.json, stodex.jsonc, files under .stodex/, or files under ~/.config/stodex/. Also use when creating or fixing Stodex agents, subagents, commands, skills, plugins, MCP servers, or permission rules. Do not use for the user's own application code, or for any project that is not configuring Stodex itself.",
          location: "/builtin/customize-stodex.md",
          content: CustomizeStodexContent,
        },
      })
    })
  }),
})
