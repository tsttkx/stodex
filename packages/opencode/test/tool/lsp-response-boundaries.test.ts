import path from "node:path"
import { pathToFileURL } from "node:url"
import { expect } from "bun:test"
import { Effect } from "effect"
import { AgentV2 } from "@opencode-ai/core/agent"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { SessionExecutionLocal } from "@opencode-ai/core/session/execution/local"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { ToolRegistry } from "@opencode-ai/core/tool/registry"
import { LSP } from "../../src/lsp/lsp"
import { LspV2Tools } from "../../src/tool/lsp-v2"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LSP.node))
const range = { start: { line: 1, character: 2 }, end: { line: 1, character: 4 } }
const uri = pathToFileURL(path.resolve("fixture source.ts")).href
const location = { uri, range }
const symbol = { name: "retained", kind: 12, range, selectionRange: range }
const item = { ...symbol, uri, data: { opaque: ["server-token"] } }

for (const scenario of [
  {
    operation: "goToDefinition",
    method: "textDocument/definition",
    response: [{ uri, range: null }, location],
    text: "source.ts:2:3",
  },
  {
    operation: "goToImplementation",
    method: "textDocument/implementation",
    response: [
      { targetUri: uri, targetRange: null },
      { targetUri: uri, targetRange: range, targetSelectionRange: range },
    ],
    text: "source.ts:2:3",
  },
  {
    operation: "findReferences",
    method: "textDocument/references",
    response: [{ uri: 42, range }, { uri, range: { start: null } }, location],
    text: "Found 1 reference:",
  },
  {
    operation: "documentSymbol",
    method: "textDocument/documentSymbol",
    response: [{ ...symbol, children: [null, { ...symbol, name: "bad", range: null }, { ...symbol, name: "child" }] }],
    text: "  child (Function) - Line 2",
  },
  {
    operation: "workspaceSymbol",
    method: "workspace/symbol",
    response: [null, { name: "bad", kind: 12, location: null }, { name: "retained", kind: 12, location }],
    text: "retained (Function) - Line 2",
  },
  {
    operation: "prepareCallHierarchy",
    method: "textDocument/prepareCallHierarchy",
    response: [{ ...item, range: null }, item],
    text: "Call hierarchy item: retained",
  },
  {
    operation: "incomingCalls",
    method: "callHierarchy/incomingCalls",
    response: [{ from: null }, { from: item, fromRanges: [null, range] }],
    text: "[calls at: 2:3]",
  },
  {
    operation: "outgoingCalls",
    method: "callHierarchy/outgoingCalls",
    response: [{ to: { ...item, uri: 42 } }, { to: item, fromRanges: [null, range] }],
    text: "[called from: 2:3]",
  },
  {
    operation: "hover",
    method: "textDocument/hover",
    response: { contents: { kind: "markdown", value: "**retained type**" }, range },
    text: "Hover info at 2:3:\n\n**retained type**",
  },
] as const) {
  it.instance(
    `V2 LSP retains usable ${scenario.operation} results from a real server`,
    () =>
      Effect.gen(function* () {
        const directory = (yield* TestInstance).directory
        const file = path.join(directory, "main.repro")
        yield* Effect.promise(() => Bun.write(file, "retained\n"))
        const lsp = yield* LSP.Service
        // Workspace requests intentionally address an already running server.
        yield* lsp.touchFile(file)
        yield* Effect.gen(function* () {
          const agents = yield* AgentV2.Service
          yield* agents.transform((draft) =>
            draft.update(AgentV2.ID.make("build"), (agent) => {
              agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
            }),
          )
          const sessions = yield* SessionV2.Service
          const session = yield* sessions.create({
            location: { directory: AbsolutePath.make(directory) },
            agent: AgentV2.ID.make("build"),
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
          })
          const registry = yield* ToolRegistry.Service
          const tools = yield* registry.materialize()
          const result = yield* tools.settle({
            sessionID: session.id,
            agent: AgentV2.ID.make("build"),
            assistantMessageID: SessionMessage.ID.create(),
            call: {
              type: "tool-call",
              id: "lsp",
              name: "LSP",
              input: { operation: scenario.operation, filePath: file, line: 1, character: 1 },
            },
          })
          expect(result.result.type).toBe("text")
          expect(result.output?.structured).toMatchObject({ result: expect.stringContaining(scenario.text) })
        }).pipe(
          Effect.provide(
            AppNodeBuilder.build(LayerNode.group([LspV2Tools.node, ToolRegistry.node, SessionV2.node, AgentV2.node]), [
              [Location.node, Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make(directory) }))],
              [SessionExecution.node, SessionExecutionLocal.node],
            ]),
          ),
        )
      }),
    {
      config: {
        lsp: {
          fake: {
            command: [process.execPath, path.resolve(import.meta.dir, "../fixture/lsp/fake-lsp-server.js")],
            extensions: [".repro"],
            initialization: {
              expectedCallItem: item,
              responses: {
                "textDocument/prepareCallHierarchy": [
                  null,
                  { ...item, range: null },
                  { ...item, range: { ...range, start: { line: -1, character: 0 } } },
                  { ...item, range: { ...range, start: { line: 3, character: 0 } } },
                  item,
                ],
                [scenario.method]: scenario.response,
              },
            },
          },
        },
      },
    },
  )
}
