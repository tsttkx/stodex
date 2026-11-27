import { Skill } from "@stodex-ai/schema/skill"
import { Location } from "@stodex-ai/schema/location"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { LocationQuery, locationQueryOpenApi } from "./location"
import { InvalidRequestError, UnknownError } from "../errors"

export const SkillGroup = HttpApiGroup.make("server.skill")
  .add(
    HttpApiEndpoint.get("skill.list", "/api/skill", {
      query: LocationQuery,
      success: Location.response(Schema.Array(Skill.Info)),
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "v2.skill.list",
          summary: "List skills",
          description: "Retrieve currently registered skills.",
        }),
      ),
    HttpApiEndpoint.patch("skill.updateMode", "/api/skill/mode", {
      query: LocationQuery,
      payload: Schema.Struct({ name: Schema.String, mode: Skill.Mode, scope: Schema.optional(Schema.Literals(["project", "global"])) }),
      success: Location.response(Schema.Array(Skill.Info)),
      error: [InvalidRequestError, UnknownError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(OpenApi.annotations({
        identifier: "v2.skill.updateMode",
        summary: "Change skill mode",
        description: "Set a user-wide default or a project override for skill invocation. The default write scope is project.",
      })),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "skills",
      description: "Experimental skill routes.",
    }),
  )
