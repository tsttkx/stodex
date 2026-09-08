import { TeamStore } from "@opencode-ai/core/team-store"
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import { WorkspaceRoutingMiddleware, WorkspaceRoutingQuery } from "../middleware/workspace-routing"
import { described } from "./metadata"

const root = "/teams"

export const TeamApi = HttpApi.make("team")
  .add(
    HttpApiGroup.make("team")
      .add(
        HttpApiEndpoint.get("list", root, {
          query: WorkspaceRoutingQuery,
          success: described(Schema.Array(TeamStore.Info), "List local teams"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "team.list",
            summary: "List local teams",
            description: "List local Claude-compatible teams and their members.",
          }),
        ),
      )
      .annotateMerge(
        OpenApi.annotations({
          title: "team",
          description: "Local team status routes.",
        }),
      )
      .middleware(InstanceContextMiddleware)
      .middleware(WorkspaceRoutingMiddleware)
      .middleware(Authorization),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "opencode experimental HttpApi",
      version: "0.0.1",
      description: "Experimental HttpApi surface for local team status.",
    }),
  )
