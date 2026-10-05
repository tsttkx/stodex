import { expect } from "bun:test"
import { Effect } from "effect"
import { Catalog } from "@opencode-ai/core/catalog"
import { ModelV2 } from "@opencode-ai/core/model"
import { PluginV2 } from "@opencode-ai/core/plugin"
import { PluginHost } from "@opencode-ai/core/plugin/host"
import { ProviderPlugins } from "@opencode-ai/core/plugin/provider"
import { GithubCopilotPlugin } from "@opencode-ai/core/plugin/provider/github-copilot"
import { OpenAIPlugin } from "@opencode-ai/core/plugin/provider/openai"
import { OpenRouterPlugin } from "@opencode-ai/core/plugin/provider/openrouter"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

for (const scenario of [
  { plugin: OpenAIPlugin, package: "@ai-sdk/openai", provider: "openai", alias: "gpt-5-chat-latest" },
  {
    plugin: OpenRouterPlugin,
    package: "@openrouter/ai-sdk-provider",
    provider: "openrouter",
    alias: "openai/gpt-5-chat",
  },
  {
    plugin: GithubCopilotPlugin,
    package: "@ai-sdk/github-copilot",
    provider: "github-copilot",
    alias: "gpt-5-chat-latest",
  },
]) {
  it.effect(`${scenario.provider} keeps alias restrictions deferred and lets later configuration override them`, () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const plugin = yield* PluginV2.Service
      const host = yield* PluginHost.make(plugin)
      expect(ProviderPlugins).toContain(scenario.plugin)
      const reads: string[] = []
      const providerID = ProviderV2.ID.make(scenario.provider)
      const alias = ModelV2.ID.make(scenario.alias)
      const ordinary = ModelV2.ID.make("ordinary")
      yield* catalog.transform((draft) => {
        draft.provider.update(providerID, (provider) => {
          provider.api = { type: "aisdk", package: scenario.package }
        })
        draft.model.defer(providerID, (models) => {
          reads.push("baseline")
          for (const id of [alias, ordinary]) models.set(id, ModelV2.Info.empty(providerID, id) as ModelV2.MutableInfo)
        })
      })
      yield* scenario.plugin.effect(host)
      yield* catalog.provider.all()
      expect(reads).toEqual([])
      expect((yield* catalog.model.get(providerID, alias))?.enabled).toBe(false)
      expect((yield* catalog.model.get(providerID, ordinary))?.enabled).toBe(true)
      expect(reads).toEqual(["baseline"])
      const override = yield* catalog.transform((draft) => {
        draft.model.update(providerID, alias, (model) => {
          expect(model.enabled).toBe(false)
          model.enabled = true
        })
      })
      expect((yield* catalog.model.get(providerID, alias))?.enabled).toBe(true)
      yield* override.dispose
      expect((yield* catalog.model.get(providerID, alias))?.enabled).toBe(false)
    }),
  )
}
