import { expect, test } from "bun:test"
import { CopilotModels } from "@/plugin/github-copilot/models"

test("Copilot retains model IDs and reasoning variants that match prototype properties", async () => {
  const ids = ["constructor", "__proto__", "toString", "ordinary"]
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return Response.json({
        data: ids.map((id) => ({
          id,
          name: id,
          version: `${id}-2026-01-01`,
          model_picker_enabled: true,
          supported_endpoints: ["/responses"],
          capabilities: {
            family: "test",
            limits: { max_prompt_tokens: 4096, max_output_tokens: 1024 },
            supports: { tool_calls: true, reasoning_effort: ["__proto__", "high"] },
          },
        })),
      })
    },
  })
  try {
    const result = await CopilotModels.get(server.url.origin)
    expect(Object.keys(result.models).sort()).toEqual(ids.toSorted())
    expect([...result.pickerEnabled].sort()).toEqual(ids.toSorted())
    for (const id of ids) {
      expect(Object.hasOwn(result.models, id)).toBe(true)
      expect(result.models[id].api.id).toBe(id)
      expect(Object.keys(result.models[id].variants ?? {}).sort()).toEqual(["__proto__", "high"])
      expect(result.models[id].variants?.["__proto__"].reasoningEffort).toBe("__proto__")
    }
  } finally {
    await server.stop(true)
  }
})
