import { afterEach, expect } from "bun:test"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { Effect, Predicate, Result, Schema } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ToolRegistry } from "@/tool/registry"
import { ToolJsonSchema } from "@/tool/json-schema"
import { ProviderTransform } from "@/provider/transform"
import { Provider } from "@/provider/provider"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { InstanceState } from "@/effect/instance-state"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { LocationServiceMap, locationServiceMapLayer } from "@opencode-ai/core/location-services"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { testEffect } from "../lib/effect"
import { TestConfig } from "../fixture/config"
import { TestInstance, disposeAllInstances } from "../fixture/fixture"

const it = testEffect(
  LayerNode.compile(LayerNode.group([ToolRegistry.node, Agent.node]), [
    [
      Config.node,
      TestConfig.layer({
        directories: () => InstanceState.directory.pipe(Effect.map((directory) => [path.join(directory, ".stodex")])),
      }),
    ],
    [RuntimeFlags.node, RuntimeFlags.layer({ experimentalBackgroundSubagents: false })],
    [LocationServiceMap.node, locationServiceMapLayer],
  ]),
)

afterEach(disposeAllInstances)

for (const shape of ["plain-reused", "metadata-reused", "recursive"] as const) {
  it.instance(
    `on-disk Zod ${shape} preserves local reference targets through provider schemas`,
    () =>
      Effect.gen(function* () {
        const instance = yield* TestInstance
        const directory = path.join(instance.directory, ".stodex", "tools")
        yield* Effect.promise(() => mkdir(directory, { recursive: true }))
        const file = path.join(directory, "reference.ts")
        const pluginTool = pathToFileURL(path.resolve(import.meta.dir, "../../../plugin/src/tool.ts")).href
        yield* Effect.promise(() =>
          Bun.write(
            file,
            [
              `import { tool } from ${JSON.stringify(pluginTool)}`,
              shape === "recursive"
                ? "const Node = tool.schema.object({ name: tool.schema.string(), get children() { return tool.schema.array(Node) } }); const args = { tree: Node }"
                : `const Point = tool.schema.object({ label: tool.schema.string() })${shape === "metadata-reused" ? '.meta({ id: "toolReferencePoint" })' : ""}; const args = { left: Point, right: Point }`,
              "export const nativeSchema = tool.schema.toJSONSchema(tool.schema.object(args), { io: 'input' })",
              "export default tool({ description: 'Zod reference regression', args, execute: async () => 'ok' })",
              "",
            ].join("\n"),
          ),
        )

        const registry = yield* ToolRegistry.Service
        const agents = yield* Agent.Service
        const loaded = (yield* registry.all()).find((item) => item.id === "reference")
        if (!loaded) throw new Error("actual custom tool did not load")
        const native = yield* Effect.promise(async () => {
          const module = await import(pathToFileURL(file).href)
          return module.nativeSchema as unknown
        })
        const valid =
          shape === "recursive"
            ? { tree: { name: "root", children: [{ name: "leaf", children: [] }] } }
            : { left: { label: "A" }, right: { label: "B" } }
        const invalid =
          shape === "recursive"
            ? { tree: { name: "root", children: [{ name: 42, children: [] }] } }
            : { left: { label: 42 }, right: { label: "B" } }
        expect(Result.isSuccess(Schema.decodeUnknownResult(loaded.parameters)(valid))).toBe(true)
        expect(Result.isSuccess(Schema.decodeUnknownResult(loaded.parameters)(invalid))).toBe(false)
        expect(Result.isSuccess(Schema.decodeUnknownResult(loaded.parameters)({}))).toBe(false)

        const agent = yield* agents.defaultInfo()
        const prompt = (yield* registry.tools({
          providerID: ProviderV2.ID.opencode,
          modelID: ModelV2.ID.make("test"),
          agent,
        })).find((item) => item.id === "reference")
        if (!prompt) throw new Error("actual registry.tools omitted custom tool")
        const output = ToolJsonSchema.fromTool(prompt)
        const stages: Array<{ name: string; schema: unknown }> = [
          { name: "native Zod", schema: native },
          { name: "registry.all", schema: loaded.jsonSchema },
          { name: "fromTool(registry.tools)", schema: output },
        ]
        for (const [providerID, npm] of [
          ["openai", "@ai-sdk/openai"],
          ["anthropic", "@ai-sdk/anthropic"],
          ["google", "@ai-sdk/google"],
          ["moonshotai", "@ai-sdk/openai-compatible"],
        ]) {
          const modalities = { text: true, audio: false, image: false, video: false, pdf: false }
          const model: Provider.Model = {
            id: ModelV2.ID.make("fixture"),
            providerID: ProviderV2.ID.make(providerID),
            api: { id: "fixture", npm, url: "http://127.0.0.1.invalid" },
            name: "Fixture",
            release_date: "2026-01-01",
            status: "active",
            capabilities: {
              temperature: true,
              reasoning: false,
              attachment: false,
              toolcall: true,
              input: modalities,
              output: modalities,
              interleaved: false,
            },
            cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
            limit: { context: 4096, output: 1024 },
            options: {},
            headers: {},
          }
          Schema.decodeUnknownSync(Provider.Model)(model)
          stages.push({ name: providerID, schema: ProviderTransform.schema(model, output) })
        }

        const expected =
          shape === "plain-reused"
            ? []
            : shape === "metadata-reused"
              ? [
                  { path: "#/properties/left", ref: "#/$defs/toolReferencePoint" },
                  { path: "#/properties/right", ref: "#/$defs/toolReferencePoint" },
                ]
              : [
                  { path: "#/properties/tree", ref: "#/$defs/__schema0" },
                  { path: "#/$defs/__schema0/properties/children/items", ref: "#/$defs/__schema0" },
                ]
        const target =
          shape === "recursive"
            ? {
                type: "object",
                properties: {
                  name: { type: "string" },
                  children: { type: "array", items: { $ref: "#/$defs/__schema0" } },
                },
                required: ["name", "children"],
              }
            : { type: "object", properties: { label: { type: "string" } }, required: ["label"] }
        for (const schema of [native, loaded.jsonSchema, output]) {
          expect(schema).toMatchObject({ $schema: "https://json-schema.org/draft/2020-12/schema" })
        }
        for (const stage of stages) {
          const refs = references(stage.schema)
          expect({ stage: stage.name, refs: refs.map((item) => ({ path: item.path, ref: item.ref })) }).toEqual({
            stage: stage.name,
            refs: expected,
          })
          for (const ref of refs) {
            expect({ stage: stage.name, path: ref.path, target: ref.target }).toMatchObject({
              stage: stage.name,
              path: ref.path,
              target,
            })
          }
          if (shape === "plain-reused") {
            expect(stage.schema).toMatchObject({
              type: "object",
              properties: { left: target, right: target },
              required: ["left", "right"],
            })
          }
        }
      }),
    30_000,
  )
}

function references(root: unknown) {
  const refs: Array<{ path: string; ref: string; target: unknown }> = []
  function visit(value: unknown, location: string) {
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${location}/${index}`))
      return
    }
    if (!Predicate.isObject(value)) return
    if (typeof value.$ref === "string") {
      const target =
        value.$ref === "#"
          ? root
          : value.$ref.startsWith("#/")
            ? value.$ref
                .slice(2)
                .split("/")
                .reduce((current, part) => {
                  if (!Predicate.isObjectOrArray(current)) return undefined
                  const key = decodeURIComponent(part).replace(/~1/g, "/").replace(/~0/g, "~")
                  return Object.getOwnPropertyDescriptor(current, key)?.value as unknown
                }, root)
            : undefined
      refs.push({ path: location, ref: value.$ref, target })
    }
    Object.entries(value).forEach(([key, item]) => visit(item, `${location}/${key}`))
  }
  visit(root, "#")
  return refs
}
