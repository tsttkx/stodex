export * as ServerEvent from "./server-event"

import { Event } from "./event"

export const Connected = Event.define({ type: "server.connected", schema: {} })
export const Disposed = Event.define({ type: "global.disposed", schema: {} })
export const AgentsUpdated = Event.define({ type: "global.agents.updated", schema: {} })

export const Definitions = Event.inventory(Connected, Disposed, AgentsUpdated)
