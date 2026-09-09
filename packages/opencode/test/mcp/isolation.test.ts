import path from "node:path"
import { expect } from "bun:test"
import { Effect } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { MCP } from "../../src/mcp/index"
import { SessionID } from "../../src/session/schema"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { TestInstance } from "../fixture/fixture"

const it = testEffect(LayerNode.compile(MCP.node))
const fixture = path.join(import.meta.dir, "../fixture/mcp-isolation-stdio.ts")

it.instance("concurrent stdio calls keep independent questions and preserve the reusable client", () =>
  Effect.gen(function* () {
    const mcp = yield* MCP.Service
    yield* mcp.add("isolated", { type: "local", command: [process.execPath, fixture] })
    const tool = (yield* mcp.tools()).isolated_ask!
    const firstReady = Promise.withResolvers<void>()
    const secondReady = Promise.withResolvers<void>()
    const firstAnswer = Promise.withResolvers<ReadonlyArray<ReadonlyArray<string>>>()
    const secondAnswer = Promise.withResolvers<ReadonlyArray<ReadonlyArray<string>>>()
    const first = tool.invoke!(
      { label: "A" },
      {
        sessionID: SessionID.make("ses_a"),
        ask: async () => {
          firstReady.resolve()
          return firstAnswer.promise
        },
      },
    )
    yield* Effect.promise(() => firstReady.promise)
    const second = tool.invoke!(
      { label: "B" },
      {
        sessionID: SessionID.make("ses_b"),
        ask: async () => {
          secondReady.resolve()
          return secondAnswer.promise
        },
      },
    )
    yield* Effect.promise(() => secondReady.promise).pipe(Effect.timeout("10 seconds"))
    secondAnswer.resolve([["answer B"]])
    const b = yield* Effect.promise(() => second)
    firstAnswer.resolve([["answer A"]])
    const a = yield* Effect.promise(() => first)
    expect(JSON.stringify(a)).toContain("answer A")
    expect(JSON.stringify(a)).not.toContain("answer B")
    expect(JSON.stringify(b)).toContain("answer B")
    const aText = a.content[0]
    const bText = b.content[0]
    expect(
      aText?.type === "text" && bText?.type === "text" && JSON.parse(aText.text).pid !== JSON.parse(bText.text).pid,
    ).toBe(true)
    expect((yield* mcp.tools()).isolated_ask!.client).toBe(tool.client)
    const again = yield* Effect.promise(() =>
      tool.invoke!({}, { sessionID: SessionID.make("ses_c"), ask: async () => [["answer C"]] }),
    )
    const againText = again.content[0]
    expect(
      aText?.type === "text" &&
        againText?.type === "text" &&
        JSON.parse(aText.text).pid === JSON.parse(againText.text).pid,
    ).toBe(true)
  }),
)

it.instance("cancelling an isolated call leaves the original call's question and client intact", () =>
  Effect.gen(function* () {
    const mcp = yield* MCP.Service
    yield* mcp.add("cancel", { type: "local", command: [process.execPath, fixture] })
    const tool = (yield* mcp.tools()).cancel_ask!
    const firstReady = Promise.withResolvers<void>()
    const secondReady = Promise.withResolvers<void>()
    const release = Promise.withResolvers<ReadonlyArray<ReadonlyArray<string>>>()
    const first = tool.invoke!(
      {},
      {
        sessionID: SessionID.make("ses_a"),
        ask: async () => {
          firstReady.resolve()
          return release.promise
        },
      },
    )
    yield* Effect.promise(() => firstReady.promise)
    const controller = new AbortController()
    const processInfo = { pid: 0 }
    const second = tool.invoke!(
      {},
      {
        sessionID: SessionID.make("ses_b"),
        ask: async () => {
          secondReady.resolve()
          return new Promise(() => {})
        },
        onRequest: async ({ params }) => {
          processInfo.pid = Number(params.message.match(/pid=(\d+)/)?.[1])
          return undefined
        },
      },
      { signal: controller.signal },
    ).then(
      () => false,
      () => true,
    )
    yield* Effect.promise(() => secondReady.promise).pipe(Effect.timeout("10 seconds"))
    controller.abort()
    expect(yield* Effect.promise(() => second)).toBe(true)
    expect(processInfo.pid).toBeGreaterThan(0)
    yield* pollWithTimeout(
      Effect.sync(() => {
        try {
          process.kill(processInfo.pid, 0)
          return undefined
        } catch {
          return true
        }
      }),
      "isolated MCP process did not terminate",
    )
    release.resolve([["retained A"]])
    expect(JSON.stringify(yield* Effect.promise(() => first))).toContain("retained A")
    const again = yield* Effect.promise(() =>
      tool.invoke!({}, { sessionID: SessionID.make("ses_c"), ask: async () => [["fresh C"]] }),
    )
    expect(JSON.stringify(again)).toContain("fresh C")
  }),
)

it.instance("isolation connection failure never falls back to another call's busy client", () =>
  Effect.gen(function* () {
    const mcp = yield* MCP.Service
    const instance = yield* TestInstance
    const failFile = path.join(instance.directory, "fail-new-client")
    yield* mcp.add("failure", {
      type: "local",
      command: [process.execPath, fixture],
      environment: { MCP_ISOLATION_FAIL_FILE: failFile },
    })
    const tool = (yield* mcp.tools()).failure_ask!
    const ready = Promise.withResolvers<void>()
    const release = Promise.withResolvers<ReadonlyArray<ReadonlyArray<string>>>()
    const first = tool.invoke!(
      {},
      {
        sessionID: SessionID.make("ses_a"),
        ask: async () => {
          ready.resolve()
          return release.promise
        },
      },
    )
    yield* Effect.promise(() => ready.promise)
    yield* Effect.promise(() => Bun.write(failFile, "fail"))
    const second = yield* Effect.promise(() =>
      tool.invoke!({}, { sessionID: SessionID.make("ses_b"), ask: async () => [["wrong client"]] }).then(
        () => "unexpected success",
        (error: Error) => error.message,
      ),
    )
    expect(second).toContain("Cannot isolate")
    release.resolve([["original answer"]])
    expect(JSON.stringify(yield* Effect.promise(() => first))).toContain("original answer")
  }),
)

it.instance("colliding names remain independently callable and match server instructions", () =>
  Effect.gen(function* () {
    const mcp = yield* MCP.Service
    yield* mcp.add("a_b", { type: "local", command: [process.execPath, fixture, "c"] })
    yield* mcp.add("a", { type: "local", command: [process.execPath, fixture, "b_c"] })
    const entries = Object.entries(yield* mcp.tools())
    expect(entries).toHaveLength(2)
    expect(entries.some(([name]) => name === "a_b_c")).toBe(false)
    const instructions = yield* mcp.instructions()
    for (const [name, tool] of entries) {
      expect(instructions.find((item) => item.name === tool.server)?.tools).toEqual([name])
      const result = yield* Effect.promise(() =>
        tool.invoke!({}, { sessionID: SessionID.make("ses_name"), ask: async () => [[name]] }),
      )
      const text = result.content[0]
      expect(text?.type === "text" && JSON.parse(text.text).name).toBe(tool.def.name)
    }
    expect(Object.keys(yield* mcp.tools())).toEqual(entries.map(([name]) => name))
    yield* mcp.disconnect("a")
    const remaining = (yield* mcp.tools()).a_b_c!
    expect(remaining.permissionAliases).toContain(entries.find(([, tool]) => tool.server === "a_b")![0])
  }),
)
