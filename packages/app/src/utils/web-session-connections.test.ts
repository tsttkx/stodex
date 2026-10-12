import { describe, expect, test } from "bun:test"
import { createWebSessionConnections } from "./web-session-connections"

function host(scope: string) {
  const state = { status: "connected", epoch: 0 }
  return {
    state,
    scope,
    server: { type: "http" as const, http: { url: `http://${scope}` } },
    connection: () => state.status,
    connectionEpoch: () => state.epoch,
  }
}

describe("verified Web session ownership", () => {
  test("handoff preserves owners for return visits without trusting unrelated servers", () => {
    const connections = createWebSessionConnections()
    const first = host("first")
    const second = host("second")
    const unrelated = host("unrelated")
    connections.remember(first, first, "one")
    connections.remember(first, second, "two")
    expect(connections.destination(second, "one")).toBe(first.server)
    expect(connections.ready(second, "two")).toBe(true)
    expect(connections.ready(first, "two")).toBe(false)
    expect(connections.destination(unrelated, "one")).toBeUndefined()
    expect(connections.owner(second, "one")).toBe(first.server)
    expect(connections.owner(unrelated, "one")).toBeUndefined()
    expect(connections.related(first)).toEqual([first.server, second.server])
    expect(connections.related(unrelated)).toEqual([])
    const third = host("third")
    connections.remember(second, third, "three")
    expect(connections.related(first)).toEqual([first.server, second.server, third.server])
  })

  test("disconnect and reconnect require fresh ownership verification", () => {
    const connections = createWebSessionConnections()
    const source = host("source")
    connections.remember(source, source, "one")
    source.state.status = "disconnected"
    expect(connections.ready(source, "one")).toBe(false)
    expect(connections.owner(source, "one")).toBe(source.server)
    source.state.epoch++
    source.state.status = "connected"
    expect(connections.ready(source, "one")).toBe(false)
    connections.remember(source, source, "one")
    expect(connections.ready(source, "one")).toBe(true)
  })

  test("a handoff can complete before the new event stream, without a second connect", () => {
    const connections = createWebSessionConnections()
    const source = host("source")
    const target = host("target")
    target.state.status = "connecting"
    connections.remember(source, target, "one")
    expect(connections.ready(target, "one")).toBe(true)
    expect(connections.destination(source, "one")).toBeUndefined()
    target.state.status = "connected"
    expect(connections.destination(source, "one")).toBe(target.server)
  })
})
