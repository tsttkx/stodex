import type { ServerConnection } from "@/context/server"
import { createStore } from "solid-js/store"

type Host = {
  scope: string
  server: ServerConnection.Any
  connection: () => string
  connectionEpoch: () => number
}

/** Ownership is learned only from authenticated handoffs, never from matching session IDs. */
export function createWebSessionConnections() {
  const groups = new Map<string, Map<string, { host: Host; epoch: number }>>()
  const [state, setState] = createStore({ revision: 0 })
  const owner = (source: Host, id: string) => {
    state.revision
    return groups.get(source.scope)?.get(id)
  }
  const read = (source: Host, id: string) => {
    const entry = owner(source, id)
    if (!entry || entry.epoch !== entry.host.connectionEpoch() || entry.host.connection() === "disconnected") return
    return entry.host
  }
  return {
    related(source: Host) {
      state.revision
      return [
        ...new Map(
          [...(groups.get(source.scope)?.values() ?? [])].map((entry) => [entry.host.scope, entry.host.server]),
        ).values(),
      ]
    },
    remember(source: Host, target: Host, id: string) {
      const previous = groups.get(source.scope)
      const destination = groups.get(target.scope)
      const group = new Map([...(previous ?? []), ...(destination ?? [])])
      group.set(id, { host: target, epoch: target.connectionEpoch() })
      for (const [scope, current] of groups) {
        if (current === previous || current === destination) groups.set(scope, group)
      }
      groups.set(source.scope, group)
      groups.set(target.scope, group)
      setState("revision", (value) => value + 1)
    },
    // Stream reconnection invalidates admission verification, not which host's
    // live status the history row should observe.
    owner(source: Host, id: string) {
      return owner(source, id)?.host.server
    },
    ready(source: Host, id: string) {
      return read(source, id)?.scope === source.scope
    },
    destination(source: Host, id: string) {
      const host = read(source, id)
      return host?.connection() === "connected" ? host.server : undefined
    },
  }
}
