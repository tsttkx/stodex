export * as ToolSearchTool from "./tool-search"

import { Effect, Layer, Schema } from "effect"
import { makeLocationNode } from "../effect/app-node"
import { MCPTools } from "../mcp-tools"
import { Tool } from "./tool"
import { ToolRegistry } from "./registry"
import { SessionStore } from "../session/store"
import type { ToolDefinition } from "@stodex-ai/llm"
import { Tools } from "./tools"

export const name = "ToolSearch"

const Input = Schema.Struct({
  query: Schema.String,
  max_results: Schema.optional(Schema.Number).pipe(Schema.withDecodingDefault(Effect.succeed(5))),
})

const Output = Schema.Struct({
  matches: Schema.Array(Schema.String),
  query: Schema.String,
  total_deferred_tools: Schema.Number,
})

const promptHead = `Fetches full schema definitions for deferred tools so they can be called.

`

const promptTail = ` Until fetched, only the name is known — there is no parameter schema, so the tool cannot be invoked. This tool takes a query, matches it against the deferred tool list, and returns the matched tools' complete JSONSchema definitions inside a <functions> block. Once a tool's schema appears in that result, it is callable exactly like any tool defined at the top of the prompt.

Result format: each matched tool appears as one <function>{"description": "...", "name": "...", "parameters": {...}}</function> line inside the <functions> block — the same encoding as the tool list at the top of this prompt.

Query forms:
- "select:Read,Edit,Grep" — fetch these exact tools by name
- "notebook jupyter" — keyword search, up to max_results best matches
- "+slack send" — require "slack" in the name, rank by remaining terms`

const description = () =>
  promptHead +
  (process.env.USER_TYPE === "ant"
    ? "Deferred tools appear by name in <system-reminder> messages."
    : "Deferred tools appear by name in <available-deferred-tools> messages.") +
  promptTail

const parseName = (value: string) => {
  if (value.startsWith("mcp__")) {
    const normalized = value.replace(/^mcp__/, "").toLowerCase()
    return {
      parts: normalized
        .split("__")
        .flatMap((part) => part.split("_"))
        .filter(Boolean),
      full: normalized.replaceAll("__", " ").replaceAll("_", " "),
      isMcp: true,
    }
  }
  const parts = value
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replaceAll("_", " ")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
  return { parts, full: parts.join(" "), isMcp: false }
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const search = async (
  query: string,
  deferred: ReadonlyArray<Parameters<typeof score>[0]>,
  tools: ReadonlyArray<Parameters<typeof score>[0]>,
  maxResults: number,
) => {
  const normalized = query.toLowerCase().trim()
  const exact =
    deferred.find((tool) => tool.name.toLowerCase() === normalized) ??
    tools.find((tool) => tool.name.toLowerCase() === normalized)
  if (exact) return [exact.name]
  if (normalized.startsWith("mcp__") && normalized.length > 5) {
    const matches = deferred
      .filter((tool) => tool.name.toLowerCase().startsWith(normalized))
      .slice(0, maxResults)
      .map((tool) => tool.name)
    if (matches.length > 0) return matches
  }
  const terms = normalized.split(/\s+/).filter(Boolean)
  const required = terms.filter((term) => term.startsWith("+") && term.length > 1).map((term) => term.slice(1))
  const optional = terms.filter((term) => !term.startsWith("+") || term.length <= 1)
  const scoring = required.length > 0 ? [...required, ...optional] : terms
  const patterns = new Map(scoring.map((term) => [term, new RegExp(`\\b${escapeRegExp(term)}\\b`)]))
  const candidates =
    required.length === 0
      ? deferred
      : deferred.filter((tool) => {
          const parsed = parseName(tool.name)
          const text = tool.description.toLowerCase()
          const hint = tool.searchHint?.toLowerCase() ?? ""
          return required.every((term) => {
            const pattern = patterns.get(term)!
            return (
              parsed.parts.includes(term) ||
              parsed.parts.some((part) => part.includes(term)) ||
              pattern.test(text) ||
              (hint.length > 0 && pattern.test(hint))
            )
          })
        })
  return candidates
    .map((tool) => score(tool, scoring, patterns))
    .filter((item) => item.score > 0)
    .toSorted((left, right) => right.score - left.score)
    .slice(0, maxResults)
    .map((item) => item.name)
}

function score(
  tool: { readonly name: string; readonly description: string; readonly searchHint?: string },
  terms: ReadonlyArray<string>,
  patterns: ReadonlyMap<string, RegExp>,
) {
  const parsed = parseName(tool.name)
  const text = tool.description.toLowerCase()
  const hint = tool.searchHint?.toLowerCase() ?? ""
  return {
    name: tool.name,
    score: terms.reduce((total, term) => {
      const pattern = patterns.get(term)!
      const nameScore = parsed.parts.includes(term)
        ? parsed.isMcp
          ? 12
          : 10
        : parsed.parts.some((part) => part.includes(term))
          ? parsed.isMcp
            ? 6
            : 5
          : parsed.full.includes(term) && total === 0
            ? 3
            : 0
      return total + nameScore + (hint.length > 0 && pattern.test(hint) ? 4 : 0) + (pattern.test(text) ? 2 : 0)
    }, 0),
  }
}

const make = (refresh?: (context: Tool.Context) => Effect.Effect<readonly ToolDefinition[] | undefined>) =>
  Tool.make({
    description: description(),
    alwaysLoad: true,
    input: Input,
    output: Output,
    execute: (input, context) =>
      Effect.gen(function* () {
        const tools = (refresh ? yield* refresh(context) : undefined) ?? context.tools ?? []
        return yield* Effect.promise(async () => {
          const deferred = tools.filter((tool) => tool.deferLoading === true)
          const select = input.query.match(/^select:(.+)$/i)
          const matches = select
            ? select[1]!
                .split(",")
                .map((item) => item.trim())
                .filter(Boolean)
                .flatMap((requested) => {
                  const tool =
                    deferred.find((item) => item.name.toLowerCase() === requested.toLowerCase()) ??
                    tools.find((item) => item.name.toLowerCase() === requested.toLowerCase())
                  return tool ? [tool.name] : []
                })
                .filter((item, index, all) => all.indexOf(item) === index)
            : await search(input.query, deferred, tools, input.max_results ?? 5)
          return { matches, query: input.query, total_deferred_tools: deferred.length }
        })
      }),
    toModelOutput: ({ output }) =>
      output.matches.length > 0
        ? output.matches.map((match) => ({ type: "tool-reference" as const, name: match }))
        : [{ type: "text", text: "No matching deferred tools found" }],
  })

export const tool = make()

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const mcp = yield* MCPTools.Service
    const registry = yield* ToolRegistry.Service
    const store = yield* SessionStore.Service
    yield* tools
      .register({
        [name]: make((context) =>
          Effect.gen(function* () {
            if (!mcp.waitForServers || !(yield* mcp.waitForServers(context.sessionID))) return
            const available = yield* registry.materializeForSession(
              context.sessionID,
              yield* store.permissions(context.sessionID),
            )
            return [
              ...(context.tools ?? []).filter((tool) => !tool.isMcp),
              ...available.definitions.filter((tool) => tool.isMcp),
            ]
          }),
        ),
      })
      .pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({
  name: "tool/tool-search",
  layer,
  deps: [ToolRegistry.node, MCPTools.node, SessionStore.node],
})
