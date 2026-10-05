import { expect, test } from "bun:test"
import { CopilotModels } from "@/plugin/github-copilot/models"

test("remote Copilot invalid prices and token limits cannot enter the model catalog", async () => {
  const model = {
    model_picker_enabled: true,
    id: "valid",
    name: "Valid",
    version: "valid-2026-01-01",
    billing: {
      token_prices: { batch_size: 1000000, default: { input_price: 100, output_price: 200, cache_price: 10 } },
    },
    capabilities: {
      family: "test",
      limits: { max_context_window_tokens: 128000, max_prompt_tokens: 120000, max_output_tokens: 8000 },
      supports: { streaming: true, tool_calls: true },
    },
  }
  const invalid = [
    ...[0, -1, 0.5, "overflow"].map((value) => ({
      ...model,
      id: "batch-" + value,
      billing: { token_prices: { ...model.billing.token_prices, batch_size: value } },
    })),
    ...["input_price", "output_price", "cache_price"].flatMap((key) =>
      [-1, "overflow"].map((value) => ({
        ...model,
        id: "price-" + key + value,
        billing: {
          token_prices: {
            ...model.billing.token_prices,
            default: { ...model.billing.token_prices.default, [key]: value },
          },
        },
      })),
    ),
    ...["max_context_window_tokens", "max_prompt_tokens", "max_output_tokens"].flatMap((key) =>
      [0, -1, 0.5, "overflow"].map((value) => ({
        ...model,
        id: key + value,
        capabilities: { ...model.capabilities, limits: { ...model.capabilities.limits, [key]: value } },
      })),
    ),
    {
      ...model,
      id: "computed-overflow",
      billing: { token_prices: { batch_size: 1, default: { input_price: 1e308, output_price: 1, cache_price: 0 } } },
    },
  ]
  const free = {
    ...model,
    id: "free",
    billing: { token_prices: { batch_size: 1000, default: { input_price: 0, output_price: 0, cache_price: 0 } } },
  }
  const unpriced = { ...model, id: "unpriced", model_picker_enabled: false, billing: undefined }
  const noContext = {
    ...model,
    id: "no-context",
    capabilities: { ...model.capabilities, limits: { max_prompt_tokens: 120000, max_output_tokens: 8000 } },
  }
  using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () =>
      new Response(
        JSON.stringify({ data: [model, free, unpriced, noContext, ...invalid] }).replaceAll('"overflow"', "1e999"),
        { headers: { "content-type": "application/json" } },
      ),
  })
  const result = await CopilotModels.get(server.url.origin)
  expect(Object.keys(result.models)).toEqual(["valid", "free", "unpriced", "no-context"])
  expect([...result.pickerEnabled]).toEqual(["valid", "free", "no-context"])
  expect(result.models.valid.cost).toEqual({ input: 1, output: 2, cache: { read: 0.1, write: 0 } })
  expect(result.models.free.cost).toEqual({ input: 0, output: 0, cache: { read: 0, write: 0 } })
  expect(result.models.unpriced.cost).toEqual({ input: 0, output: 0, cache: { read: 0, write: 0 } })
  expect(result.models["no-context"].limit.context).toBe(120000)
})
