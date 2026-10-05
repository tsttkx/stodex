import path from "node:path"
import { pathToFileURL } from "node:url"
import { expect, test } from "bun:test"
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
import {
  formatDocumentSymbolResult,
  formatFindReferencesResult,
  formatGoToDefinitionResult,
  formatIncomingCallsResult,
  formatOutgoingCallsResult,
  formatPrepareCallHierarchyResult,
  formatWorkspaceSymbolResult,
} from "../../src/tool/lsp-formatters"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LSP.node))
const range = { start: { line: 1, character: 2 }, end: { line: 1, character: 4 } }
const virtual = "git:/virtual/lib%2Ftypes.ts?ref=HEAD%23one"
const distinct = "git:/virtual/lib/types.ts?ref=HEAD#one"
const unc = "file://review.invalid/share/decl%20source.ts"
const uncDisplay = process.platform === "win32" ? "//review.invalid/share/decl source.ts" : unc
const fileComponents = "file:///workspace/source.ts?revision=HEAD%23one#L2"

for (const scenario of [
  {
    name: "a local encoded filename",
    uris: (directory: string) => [pathToFileURL(path.join(directory, "中文 % decl.ts")).href],
    operation: "goToDefinition",
    method: "textDocument/definition",
    expected: "Defined in 中文 % decl.ts:2:3",
  },
  {
    name: "a UNC authority",
    uris: () => [unc],
    operation: "goToDefinition",
    method: "textDocument/definition",
    expected: `Defined in ${uncDisplay}:2:3`,
  },
  {
    name: "an opaque non-file URI",
    uris: () => [virtual],
    operation: "goToDefinition",
    method: "textDocument/definition",
    expected: `Defined in ${virtual}:2:3`,
  },
  {
    name: "distinct URI reference groups",
    uris: () => [virtual, distinct],
    operation: "findReferences",
    method: "textDocument/references",
    expected: `Found 2 references across 2 files:\n\n${virtual}:\n  Line 2:3\n\n${distinct}:\n  Line 2:3`,
  },
  {
    name: "repeated URI references in the same group",
    uris: () => [virtual, virtual],
    operation: "findReferences",
    method: "textDocument/references",
    expected: `Found 2 references across 1 files:\n\n${virtual}:\n  Line 2:3\n  Line 2:3`,
  },
  {
    name: "file URI query and fragment text",
    uris: () => [fileComponents],
    operation: "goToDefinition",
    method: "textDocument/definition",
    expected: `Defined in ${fileComponents}:2:3`,
  },
] as const) {
  it.instance(
    `actual LSP Tool preserves ${scenario.name}`,
    () =>
      Effect.gen(function* () {
        const directory = (yield* TestInstance).directory
        const file = path.join(directory, "main.uri-probe")
        const returned = scenario.uris(directory)
        for (const uri of returned) expect(new URL(uri).protocol).toMatch(/^(file|git):$/)
        if (scenario.name === "distinct URI reference groups") {
          expect(new URL(virtual).pathname).not.toBe(new URL(distinct).pathname)
          expect(new URL(virtual).search).not.toBe(new URL(distinct).search)
          expect(new URL(virtual).hash).not.toBe(new URL(distinct).hash)
        }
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
              id: "uri-result",
              name: "LSP",
              input: { operation: scenario.operation, filePath: file, line: 1, character: 1 },
            },
          })
          expect(result.output?.structured).toEqual({
            operation: scenario.operation,
            filePath: file,
            result: scenario.expected,
            resultCount: returned.length,
          })
          expect(result.result).toEqual({ type: "text", value: scenario.expected })
          expect(result.output?.content).toEqual([{ type: "text", text: scenario.expected }])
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
      init: (directory) =>
        Effect.promise(async () => {
          await Bun.write(path.join(directory, "main.uri-probe"), "local input only\n")
          await Bun.write(
            path.join(directory, "stodex.json"),
            JSON.stringify({
              lsp: {
                fake: {
                  command: [process.execPath, path.resolve(import.meta.dir, "../fixture/lsp/fake-lsp-server.js")],
                  extensions: [".uri-probe"],
                  initialization: {
                    responses: {
                      [scenario.method]: scenario.uris(directory).map((uri) => ({ uri, range })),
                    },
                  },
                },
              },
            }),
          )
        }),
    },
    30_000,
  )
}

test.each([
  ["file:///workspace/source.ts", "/workspace/source.ts"],
  ["file:///workspace/%E4%B8%AD%E6%96%87%20%2525.ts", "/workspace/中文 %25.ts"],
  ["file:///workspace/bad%zz.ts", "/workspace/bad%zz.ts"],
])("file URI formatting preserves the existing synthetic-path fallback: %s", (uri, display) => {
  expect(formatGoToDefinitionResult({ uri, range })).toBe(`Defined in ${display}:2:3`)
})

