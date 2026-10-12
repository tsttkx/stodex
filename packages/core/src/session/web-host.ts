export * as WebSessionHost from "./web-host"

import type { SessionSchema } from "./schema"

/** Only ordinary conversations created by the Web UI may share a CLI host. */
export function owner(session: Pick<SessionSchema.Info, "id" | "parentID" | "metadata">) {
  if (
    session.parentID ||
    session.metadata?.webSession !== true ||
    session.metadata?.staticWorkflow !== undefined ||
    session.metadata?.dynamicWorkflow !== undefined
  )
    return session.id
  const binding = session.metadata.webHostSessionID
  return typeof binding === "string" && /^ses_[a-zA-Z0-9_-]+$/.test(binding) ? binding : session.id
}
