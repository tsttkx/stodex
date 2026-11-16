import type { SessionSchema } from "./schema"
import { Effect } from "effect"
import type { Database } from "../database/database"
import type { EventV2 } from "../event"
import type { SessionStore } from "./store"
import { WebSessionHost } from "./web-host"

export class WebHostPlacementError extends Error {}

/** A deleted host conversation must not strand its independent Web roots. */
export const webSessionPlacement = Effect.fn("WebSessionHost.placement")(function* (
  session: SessionSchema.Info,
  services: { store: SessionStore.Interface; database: Database.Interface; events: EventV2.Interface },
): Effect.fn.Return<SessionSchema.Info, WebHostPlacementError> {
  const binding = WebSessionHost.owner(session)
  if (binding === session.id) return session
  const { SessionSchema } = yield* Effect.promise(() => import("./schema"))
  const existing = yield* services.store.get(SessionSchema.ID.make(binding))
  if (existing) return existing
  const { updateMetadata } = yield* Effect.promise(() => import("./info"))
  // Reconcile only the binding we observed; keep newer metadata and permissions.
  yield* updateMetadata(services.database, services.events, session.id, (metadata) => metadata.webHostSessionID === binding
    ? { ...metadata, webHostSessionID: session.id }
    : metadata)
  const current = yield* services.store.get(session.id)
  if (!current) return yield* Effect.fail(new WebHostPlacementError("The conversation was deleted while reconnecting"))
  const target = WebSessionHost.owner(current)
  if (target === current.id) return current
  const rebound = yield* services.store.get(SessionSchema.ID.make(target))
  if (rebound) return rebound
  return yield* Effect.fail(new WebHostPlacementError("The conversation host changed while reconnecting; retry the connection"))
})
