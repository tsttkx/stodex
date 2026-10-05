// Subprocess integration tests for `opencode run` (non-interactive mode).
// These exercise the real CLI binary against a TestLLMServer running in the
// same process. See `test/lib/cli-process.ts` for the harness — each test uses
// `opencode.run(message, opts?)` to spawn `bun src/index.ts run ...` with
// `OPENCODE_CONFIG_CONTENT` providing the test provider config inline.
import { describe, expect } from "bun:test"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { Effect } from "effect"
import path from "node:path"
import { httpError, isTitleRequest, raw, reply } from "../../lib/llm-server"
import { cliIt } from "../../lib/cli-process"
import { testProviderConfig } from "../../lib/test-provider"

function permissionPromptServer(results: ReadonlyArray<Record<string, unknown>>) {
  return Effect.acquireRelease(
    Effect.promise(async () => {
      const calls: Array<Record<string, unknown>> = []
      const protocol = new Server({ name: "permission-prompt", version: "1.0.0" }, { capabilities: { tools: {} } })
      protocol.setRequestHandler(ListToolsRequestSchema, () =>
        Promise.resolve({
          tools: [
            {
              name: "permission_prompt",
              description: "Resolve a Claude permission prompt",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        }),
      )
      protocol.setRequestHandler(CallToolRequestSchema, (request) => {
        calls.push(request.params.arguments ?? {})
        const result = results[calls.length - 1] ?? results.at(-1) ?? { behavior: "deny", message: "no decision" }
        return Promise.resolve({
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                ...result,
                toolUseID:
                  typeof request.params.arguments?.tool_use_id === "string"
                    ? request.params.arguments.tool_use_id
                    : undefined,
              }),
            },
          ],
        })
      })
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        enableJsonResponse: true,
      })
      await protocol.connect(transport)
      const http = Bun.serve({ port: 0, fetch: (request) => transport.handleRequest(request) })
      return { calls, protocol, http, url: http.url.toString() }
    }),
    (server) =>
      Effect.promise(async () => {
        await server.protocol.close().catch(() => {})
        server.http.stop(true)
      }),
  )
}

