import { SkillV2 } from "@stodex-ai/core/skill"
import { SkillSettings } from "@stodex-ai/core/skill/settings"
import { InvalidRequestError, UnknownError } from "@stodex-ai/protocol/errors"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { Api } from "../api"
import { response } from "../location"

export const SkillHandler = HttpApiBuilder.group(Api, "server.skill", (handlers) =>
  handlers
    .handle("skill.list", () => response(SkillV2.Service.use((skill) => skill.list())))
    .handle("skill.updateMode", ({ payload }) => response(Effect.gen(function* () {
      const skills = yield* SkillV2.Service
      const settings = yield* SkillSettings.Service
      if (!(yield* skills.list()).some((skill) => skill.name === payload.name))
        return yield* new InvalidRequestError({ message: `Unknown skill: ${payload.name}`, field: "name" })
      yield* settings.update(payload.name, payload.mode, payload.scope).pipe(
        Effect.mapError((error) => new UnknownError({ message: error.message })),
      )
      return yield* skills.list()
    }))),
)
