/// <reference path="../markdown.d.ts" />

export * as SkillPlugin from "./skill"

import { define } from "./internal"
import { Effect } from "effect"
import customizeStodexContent from "./skill/customize-stodex.md" with { type: "text" }

export const CustomizeStodexContent = customizeStodexContent

export const Plugin = define({
  id: "skill",
  effect: Effect.fn(function* (ctx) {
    yield* ctx.skill.transform((draft) => {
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
