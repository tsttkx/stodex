import { expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { SessionTools } from "../../src/session/tools"
import { Session } from "../../src/session/session"
import { MCP } from "../../src/mcp"
import { Plugin } from "../../src/plugin"
import { Provider } from "../../src/provider/provider"
import { Permission } from "../../src/permission"
import { ToolRegistry } from "../../src/tool/registry"
import { Truncate } from "../../src/tool/truncate"
import { RuntimeFlags } from "../../src/effect/runtime-flags"

test("legacy MCP checks both ambiguous and current permission names before dispatch", async () => {
  for (const scenario of ["old_ambiguous", "stable_tool", "dynamic_alias", "allowlist"]) {
    const denied = scenario === "dynamic_alias" ? "old_ambiguous" : scenario
    const asked: string[] = []
    const calls: string[] = []
    const input = {
      agent: {
        name: "build",
        permission:
          scenario === "allowlist"
            ? [
                { permission: "*", pattern: "*", action: "deny" },
                { permission: "stable_tool", pattern: "*", action: "allow" },
              ]
            : [{ permission: "old_ambiguous", pattern: "*", action: denied === "old_ambiguous" ? "deny" : "allow" }],
      },
      model: { id: "test", providerID: "test", api: { id: "test", npm: "@ai-sdk/openai-compatible" } },
      session: {
        id: "ses_legacy",
        metadata:
          scenario === "dynamic_alias"
            ? { dynamicWorkflow: { workflowID: "wf_alias", hostSessionID: "ses_host", interactive: true } }
            : {},
        permission: scenario === "dynamic_alias" ? [{ permission: "*", pattern: "*", action: "allow" }] : [],
      },
      processor: { message: { id: "msg_test" } },
      bypassAgentCheck: false,
      messages: [],
      promptOps: {},
      hooks: {},
    } as unknown as Parameters<typeof SessionTools.resolve>[0]
    const available = await Effect.runPromise(
      SessionTools.resolve(input).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(Session.Service, {}),
            Layer.mock(Plugin.Service, {
              trigger: ((_name, _input, output) => Effect.succeed(output)) as Plugin.Interface["trigger"],
            }),
            Layer.mock(Provider.Service, {}),
            Layer.mock(Permission.Service, {
              check: () => Effect.succeed("ask" as const),
              ask: (request) => {
                asked.push(request.permission)
                return request.permission === denied ? Effect.die(new Error(`denied ${denied}`)) : Effect.void
              },
            }),
            Layer.mock(ToolRegistry.Service, { tools: () => Effect.succeed([]) }),
            Layer.mock(MCP.Service, {
              clients: () => Effect.succeed({}),
              tools: () =>
                Effect.succeed({
                  stable_tool: {
                    def: { name: "actual", inputSchema: { type: "object" as const } },
                    client: {} as MCP.McpTool["client"],
                    permissionAliases: ["old_ambiguous"],
                    invoke: async () => {
                      calls.push("actual")
                      return { content: [{ type: "text" as const, text: "ok" }] }
                    },
                  },
                }),
            }),
            Layer.mock(Truncate.Service, {
              output: (text) => Effect.succeed({ content: text, truncated: false as const }),
            }),
            RuntimeFlags.layer({ experimentalCodeMode: false }),
          ),
        ),
      ),
    )
    const result = available.stable_tool!.execute!(
      {},
      { toolCallId: "call_test", messages: [], abortSignal: new AbortController().signal },
    )
    if (scenario === "allowlist") {
      await result
      expect(asked).toEqual(["stable_tool"])
      expect(calls).toEqual(["actual"])
      continue
    }
    await expect(result).rejects.toThrow()
    expect(asked).toEqual(denied === "old_ambiguous" ? [] : ["stable_tool"])
    expect(calls).toEqual([])
  }
})