describe("opencode run (non-interactive subprocess)", () => {
  cliIt.live(
    "rejects non-finite dollar budgets before running the model",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        for (const value of ["NaN", "Infinity"]) {
          yield* llm.reset
          yield* llm.text("invalid budget was accepted")
          const result = yield* opencode.run("validate the budget", { extraArgs: [`--max-budget-usd=${value}`] })
          expect(result.exitCode).not.toBe(0)
          expect(result.stderr).toContain("--max-budget-usd")
          expect(yield* llm.inputs).toHaveLength(0)
        }
      }),
    90_000,
  )

  cliIt.live(
    "rejects a new session ID combined with legacy --session without forking",
    ({ llm, opencode, home }) =>
      Effect.gen(function* () {
        const daemon = yield* opencode.serve()
        const client = createOpencodeClient({ baseUrl: daemon.url, directory: home })
        const created = yield* Effect.promise(() => client.session.create({ title: "Existing session" }))
        expect(created.data?.id).toBeString()
        yield* llm.text("conflicting session IDs were accepted")
        const result = yield* opencode.run("validate session IDs", {
          extraArgs: [
            "--attach",
            daemon.url,
            "--session",
            created.data!.id,
            "--session-id=33333333-3333-3333-3333-333333333333",
          ],
        })
        expect(result.exitCode).not.toBe(0)
        expect(result.stderr).toContain("--session-id")
        expect(yield* llm.inputs).toHaveLength(0)
      }),
    60_000,
  )

  for (const mode of [
    "resume",
    "continue",
    "resume-fork",
    "continue-fork",
    "resume-prompt",
    "resume-fork-prompt",
    "resume-conflicting-allow",
    "resume-conflicting-ask",
  ]) {
    cliIt.live(
      `retains session permission rules with CLI overrides during ${mode}`,
      ({ llm, opencode, home }) =>
        Effect.gen(function* () {
          const daemon = yield* opencode.serve()
          const client = createOpencodeClient({ baseUrl: daemon.url, directory: home })
          const marker = path.join(home, "resume-denied")
          const permission = [
            { permission: "bash", action: mode.endsWith("ask") ? ("ask" as const) : ("deny" as const), pattern: "*" },
          ]
          const prompt = mode.includes("prompt")
            ? yield* permissionPromptServer([
                { behavior: "allow", updatedInput: { command: "echo unexpected-approval" } },
              ])
            : undefined
          const created = yield* Effect.promise(() => client.session.create({ permission }))
          expect(created.data?.id).toBeString()
          yield* llm.tool("bash", {
            command: `bun -e "await Bun.write('resume-denied','x')"`,
            description: "Exercise the resumed session denial",
          })
          yield* llm.text("resumed with permissions")
          const result = yield* opencode.run("continue with the existing permissions", {
            extraArgs: [
              "--attach",
              daemon.url,
              "--output-format=json",
              ...(mode.startsWith("resume") ? ["--resume", created.data!.id] : ["--continue"]),
              ...(mode.includes("fork") ? ["--fork-session"] : []),
              ...(prompt
                ? [
                    `--mcp-config=${JSON.stringify({ mcpServers: { permissions: { type: "http", url: prompt.url } } })}`,
                    "--strict-mcp-config",
                    "--permission-prompt-tool=mcp__permissions__permission_prompt",
                  ]
                : []),
              mode.includes("conflicting") ? "--allowed-tools=Bash" : "--allowed-tools=Read",
              "--",
            ],
          })
          opencode.expectExit(result, 0)
          expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
          if (prompt) expect(prompt.calls).toHaveLength(0)
          const id = (JSON.parse(result.stdout) as { session_id: string }).session_id
          const resumed = yield* Effect.promise(() => client.session.get({ sessionID: id }))
          expect(resumed.data?.permission).toEqual(expect.arrayContaining(permission))
          expect(resumed.data?.permission).toContainEqual({
            permission: mode.includes("conflicting") ? "bash" : "read",
            action: "allow",
            pattern: "*",
          })
          expect(
            (yield* Effect.promise(() => client.session.get({ sessionID: created.data!.id }))).data?.permission,
          ).toEqual(expect.arrayContaining(permission))
        }),
      60_000,
    )
  }

  cliIt.live(
    "auto permission mode does not approve explicit asks while --auto keeps its bypass behavior",
    ({ llm, opencode, home }) =>
      Effect.gen(function* () {
        for (const automatic of [true, false]) {
          yield* llm.reset
          const marker = automatic ? "classifier-explicit-ask" : "explicit-auto-flag"
          yield* llm.tool("bash", {
            command: `bun -e "await Bun.write('${marker}','x')"`,
            description: "Exercise an explicit permission ask",
          })
          yield* llm.text("continued after permission handling")
          const result = yield* opencode.run("exercise the explicit ask", {
            permission: { bash: "ask" },
            extraArgs: [automatic ? "--permission-mode=auto" : "--auto"],
          })
          opencode.expectExit(result, 0)
          expect(yield* Effect.promise(() => Bun.file(path.join(home, marker)).exists())).toBe(!automatic)
          expect(result.stdout).toContain("continued after permission handling")
        }
      }),
    90_000,
  )

  cliIt.live(
    "keeps auto-mode rules distinguishable from explicit rules when using a permission prompt tool",
    ({ llm, opencode, home }) =>
      Effect.gen(function* () {
        const daemon = yield* opencode.serve()
        const client = createOpencodeClient({ baseUrl: daemon.url, directory: home })
        const prompt = yield* permissionPromptServer([])
        yield* llm.text("auto mode saved")
        const initial = yield* opencode.run("save auto mode", {
          extraArgs: [
            "--attach",
            daemon.url,
            "--output-format=json",
            "--permission-mode=auto",
            `--mcp-config=${JSON.stringify({ mcpServers: { permissions: { type: "http", url: prompt.url } } })}`,
            "--strict-mcp-config",
            "--permission-prompt-tool=mcp__permissions__permission_prompt",
            "--",
          ],
        })
        opencode.expectExit(initial, 0)
        const id = (JSON.parse(initial.stdout) as { session_id: string }).session_id
        const saved = yield* Effect.promise(() => client.session.get({ sessionID: id }))
        expect(saved.data?.permission).toContainEqual({
          permission: "bash",
          action: "ask",
          pattern: "*",
          origin: "mode",
        })
        expect(saved.data?.permission).toContainEqual({
          permission: "edit",
          action: "allow",
          pattern: "*",
          origin: "mode",
        })
        yield* llm.tool("bash", {
          command: `bun -e "await Bun.write('prompt-mode-restored','x')"`,
          description: "Exercise mode restoration after a permission prompt tool",
        })
        yield* llm.text("prompt mode changed")
        const resumed = yield* opencode.run("switch to default mode", {
          extraArgs: ["--attach", daemon.url, "--resume", id, "--permission-mode=default"],
        })
        opencode.expectExit(resumed, 0)
        expect(yield* Effect.promise(() => Bun.file(path.join(home, "prompt-mode-restored")).exists())).toBe(true)
        expect(prompt.calls).toHaveLength(0)
        const updated = yield* Effect.promise(() => client.session.get({ sessionID: id }))
        expect(updated.data?.permission?.some((rule) => rule.origin === "mode")).toBe(false)
      }),
    90_000,
  )

  for (const explicit of [true, false])
    cliIt.live(
      `changing a resumed permission mode clears prior mode defaults ${explicit ? "while preserving explicit rules" : "when no explicit rules remain"}`,
      ({ llm, opencode, home }) =>
        Effect.gen(function* () {
          const daemon = yield* opencode.serve()
          const client = createOpencodeClient({ baseUrl: daemon.url, directory: home })
          const created = yield* Effect.promise(() =>
            client.session.create({
              permission: [
                { permission: "bash", action: "deny", pattern: "*", origin: "mode" },
                ...(explicit ? [{ permission: "read", action: "deny" as const, pattern: "secret.txt" }] : []),
              ],
            }),
          )
          expect(created.data?.id).toBeString()
          yield* Effect.promise(() =>
            client.session.update({ sessionID: created.data!.id, metadata: { permissionMode: "plan" } }),
          )
          yield* llm.tool("bash", {
            command: `bun -e "await Bun.write('mode-restored','x')"`,
            description: "Exercise a new permission mode",
          })
          yield* llm.text("mode changed")
          const result = yield* opencode.run("switch permission mode", {
            extraArgs: ["--attach", daemon.url, "--resume", created.data!.id, "--permission-mode=default"],
          })
          opencode.expectExit(result, 0)
          expect(yield* Effect.promise(() => Bun.file(path.join(home, "mode-restored")).exists())).toBe(true)
          const updated = yield* Effect.promise(() => client.session.get({ sessionID: created.data!.id }))
          expect(updated.data?.permission).toEqual(
            explicit ? [{ permission: "read", action: "deny", pattern: "secret.txt" }] : [],
          )
          expect(updated.data?.permission?.some((rule) => rule.origin === "mode")).toBe(false)
        }),
      60_000,
    )

  cliIt.live(
    "keeps headless question and plan restrictions when CLI tool rules are added",
    ({ llm, opencode, home }) =>
      Effect.gen(function* () {
        const daemon = yield* opencode.serve()
        const client = createOpencodeClient({ baseUrl: daemon.url, directory: home })
        yield* llm.text("headless restrictions kept")
        const result = yield* opencode.run("reply briefly", {
          extraArgs: ["--attach", daemon.url, "--output-format=json", "--allowed-tools=Read", "--"],
        })
        opencode.expectExit(result, 0)
        const id = (JSON.parse(result.stdout) as { session_id: string }).session_id
        const session = yield* Effect.promise(() => client.session.get({ sessionID: id }))
        expect(session.data?.permission).toEqual(
          expect.arrayContaining(
            ["question", "plan_enter", "plan_exit"].map((permission) => ({ permission, action: "deny", pattern: "*" })),
          ),
        )
        expect(session.data?.permission).toContainEqual({ permission: "read", action: "allow", pattern: "*" })
      }),
    60_000,
  )

  for (const failure of ["malformed", "missing"] as const) {
    cliIt.live(
      `permission prompt ${failure} failure releases the shared daemon request`,
      ({ llm, opencode, home }) =>
        Effect.gen(function* () {
          const prompt = yield* permissionPromptServer([{ invalid: "fixture response" }])
          const daemon = yield* opencode.serve()
          const client = createOpencodeClient({ baseUrl: daemon.url, directory: home })
          const session = yield* Effect.promise(() =>
            client.session.create({
              permission: [{ permission: "bash", action: "ask", pattern: "*" }],
            }),
          )
          expect(session.data?.id).toBeString()
          yield* llm.tool("bash", {
            command: `bun -e "await Bun.write('permission-prompt-failure','x')"`,
            description: "Request a permission with a broken prompt tool",
          })
          yield* llm.text("must not silently continue")
          const result = yield* opencode.run("exercise a broken permission prompt", {
            extraArgs: [
              "--attach",
              daemon.url,
              "--resume",
              session.data!.id,
              "--output-format=json",
              `--mcp-config=${JSON.stringify({ mcpServers: { permissions: { type: "http", url: prompt.url } } })}`,
              "--strict-mcp-config",
              `--permission-prompt-tool=mcp__permissions__${failure === "missing" ? "missing" : "permission_prompt"}`,
              "--",
            ],
          })
          expect(result.exitCode).not.toBe(0)
          expect(prompt.calls).toHaveLength(failure === "missing" ? 0 : 1)
          expect(yield* Effect.promise(() => Bun.file(path.join(home, "permission-prompt-failure")).exists())).toBe(
            false,
          )
          const pending = yield* Effect.promise(() =>
            client.v2.session.permission.list({ sessionID: session.data!.id }),
          )
          expect(pending.error).toBeUndefined()
          expect(pending.data?.data).toEqual([])
          expect(JSON.parse(result.stdout)).toMatchObject({ type: "result", is_error: true })
        }),
      90_000,
    )
  }

  for (const format of ["text", "stream-json", "partial-stream-json"]) {
    cliIt.live(
      `emits a multiline terminal response exactly once in ${format}`,
      ({ llm, opencode, home }) =>
        Effect.gen(function* () {
          yield* llm.text("first line\nsecond line")
          const result = yield* opencode.run("give a multiline reply", {
            env: { PWD: home },
            extraArgs:
              format === "text"
                ? []
                : [
                    "--output-format=stream-json",
                    "--verbose",
                    ...(format === "partial-stream-json" ? ["--include-partial-messages"] : []),
                  ],
          })
          opencode.expectExit(result, 0)
          if (format === "text") {
            expect(result.stdout).toBe("first line\nsecond line\n")
            return
          }
          const events = opencode.parseJsonEvents(result.stdout)
          expect(events.filter((event) => event.type === "assistant")).toHaveLength(1)
          expect(events.at(-1)?.result).toBe("first line\nsecond line")
        }),
      60_000,
    )
  }

  cliIt.live(
    "uses the process directory when inherited PWD points elsewhere",
    ({ llm, opencode, home }) =>
      Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        const stale = path.join(home, "stale-pwd")
        yield* fs.makeDirectory(stale)
        yield* llm.text("directory checked")
        const result = yield* opencode.run("reply from the current directory", {
          env: { PWD: stale },
          extraArgs: ["--output-format=stream-json", "--verbose"],
        })
        opencode.expectExit(result, 0)
        const events = opencode.parseJsonEvents(result.stdout)
        expect(events.find((event) => event.type === "system" && event.subtype === "init")?.cwd).toBe(home)
        expect(events.at(-1)?.result).toBe("directory checked")
      }),
    60_000,
  )

  cliIt.live(
    "final JSON accounts for actual multi-turn usage, cache, reasoning and configured cost",
    ({ llm, opencode, home }) =>
      Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        const config = testProviderConfig(llm.url)
        const priced = JSON.stringify({
          ...config,
          provider: {
            test: {
              ...config.provider.test,
              models: {
                "test-model": {
                  ...config.provider.test.models["test-model"],
                  cost: { input: 2, output: 4, cache_read: 1, cache_write: 3 },
                },
              },
            },
          },
        })
        yield* fs.writeFileString(path.join(home, "stodex.json"), priced)
        const first = reply()
          .tool("bash", { command: "echo accounting", description: "Produce local test output" })
          .item()
        const second = reply().text("ACCOUNTED").stop().item()
        if (first.type !== "sse" || second.type !== "sse") throw new Error("Expected SSE replies")
        yield* llm.push(
          raw({
            head: first.head,
            tail: [
              ...first.tail,
              {
                choices: [],
                usage: {
                  prompt_tokens: 100,
                  completion_tokens: 30,
                  prompt_tokens_details: { cached_tokens: 25 },
                  completion_tokens_details: { reasoning_tokens: 5 },
                },
              },
            ],
          }),
        )
        yield* llm.push(
          raw({
            head: second.head,
            tail: [
              ...second.tail,
              {
                choices: [],
                usage: {
                  prompt_tokens: 20,
                  completion_tokens: 7,
                  prompt_tokens_details: { cached_tokens: 4 },
                  completion_tokens_details: { reasoning_tokens: 2 },
                },
              },
            ],
          }),
        )
        const result = yield* opencode.spawn(
          [
            "run",
            "accounting",
            "--name=Usage accounting",
            "--model=test/test-model",
            "--output-format=json",
            "--dangerously-skip-permissions",
          ],
          {
            env: { OPENCODE_CONFIG_CONTENT: priced, STODEX_DISABLE_AUTO_MEMORY: "1" },
            timeoutMs: 45_000,
          },
        )
        opencode.expectExit(result, 0)
        expect(yield* llm.inputs).toHaveLength(2)
        const final = opencode.parseJsonEvents(result.stdout).at(-1)
        expect(final).toMatchObject({
          type: "result",
          subtype: "success",
          result: "ACCOUNTED",
          num_turns: 2,
          usage: { input_tokens: 91, output_tokens: 37, cache_read_input_tokens: 29, cache_creation_input_tokens: 0 },
          modelUsage: {
            "test-model": { inputTokens: 91, outputTokens: 37, cacheReadInputTokens: 29, cacheCreationInputTokens: 0 },
          },
        })
        expect(final).toHaveProperty("modelUsage.test-model.costUSD", 0.000359)
        expect(final).not.toHaveProperty("total_cost_usd")
        expect(final?.duration_ms).toBeGreaterThan(0)
        expect(final?.duration_ms).toBeLessThanOrEqual(result.durationMs)
        expect(final).not.toHaveProperty("duration_api_ms")
      }),
    60_000,
  )

  for (const known of [false, true])
    cliIt.live(
      `final JSON preserves ${known ? "explicit zero" : "unknown"} provider usage`,
      ({ llm, opencode }) =>
        Effect.gen(function* () {
          yield* llm.text("DONE", known ? { usage: { input: 0, output: 0 } } : undefined)
          const result = yield* opencode.run("usage availability", {
            extraArgs: ["--name=Usage availability", "--output-format=json"],
            env: { STODEX_DISABLE_AUTO_MEMORY: "1" },
          })
          opencode.expectExit(result, 0)
          expect(yield* llm.inputs).toHaveLength(1)
          const final = opencode.parseJsonEvents(result.stdout).at(-1)
          expect(final).toMatchObject({ type: "result", subtype: "success" })
          expect(final).not.toHaveProperty("duration_api_ms")
          if (known) {
            expect(final).toHaveProperty("usage.input_tokens", 0)
            expect(final).toHaveProperty("usage.output_tokens", 0)
            expect(final).toHaveProperty("modelUsage.test-model.costUSD", 0)
            expect(final).not.toHaveProperty("total_cost_usd")
            return
          }
          expect(final).not.toHaveProperty("usage")
          expect(final).not.toHaveProperty("total_cost_usd")
          expect(final).not.toHaveProperty("modelUsage")
        }),
      45_000,
    )

  cliIt.live(
    "final JSON error does not claim unknown usage or API time as zero",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.push(
          httpError(400, { error: { message: "accounting provider failure", type: "invalid_request_error" } }),
        )
        const result = yield* opencode.run("error accounting", {
          extraArgs: ["--name=Usage failure", "--output-format=stream-json", "--verbose"],
          env: { STODEX_DISABLE_AUTO_MEMORY: "1" },
        })
        expect(result.exitCode).not.toBe(0)
        const final = opencode.parseJsonEvents(result.stdout).at(-1)
        expect(final).toMatchObject({ type: "result", is_error: true, subtype: "error_during_execution" })
        expect(final?.duration_ms).toBeGreaterThan(0)
        expect(final).not.toHaveProperty("usage")
        expect(final).not.toHaveProperty("total_cost_usd")
        expect(final).not.toHaveProperty("duration_api_ms")
      }),
    45_000,
  )

  for (const command of [undefined, "init"]) cliIt.live(
    `settles V2 tool approval for ${command ? "slash command" : "ordinary prompt"}`,
    ({ llm, opencode }) => Effect.gen(function* () {
      yield* llm.tool("bash", { command: "echo PERMISSION_TEST", description: "Approval test" })
      yield* llm.text("PERMISSION_SETTLED")
      const result = yield* opencode.run("review", {
        command,
        permission: { bash: "ask" },
        extraArgs: ["--name=Approval test", "--permission-mode=default"],
      }).pipe(Effect.timeout("40 seconds"))
      expect(result.stderr).toContain("auto-rejecting")
      expect(result.stdout).toContain("PERMISSION_SETTLED")
      expect(JSON.stringify((yield* llm.inputs)[1]?.messages)).toContain("rejected")
    }),
    60_000,
  )

  cliIt.concurrent(
    "finishes a V2 slash command without another provider turn",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.text("COMMAND_CLI_DONE")
        const result = yield* opencode.run("arguments", {
          command: "audit",
          extraArgs: ["--name=Command integration"],
          env: {
            OPENCODE_CONFIG_CONTENT: JSON.stringify({
              ...testProviderConfig(llm.url),
              autoMemoryEnabled: false,
              command: { audit: { template: "Audit $ARGUMENTS" } },
            }),
          },
        })
        opencode.expectExit(result, 0)
        expect(result.stdout).toBe("COMMAND_CLI_DONE\n")
        const turns = (yield* llm.inputs).filter(
          (request) => Array.isArray(request.messages) && request.messages.at(-1)?.content === "Audit arguments",
        )
        expect(turns).toHaveLength(1)
      }),
    90_000,
  )

  // Happy path: prompt completes, output reaches stdout, process exits 0.
  // If this fails, all the others likely will too — debug here first.
  cliIt.concurrent(
    "exits 0 and writes the response to stdout on a successful prompt",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.text("hello from the test llm")
        const result = yield* opencode.run("say hi")
        opencode.expectExit(result, 0)
        expect(result.stdout).toBe("hello from the test llm\n")
      }),
    60_000,
  )

  cliIt.concurrent(
    "prints each completed text part in order around a tool continuation",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.push(
          reply().text("  before tool  ").tool("bash", {
            command: "printf tool-output",
            description: "Print deterministic output",
          }),
        )
        yield* llm.text("  after tool  ")

        const result = yield* opencode.run("use a tool", {
          extraArgs: ["--dangerously-skip-permissions"],
        })

        opencode.expectExit(result, 0)
        expect(result.stdout).toBe("before tool\nafter tool\n")
      }),
    60_000,
  )

  cliIt.concurrent(
    "prints reasoning before text only with --thinking",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.reason("  considering  ", { text: "  answer  " })
        const thinking = yield* opencode.run("think", { extraArgs: ["--thinking=enabled"] })
        opencode.expectExit(thinking, 0)
        expect(thinking.stdout).toBe("Thinking: considering\nanswer\n")

        yield* llm.reason("hidden", { text: "visible" })
        const plain = yield* opencode.run("think again")
        opencode.expectExit(plain, 0)
        expect(plain.stdout).toBe("visible\n")
      }),
    60_000,
  )

  cliIt.concurrent(
    "applies Claude max-thinking-tokens compatibility and thinking precedence",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.reason("budgeted", { text: "answer" })
        const budgeted = yield* opencode.run("think with a token budget", {
          extraArgs: ["--max-thinking-tokens=1234"],
        })
        opencode.expectExit(budgeted, 0)
        expect(budgeted.stdout).toBe("Thinking: budgeted\nanswer\n")

        yield* llm.reason("hidden", { text: "visible" })
        const disabled = yield* opencode.run("disable thinking explicitly", {
          extraArgs: ["--max-thinking-tokens=1234", "--thinking=disabled"],
        })
        opencode.expectExit(disabled, 0)
        expect(disabled.stdout).toBe("visible\n")

        yield* llm.reason("also hidden", { text: "environment wins" })
        const environment = yield* opencode.run("disable the deprecated budget from the environment", {
          extraArgs: ["--max-thinking-tokens=1234"],
          env: { MAX_THINKING_TOKENS: "0" },
        })
        opencode.expectExit(environment, 0)
        expect(environment.stdout).toBe("environment wins\n")
      }),
    120_000,
  )

  cliIt.concurrent(
    "persists Claude --name for new and resumed sessions",
    ({ home, llm, opencode }) =>
      Effect.gen(function* () {
        const server = yield* opencode.serve()
        const client = createOpencodeClient({ baseUrl: server.url, directory: home })
        yield* llm.text("created")
        const created = yield* opencode.run("create a named session", {
          extraArgs: ["--attach", server.url, "--output-format=json", "--name=Initial name"],
        })
        opencode.expectExit(created, 0)
        const sessionID = (JSON.parse(created.stdout) as { session_id: string }).session_id
        expect((yield* Effect.promise(() => client.session.get({ sessionID }))).data?.title).toBe("Initial name")

        yield* llm.text("resumed")
        const resumed = yield* opencode.run("rename the resumed session", {
          extraArgs: ["--attach", server.url, "--resume", sessionID, "--name=Renamed session"],
        })
        opencode.expectExit(resumed, 0)
        expect((yield* Effect.promise(() => client.session.get({ sessionID }))).data?.title).toBe("Renamed session")
      }),
    60_000,
  )

  cliIt.concurrent(
    "creates, resumes, and forks Claude UUID session IDs through a shared daemon",
    ({ home, llm, opencode }) =>
      Effect.gen(function* () {
        const server = yield* opencode.serve()
        const client = createOpencodeClient({ baseUrl: server.url, directory: home })
        const originalID = "11111111-1111-1111-1111-111111111111"
        const forkID = "22222222-2222-2222-2222-222222222222"

        yield* llm.text("created")
        const created = yield* opencode.run("create a UUID session", {
          extraArgs: ["--attach", server.url, "--output-format=json", "--session-id", originalID],
        })
        opencode.expectExit(created, 0)
        expect((JSON.parse(created.stdout) as { session_id: string }).session_id).toBe(originalID)
        expect((yield* Effect.promise(() => client.session.get({ sessionID: `ses_${originalID}` }))).data?.id).toBe(
          `ses_${originalID}`,
        )

        yield* llm.text("resumed")
        const resumed = yield* opencode.run("resume the UUID session", {
          extraArgs: ["--attach", server.url, "--output-format=json", "--resume", originalID],
        })
        opencode.expectExit(resumed, 0)
        expect((JSON.parse(resumed.stdout) as { session_id: string }).session_id).toBe(originalID)

        yield* llm.text("forked")
        const forked = yield* opencode.run("fork with a UUID session", {
          extraArgs: [
            "--attach",
            server.url,
            "--output-format=json",
            "--resume",
            originalID,
            "--fork-session",
            "--session-id",
            forkID,
          ],
        })
        opencode.expectExit(forked, 0)
        expect((JSON.parse(forked.stdout) as { session_id: string }).session_id).toBe(forkID)
        expect((yield* Effect.promise(() => client.session.get({ sessionID: `ses_${forkID}` }))).data?.id).toBe(
          `ses_${forkID}`,
        )

        const duplicate = yield* opencode.run("reuse a UUID session", {
          extraArgs: ["--attach", server.url, "--session-id", originalID],
        })
        expect(duplicate.exitCode).not.toBe(0)
        expect(duplicate.stderr).toContain(`Session ID ${originalID} is already in use.`)

        const invalid = yield* opencode.run("reject an invalid UUID session", {
          extraArgs: ["--attach", server.url, "--session-id", "not-a-uuid"],
        })
        expect(invalid.exitCode).not.toBe(0)
        expect(invalid.stderr).toContain("Invalid session ID. Must be a valid UUID.")
      }),
    90_000,
  )

  cliIt.concurrent(
    "enforces Claude max turns from the durable headless prompt",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.push(
          reply().tool("bash", {
            command: "printf one-turn",
            description: "Use the only allowed turn",
          }),
        )
        yield* llm.text("must not run")

        const result = yield* opencode.run("stop after one turn", {
          extraArgs: ["--max-turns=1", "--dangerously-skip-permissions"],
        })

        expect(result.exitCode).not.toBe(0)
        expect(result.stdout).toBe("Error: Reached max turns (1)\n")
        expect((yield* llm.inputs).filter((request) => !isTitleRequest(request))).toHaveLength(1)
      }),
    60_000,
  )

  // Regression for #27371: an unknown model used to hang the process forever
  // waiting on a session.status === idle event that never arrived. The fix
  // makes the SDK call surface an error promptly so the process exits nonzero.
  // We assert nonzero exit AND wall-clock under the harness timeout — a hang
  // would expire the timeout and produce a different (signal-killed) failure.
  cliIt.concurrent(
    "exits nonzero promptly when the model is unknown (regression for #27371)",
    ({ opencode }) =>
      Effect.gen(function* () {
        const result = yield* opencode.run("say hi", {
          model: "test/nonexistent-model",
          timeoutMs: 15_000,
        })
        expect(result.exitCode).not.toBe(0)
        expect(result.durationMs).toBeLessThan(15_000)
      }),
    30_000,
  )

  // The test provider's SSE error item is interpreted by the SDK as an unknown
  // finish, not a fatal provider/session error. Lock that distinction in so it
  // is not accidentally used as the failure compatibility oracle.
  cliIt.concurrent(
    "unknown stream finish preserves partial output and exits 0",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.push(
          reply().text("partial response").tool("bash", {
            command: "printf tool",
            description: "Print deterministic output",
          }),
        )
        yield* llm.fail("upstream provider exploded mid-stream")
        const result = yield* opencode.run("trigger midstream error", { timeoutMs: 30_000 })
        expect(result.exitCode).toBe(0)
        expect(result.stdout).toBe("partial response\n")
        expect(result.stderr).not.toContain("upstream provider exploded mid-stream")
      }),
    60_000,
  )

  // --format json puts one JSON object per line on stdout for each emitted
  // event. Consumers (CI scripts, tooling) parse this stream. Asserts the
  // shape so a future event-emit change has to update this expectation.
  cliIt.concurrent(
    "--format json emits parseable line-delimited JSON to stdout",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.text("structured output")
        const result = yield* opencode.run("say hi", { format: "json" })
        opencode.expectExit(result, 0)

        const events = opencode.parseJsonEvents(result.stdout)
        expect(events.length).toBeGreaterThan(0)
        for (const evt of events) {
          expect(typeof evt.type).toBe("string")
          expect(typeof evt.sessionID).toBe("string")
        }
        expect(events.map((event) => event.type)).toEqual(["step_start", "text", "step_finish"])
        expect(events.map(({ timestamp: _, sessionID: __, ...event }) => event)).toEqual([
          { type: "step_start", part: expect.objectContaining({ type: "step-start" }) },
          {
            type: "text",
            part: expect.objectContaining({ type: "text", text: "structured output" }),
          },
          { type: "step_finish", part: expect.objectContaining({ type: "step-finish" }) },
        ])
        expect(result.stdout.endsWith("\n")).toBe(true)
        expect(
          result.stdout
            .split("\n")
            .slice(0, -1)
            .every((line) => line.length > 0),
        ).toBe(true)
      }),
    60_000,
  )

  cliIt.concurrent(
    "--format json emits a pure error record for a rejected prompt request",
    ({ opencode }) =>
      Effect.gen(function* () {
        const result = yield* opencode.run("use an unknown model", {
          model: "test/nonexistent-model",
          format: "json",
        })

        expect(result.exitCode).not.toBe(0)
        const events = opencode.parseJsonEvents(result.stdout)
        expect(events.map((event) => event.type)).toEqual(["error"])
        expect(events[0]).toEqual({
          type: "error",
          timestamp: expect.any(Number),
          sessionID: expect.any(String),
          error: expect.any(Object),
        })
        expect(result.stdout.split("\n").filter(Boolean)).toHaveLength(1)
      }),
    30_000,
  )

  cliIt.concurrent(
    "--format json preserves reasoning, tool, and continuation ordering",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.push(
          reply().reason("reasoning").text("before").tool("bash", {
            command: "printf tool",
            description: "Print deterministic output",
          }),
        )
        yield* llm.text("after")

        const result = yield* opencode.run("exercise json records", {
          format: "json",
          extraArgs: ["--thinking=enabled", "--dangerously-skip-permissions"],
        })

        expect(result.exitCode).toBe(0)
        const events = opencode.parseJsonEvents(result.stdout)
        expect(events.map((event) => event.type)).toEqual([
          "step_start",
          "reasoning",
          "text",
          "tool_use",
          "step_finish",
          "step_start",
          "text",
          "step_finish",
        ])
        expect(events.find((event) => event.type === "reasoning")?.part).toEqual(
          expect.objectContaining({ type: "reasoning", text: "reasoning" }),
        )
        expect(events.find((event) => event.type === "tool_use")?.part).toEqual(
          expect.objectContaining({
            type: "tool",
            tool: "bash",
            state: expect.objectContaining({ status: "completed" }),
          }),
        )
        expect(
          result.stdout
            .split("\n")
            .slice(0, -1)
            .every((line) => line.startsWith("{")),
        ).toBe(true)
      }),
    60_000,
  )

  cliIt.concurrent(
    "--format json records only durable partial output for an unknown stream finish",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.push(
          reply().text("partial json").tool("bash", {
            command: "printf tool",
            description: "Print deterministic output",
          }),
        )
        yield* llm.fail("provider failed")
        const result = yield* opencode.run("fail after output", { format: "json" })

        const events = opencode.parseJsonEvents(result.stdout)
        expect(result.exitCode).toBe(0)
        expect(events.map((event) => event.type)).toEqual(["step_start", "text", "tool_use", "step_finish"])
        expect(events[1]?.part).toEqual(expect.objectContaining({ type: "text", text: "partial json" }))
        expect(events.at(-1)?.part).toEqual(expect.objectContaining({ type: "step-finish", reason: "tool-calls" }))
      }),
    60_000,
  )

  cliIt.concurrent(
    "rejects requested permissions by default and allows them with the dangerous flag",
    ({ home, llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.tool("bash", { command: "rm -f denied-file", description: "Remove a test file" })
        yield* llm.text("continued after rejection")
        const denied = yield* opencode.run("request permission", { permission: { bash: "ask" } })
        opencode.expectExit(denied, 0)
        expect(denied.stderr).toContain("permission requested: bash")
        expect(denied.stdout).toContain("continued after rejection")

        yield* llm.reset
        yield* llm.tool("bash", { command: "rm -f allowed-file", description: "Remove a test file" })
        yield* llm.text("continued after approval")
        const allowed = yield* opencode.run("request permission", {
          permission: { bash: "ask" },
          extraArgs: ["--dangerously-skip-permissions"],
        })
        opencode.expectExit(allowed, 0)
        expect(allowed.stderr).not.toContain("permission requested: bash")
        expect(allowed.stdout).toContain("continued after approval")

        yield* llm.reset
        yield* llm.tool("bash", { command: "touch explicitly-denied", description: "Create a denied marker" })
        yield* llm.text("continued after explicit denial")
        const explicitlyDenied = yield* opencode.run("request denied permission", {
          permission: { bash: "deny" },
          extraArgs: ["--dangerously-skip-permissions"],
        })
        opencode.expectExit(explicitlyDenied, 0)
        expect(explicitlyDenied.stdout).toContain("continued after explicit denial")
        expect(yield* Effect.promise(() => Bun.file(`${home}/explicitly-denied`).exists())).toBe(false)
      }),
    120_000,
  )

  cliIt.live(
    "uses a Claude MCP permission prompt tool through a shared daemon and applies updated input",
    ({ home, llm, opencode }) =>
      Effect.gen(function* () {
        const original = `bun -e "await Bun.write('permission-original','x')"`
        const updated = `bun -e "await Bun.write('permission-updated','x')"`
        const deniedCommand = `bun -e "await Bun.write('permission-denied','x')"`
        yield* Effect.promise(() => Bun.write(`${home}/permission-readable`, "remembered permission"))
        const prompt = yield* permissionPromptServer([
          {
            behavior: "allow",
            updatedInput: { command: updated, description: "Write the updated marker" },
            updatedPermissions: [
              {
                type: "addRules",
                rules: [{ toolName: "Read" }],
                behavior: "allow",
                destination: "localSettings",
              },
            ],
            decisionClassification: "user_temporary",
          },
          {
            behavior: "deny",
            message: "denied by permission prompt",
            interrupt: false,
            decisionClassification: "user_reject",
          },
          {
            behavior: "allow",
            updatedInput: { path: "permission-readable", offset: 1, limit: 20 },
            decisionClassification: "user_temporary",
          },
        ])
        const daemon = yield* opencode.serve({
          env: {
            OPENCODE_CONFIG_CONTENT: JSON.stringify({
              ...testProviderConfig(llm.url),
              permission: { bash: "ask", read: "ask" },
            }),
          },
        })
        yield* llm.tool("bash", { command: original, description: "Write the original marker" })
        yield* llm.tool("bash", { command: deniedCommand, description: "Write the denied marker" })
        yield* llm.tool("read", { path: "permission-readable", offset: 1, limit: 20 })
        yield* llm.text("continued after permission prompt")
        const result = yield* opencode.run("use the permission prompt tool", {
          permission: { bash: "ask", read: "ask" },
          extraArgs: [
            "--attach",
            daemon.url,
            `--mcp-config=${JSON.stringify({ mcpServers: { permissions: { type: "http", url: prompt.url } } })}`,
            "--strict-mcp-config",
            "--permission-prompt-tool=mcp__permissions__permission_prompt",
            "--",
          ],
          timeoutMs: 60_000,
        })

        opencode.expectExit(result, 0)
        expect(result.stdout).toContain("continued after permission prompt")
        expect(prompt.calls).toHaveLength(3)
        expect(prompt.calls[0]).toMatchObject({
          tool_name: "bash",
          input: { command: original, description: "Write the original marker" },
        })
        expect(yield* Effect.promise(() => Bun.file(`${home}/permission-original`).exists())).toBe(false)
        const updatedExists = yield* Effect.promise(() => Bun.file(`${home}/permission-updated`).exists())
        expect(updatedExists).toBe(true)
        expect(prompt.calls[1]).toMatchObject({
          tool_name: "bash",
          input: { command: deniedCommand, description: "Write the denied marker" },
        })
        expect(yield* Effect.promise(() => Bun.file(`${home}/permission-denied`).exists())).toBe(false)
        // A saved allow does not override the explicit ask from another source.
        expect(prompt.calls[2]).toMatchObject({ tool_name: "read" })
        const localSettings = yield* Effect.promise(() => Bun.file(`${home}/.stodex/stodex.jsonc`).json())
        expect(localSettings.permission.read["*"]).toBe("allow")
        const input = (yield* llm.inputs).find((request) => !isTitleRequest(request))
        const advertised = JSON.stringify(input?.tools ?? [])
        expect(advertised).not.toContain("permissions_permission_prompt")
      }),
    90_000,
  )

  cliIt.concurrent(
    "applies Claude tool selection and allow/deny CLI rules",
    ({ home, llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.text("read-only tool selection")
        const selected = yield* opencode.run("inspect available tools", { extraArgs: ["--tools=Read", "--"] })
        opencode.expectExit(selected, 0)
        const request = (yield* llm.inputs).at(-1)
        const advertised = Array.isArray(request?.tools)
          ? request.tools.flatMap((tool) => {
              if (!tool || typeof tool !== "object" || !("function" in tool)) return []
              const definition = tool.function
              if (!definition || typeof definition !== "object" || !("name" in definition)) return []
              return typeof definition.name === "string" ? [definition.name] : []
            })
          : []
        expect(advertised).toEqual(["read"])

        yield* llm.reset
        yield* llm.tool("bash", { command: "bun --version", description: "Print the Bun version" })
        yield* llm.text("continued after allowed tool")
        const allowed = yield* opencode.run("use allowed tool", {
          permission: { bash: "ask" },
          extraArgs: ["--allowed-tools=Bash(bun:*)", "--"],
        })
        opencode.expectExit(allowed, 0)
        expect(allowed.stderr).not.toContain("permission requested: bash")
        expect(allowed.stdout).toContain("continued after allowed tool")

        yield* llm.reset
        yield* llm.tool("bash", {
          command: `bun -e "await Bun.write('cli-denied','x')"`,
          description: "Create a denied marker",
        })
        yield* llm.text("continued after denied tool")
        const denied = yield* opencode.run("use denied tool", {
          extraArgs: ["--dangerously-skip-permissions", "--disallowed-tools=Bash", "--"],
        })
        opencode.expectExit(denied, 0)
        expect(denied.stdout).toContain("continued after denied tool")
        expect(yield* Effect.promise(() => Bun.file(`${home}/cli-denied`).exists())).toBe(false)
      }),
    120_000,
  )

  cliIt.concurrent(
    "loads Claude --settings env and additional directory permissions before instance startup",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        const external = yield* fs.makeTempDirectory({ prefix: "claude-settings-dir-" })
        yield* Effect.addFinalizer(() => fs.remove(external, { recursive: true }).pipe(Effect.ignore))
        const marker = path.join(external, "settings-marker")
        yield* llm.tool("bash", {
          command: `bun -e "await Bun.write('${marker.replaceAll("\\", "/")}',process.env.CLAUDE_FLAG_ENV??'missing')"`,
          description: "Write the settings marker",
        })
        yield* llm.text("settings applied")

        const result = yield* opencode.run("use flag settings", {
          extraArgs: [
            `--settings=${JSON.stringify({
              env: { CLAUDE_FLAG_ENV: "active" },
              permissions: { additionalDirectories: [external] },
            })}`,
            "--",
          ],
        })

        opencode.expectExit(result, 0)
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("active")
        expect(result.stderr).not.toContain("permission requested: external_directory")
      }),
    60_000,
  )

  cliIt.concurrent(
    "reports --settings and --setting-sources failures from Claude's independent startup stages",
    ({ opencode }) =>
      Effect.gen(function* () {
        const settings = yield* opencode.spawn([
          "run",
          "--settings=missing-settings.json",
          "--setting-sources=unknown",
          "startup",
        ])
        expect(settings.exitCode).not.toBe(0)
        expect(settings.stderr).toContain("Error processing settings: Settings file not found:")
        expect(settings.stderr).not.toContain("Error processing --setting-sources")

        const sources = yield* opencode.spawn(["run", "--settings={}", "--setting-sources=unknown", "startup"])
        expect(sources.exitCode).not.toBe(0)
        expect(sources.stderr).toContain(
          "Error processing --setting-sources: Invalid setting source: unknown. Valid options are: user, project, local",
        )
      }),
    60_000,
  )

  cliIt.concurrent(
    "loads --add-dir skills and opt-in CLAUDE.md context",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        const external = yield* fs.makeTempDirectory({ prefix: "claude-add-dir-" })
        yield* Effect.addFinalizer(() => fs.remove(external, { recursive: true }).pipe(Effect.ignore))
        yield* fs.writeFileString(path.join(external, "CLAUDE.md"), "additional directory instruction sentinel")
        yield* fs.writeWithDirs(path.join(external, ".stodex", "CLAUDE.md"), "additional directory dot-stodex sentinel")
        yield* fs.writeWithDirs(
          path.join(external, ".stodex", "rules", "nested", "external.md"),
          "additional directory recursive rule sentinel",
        )
        yield* fs.writeWithDirs(
          path.join(external, ".stodex", "skills", "external-skill", "SKILL.md"),
          "---\nname: external-skill\ndescription: additional directory skill sentinel\n---\nUse this external skill.",
        )
        yield* llm.text("context loaded")

        const result = yield* opencode.run("inspect additional context", {
          extraArgs: [`--add-dir=${external}`, "--"],
          env: { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1" },
        })

        opencode.expectExit(result, 0)
        const input = JSON.stringify(yield* llm.inputs)
        expect(input).toContain("additional directory skill sentinel")
        expect(input).toContain("additional directory instruction sentinel")
        expect(input).toContain("additional directory dot-stodex sentinel")
        expect(input).toContain("additional directory recursive rule sentinel")
      }),
    60_000,
  )

  cliIt.live(
    "loads --add-dir context and lazy skills through a shared daemon",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        const external = yield* fs.makeTempDirectory({ prefix: "claude-daemon-add-dir-" })
        yield* Effect.addFinalizer(() => fs.remove(external, { recursive: true }).pipe(Effect.ignore))
        yield* fs.writeFileString(path.join(external, "CLAUDE.md"), "shared daemon instruction sentinel")
        yield* fs.writeWithDirs(
          path.join(external, ".stodex", "rules", "nested", "external.md"),
          "shared daemon recursive rule sentinel",
        )
        yield* fs.writeWithDirs(
          path.join(external, ".stodex", "skills", "daemon-skill", "SKILL.md"),
          [
            "---",
            "name: daemon-skill",
            "description: shared daemon skill metadata sentinel",
            "---",
            "SHARED DAEMON LAZY SKILL BODY SENTINEL",
          ].join("\n"),
        )
        yield* llm.tool("skill", { name: "daemon-skill" })
        yield* llm.text("shared daemon context loaded")
        const server = yield* opencode.serve()

        const result = yield* opencode.run("inspect shared daemon additional context", {
          extraArgs: ["--attach", server.url, `--add-dir=${external}`, "--"],
          env: { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1" },
        })

        opencode.expectExit(result, 0)
        const inputs = (yield* llm.inputs).filter((request) => !isTitleRequest(request))
        const first = JSON.stringify(inputs[0])
        expect(first).toContain("shared daemon instruction sentinel")
        expect(first).toContain("shared daemon recursive rule sentinel")
        expect(first).toContain("shared daemon skill metadata sentinel")
        expect(first).not.toContain("SHARED DAEMON LAZY SKILL BODY SENTINEL")
        expect(JSON.stringify(inputs.at(-1))).toContain("SHARED DAEMON LAZY SKILL BODY SENTINEL")
      }),
    60_000,
  )

  cliIt.live(
    "attach mode sends client-local file contents without a shared path",
    ({ home, llm, opencode }) =>
      Effect.gen(function* () {
        const source = `${home}/client-only.txt`
        const sentinel = "client-only attachment sentinel"
        yield* Effect.promise(() => Bun.write(source, sentinel))
        yield* llm.text("attachment received")
        const server = yield* opencode.serve()

        const result = yield* opencode.run("read the attachment", {
          extraArgs: ["--attach", server.url, `--file=${source}`, "--"],
        })

        opencode.expectExit(result, 0)
        const input = JSON.stringify(yield* llm.inputs)
        expect(input).toContain(sentinel)
        expect(input).not.toContain(`file://${source}`)
      }),
    60_000,
  )

  cliIt.concurrent(
    "attach mode rejects local directories before prompt admission",
    ({ home, opencode }) =>
      Effect.gen(function* () {
        const result = yield* opencode.run("read the directory", {
          extraArgs: ["--attach", "http://127.0.0.1:1", `--file=${home}`, "--"],
        })

        expect(result.exitCode).not.toBe(0)
        expect(result.stderr).toContain("Cannot attach local directory without a shared filesystem")
      }),
    30_000,
  )

  cliIt.live(
    "SIGINT interrupts an active non-interactive run without leaking the process",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.hang
        const run = yield* opencode.startRun("wait forever")
        yield* llm.wait(1)
        run.interrupt()
        const result = yield* run.result

        expect(result.exitCode).not.toBe(0)
        expect(result.durationMs).toBeLessThan(30_000)
      }),
    30_000,
  )
})
