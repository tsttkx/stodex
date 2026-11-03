import { Context, Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { Config } from "@stodex-ai/core/config"
import { Location } from "@stodex-ai/core/location"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { WorkspaceV2 } from "@stodex-ai/core/workspace"
import { WebHooks } from "@stodex-ai/schema/web-hooks"
import { InstanceState } from "@/effect/instance-state"
import { InstanceHttpApi } from "../runtime-api"
import { WebHooksError } from "../groups/web-hooks"

export const webHooksHandlers = HttpApiBuilder.group(InstanceHttpApi, "webHooks", (handlers) =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    return handlers.handle("list", () =>
      Effect.gen(function* () {
        const instance = yield* InstanceState.context
        const workspaceID = yield* InstanceState.workspaceID
        const context = yield* locations
          .contextEffect(
            Location.Ref.make({
              directory: AbsolutePath.make(instance.directory),
              ...(workspaceID ? { workspaceID: WorkspaceV2.ID.make(workspaceID) } : {}),
            }),
          )
          .pipe(Effect.mapError((error) => new WebHooksError({ message: String(error) })))
        const config = Context.get(context, Config.Service)
        const entries = yield* config.entries()
        // Match Core Hook.configured: configured hooks accumulate across documents.
        // Preserve the actual document path rather than inferring a V1 source.
        const hooks = entries.flatMap((entry) =>
          entry.type !== "document"
            ? []
            : Object.entries({ ...entry.info.hooks }).flatMap(([event, matchers]) =>
                (matchers ?? []).flatMap((matcher) =>
                  matcher.hooks.map(
                    (config): WebHooks.Entry => ({
                      event: event as WebHooks.Entry["event"],
                      matcher: matcher.matcher ?? "",
                      config,
                      source: entry.path ? "file" : "inline",
                      ...(entry.path ? { path: entry.path } : {}),
                    }),
                  ),
                ),
              ),
        )
        return { disabled: Config.latest(entries, "disableAllHooks") === true, hooks }
      }),
    )
  }),
)