test
  .skipIf(process.platform !== "win32")
  .each([
    "file:///C:/workspace/source%20file.ts",
    "file:///C%3A/workspace/source%20file.ts",
    "file://localhost/C:/workspace/source%20file.ts",
    "FILE:///C:/workspace/source%20file.ts",
  ])("Windows file URI conversion retains drive identity: %s", (uri) => {
  expect(formatGoToDefinitionResult({ uri, range })).toBe("Defined in C:/workspace/source file.ts:2:3")
  expect(formatGoToDefinitionResult({ uri, range }, "C:\\workspace")).toBe("Defined in source file.ts:2:3")
})

test("UNC URI formatting preserves the network root without a current directory", () => {
  expect(formatGoToDefinitionResult({ uri: unc, range })).toBe(`Defined in ${uncDisplay}:2:3`)
})

test("UNC malformed percent escapes do not become a local relative path", () => {
  const uri = "file://review.invalid/share/bad%zz.ts"
  expect([`Defined in ${uri}:2:3`, "Defined in //review.invalid/share/bad%zz.ts:2:3"]).toContain(
    formatGoToDefinitionResult({ uri, range }, path.resolve("owned-project")),
  )
})

test.each([virtual, distinct, "https://review.invalid/a%2Fb.ts?x=%23value#section", "untitled:buffer%20one"])(
  "non-file URI formatting keeps the exact document identity: %s",
  (uri) => {
    expect(formatGoToDefinitionResult({ uri, range })).toBe(`Defined in ${uri}:2:3`)
    expect(formatGoToDefinitionResult({ uri, range }, path.resolve("owned-project"))).toBe(`Defined in ${uri}:2:3`)
  },
)

test.each(["?revision=HEAD%23one", "#L2", "?revision=HEAD%23one#L2", "?", "#"])(
  "file URI formatting does not discard URI components: %s",
  (suffix) => {
    const uri = pathToFileURL(path.resolve("source.ts")).href + suffix
    expect(formatGoToDefinitionResult({ uri, range }, path.resolve("."))).toBe(`Defined in ${uri}:2:3`)
  },
)

test("file URI display keeps the existing shorter-relative and outside-path policy", () => {
  const cwd = path.resolve("uri-project", "nested", "current")
  const inside = path.join(cwd, "source.ts")
  const adjacent = path.resolve(cwd, "..", "peer.ts")
  const outside = path.resolve(cwd, "..", "..", "external.ts")
  expect(formatGoToDefinitionResult({ uri: pathToFileURL(inside).href, range }, cwd)).toBe("Defined in source.ts:2:3")
  expect(formatGoToDefinitionResult({ uri: pathToFileURL(adjacent).href, range }, cwd)).toBe(
    "Defined in ../peer.ts:2:3",
  )
  expect(formatGoToDefinitionResult({ uri: pathToFileURL(outside).href, range }, cwd)).toBe(
    `Defined in ${outside.replaceAll("\\", "/")}:2:3`,
  )
  expect(formatGoToDefinitionResult({ uri: pathToFileURL(inside).href, range })).toBe(
    `Defined in ${inside.replaceAll("\\", "/")}:2:3`,
  )
})

test.each([virtual, unc])("definition/implementation LocationLink retains URI identity: %s", (uri) => {
  expect(formatGoToDefinitionResult({ targetUri: uri, targetRange: range, targetSelectionRange: range })).toBe(
    `Defined in ${uri === unc ? uncDisplay : uri}:2:3`,
  )
})

const locations = [virtual, distinct].map((uri) => ({ uri, range }))
const symbols = locations.map((location) => ({ name: "retained", kind: 12, location }))
const items = locations.map((location) => ({ ...location, name: "retained", kind: 12, selectionRange: range }))

for (const scenario of [
  { format: formatFindReferencesResult, input: locations },
  { format: formatDocumentSymbolResult, input: symbols },
  { format: formatWorkspaceSymbolResult, input: symbols },
  { format: formatIncomingCallsResult, input: items.map((from) => ({ from, fromRanges: [range] })) },
  { format: formatOutgoingCallsResult, input: items.map((to) => ({ to, fromRanges: [range] })) },
]) {
  test(`${scenario.format.name} retains distinct non-file URI groups`, () => {
    const output = scenario.format(scenario.input, path.resolve("owned-project"))
    expect(output).toContain(`\n${virtual}:\n`)
    expect(output).toContain(`\n${distinct}:\n`)
  })
}

test("prepareCallHierarchy formatting retains each non-file URI", () => {
  const output = formatPrepareCallHierarchyResult(items, path.resolve("owned-project"))
  expect(output).toContain(`retained (Function) - ${virtual}:2`)
  expect(output).toContain(`retained (Function) - ${distinct}:2`)
})
