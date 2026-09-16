export * as CommandPlugin from "./command"

import { define } from "./internal"
import { Effect } from "effect"
import PROMPT_INITIALIZE from "./command/initialize.txt"
import PROMPT_REVIEW from "./command/review.txt"
import { BatchPrompt } from "./command/batch"

export const Plugin = define({
  id: "command",
  effect: Effect.fn(function* (ctx) {
    yield* ctx.command.transform((draft) => {
      draft.update("batch", (command) => {
        command.template = BatchPrompt.template
        command.description = BatchPrompt.description
      })
      draft.update("init", (command) => {
        command.template = PROMPT_INITIALIZE
        command.description = "Initialize a new CLAUDE.md file with codebase documentation"
      })
      draft.update("review", (command) => {
        command.template = PROMPT_REVIEW
        command.description = "Review a pull request"
      })
      draft.update("statusline", (command) => {
        command.template = ""
        command.description = "Set up Stodex's status line UI"
      })
    })
  }),
})
