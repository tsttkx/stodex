import { expect } from "bun:test"
import { Effect } from "effect"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { cliIt } from "../../lib/cli-process"

cliIt.concurrent(
  "stream json emits Claude messages",
  ({ llm, opencode }) =>
    Effect.gen(function* () {
      yield* llm.text("hello from stream")
      const result = yield* opencode.run("say hi", { extraArgs: ["--output-format", "stream-json", "--verbose"] })
      opencode.expectExit(result, 0)
      const messages = result.stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      expect(messages[0]?.type).toBe("system")
      expect(messages.some((message) => message.type === "assistant")).toBe(true)
      expect(messages.at(-1)?.type).toBe("result")
    }),
  60_000,
)

cliIt.concurrent(
  "stream json partial mode preserves SDK and raw stream messages",
  ({ llm, opencode }) =>
    Effect.gen(function* () {
      yield* llm.text("hello from partial stream")
      const result = yield* opencode.run("say hi", {
        extraArgs: ["--output-format", "stream-json", "--verbose", "--include-partial-messages"],
      })
      opencode.expectExit(result, 0)
      const messages = result.stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      expect(messages[0]?.type).toBe("system")
      expect(messages.some((message) => message.type === "assistant")).toBe(true)
      expect(
        messages.some(
          (message) =>
            message.type === "stream_event" &&
            (message.event as Record<string, unknown> | undefined)?.type === "message_start",
        ),
      ).toBe(true)
      expect(messages.at(-1)?.type).toBe("result")
    }),
  60_000,
)

cliIt.concurrent(
  "stream json includes Claude hook lifecycle events from a shared daemon",
  ({ home, llm, opencode }) =>
    Effect.gen(function* () {
      yield* Effect.promise(async () => {
        await mkdir(path.join(home, ".stodex"), { recursive: true })
        await Bun.write(
          path.join(home, ".stodex", "stodex.json"),
          JSON.stringify({
            hooks: {
              Stop: [
                {
                  hooks: [
                    {
                      type: "command",
                      command: "printf 'started'; sleep 1.2; printf 'done'",
                    },
                  ],
                },
              ],
            },
          }),
        )
      })
      const server = yield* opencode.serve()
      yield* llm.text("hook lifecycle complete")
      const result = yield* opencode.spawn(
        [
          "run",
          "--model",
          "test/test-model",
          "--attach",
          server.url,
          "--output-format",
          "stream-json",
          "--verbose",
          "--include-hook-events",
          "run the stop hook",
        ],
        { timeoutMs: 60_000 },
      )
      opencode.expectExit(result, 0)
      const messages = result.stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      const hooks = messages.filter((message) =>
        ["hook_started", "hook_progress", "hook_response"].includes(String(message.subtype)),
      )
      expect(hooks.map((message) => message.subtype)).toEqual(["hook_started", "hook_progress", "hook_response"])
      expect(hooks[0]).toMatchObject({ type: "system", hook_name: "Stop", hook_event: "Stop" })
      expect(hooks[1]).toMatchObject({
        type: "system",
        hook_name: "Stop",
        hook_event: "Stop",
        stdout: "started",
        stderr: "",
        output: "started",
      })
      expect(hooks[2]).toMatchObject({
        type: "system",
        hook_id: hooks[0]?.hook_id,
        hook_name: "Stop",
        hook_event: "Stop",
        stdout: "starteddone",
        stderr: "",
        output: "starteddone",
        exit_code: 0,
        outcome: "success",
      })
      expect(typeof hooks[0]?.uuid).toBe("string")
      expect(hooks.every((message) => message.session_id === hooks[0]?.session_id)).toBe(true)
    }),
  90_000,
)

cliIt.concurrent(
  "stream json filters non-startup hooks without --include-hook-events",
  ({ home, llm, opencode }) =>
    Effect.gen(function* () {
      yield* Effect.promise(async () => {
        await mkdir(path.join(home, ".stodex"), { recursive: true })
        await Bun.write(
          path.join(home, ".stodex", "stodex.json"),
          JSON.stringify({
            hooks: {
              Stop: [{ hooks: [{ type: "command", command: "printf 'hidden-stop'" }] }],
            },
          }),
        )
      })
      const server = yield* opencode.serve()
      yield* llm.text("filtered lifecycle complete")
      const result = yield* opencode.spawn(
        [
          "run",
          "--model",
          "test/test-model",
          "--attach",
          server.url,
          "--output-format",
          "stream-json",
          "--verbose",
          "run filtered hooks",
        ],
        { timeoutMs: 60_000 },
      )
      opencode.expectExit(result, 0)
      const hooks = result.stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((message) => String(message.subtype).startsWith("hook_"))
      expect(hooks).toEqual([])
    }),
  90_000,
)

cliIt.concurrent(
  "shared daemon applies Claude session MCP precedence and strict isolation",
  ({ home, llm, opencode }) =>
    Effect.gen(function* () {
      yield* Effect.promise(async () => {
        await mkdir(path.join(home, ".stodex"), { recursive: true })
        await Bun.write(
          path.join(home, ".stodex", "stodex.json"),
          JSON.stringify({
            mcp: {
              configured: {
                type: "local",
                command: [process.execPath, path.join(import.meta.dir, "../../fixture/mcp-lifecycle-stdio.ts")],
                enabled: false,
              },
            },
          }),
        )
      })
      const server = yield* opencode.serve()
      const dynamic = JSON.stringify({
        mcpServers: {
          dynamic: {
            type: "stdio",
            command: process.execPath,
            args: [path.join(import.meta.dir, "../../fixture/mcp-lifecycle-stdio.ts")],
          },
        },
      })
      yield* llm.text("non-strict mcp complete")
      const nonStrict = yield* opencode.spawn(
        [
          "run",
          "--model",
          "test/test-model",
          "--attach",
          server.url,
          "--output-format",
          "stream-json",
          "--verbose",
          "use mcp",
          "--mcp-config",
          dynamic,
        ],
        { timeoutMs: 60_000 },
      )
      opencode.expectExit(nonStrict, 0)
      const nonStrictInit = JSON.parse(nonStrict.stdout.split(/\r?\n/)[0]!) as Record<string, unknown>
      expect(nonStrictInit.mcp_servers).toEqual([
        { name: "configured", status: "disabled" },
        { name: "dynamic", status: "connected" },
      ])
      const releasedNonStrict = yield* Effect.promise(() =>
        fetch(`${server.url}/mcp`).then((response) => response.json()),
      )
      expect(releasedNonStrict).toEqual({ configured: { status: "disabled" } })

      yield* llm.text("strict mcp complete")
      const strict = yield* opencode.spawn(
        [
          "run",
          "--model",
          "test/test-model",
          "--attach",
          server.url,
          "--output-format",
          "stream-json",
          "--verbose",
          "use strict mcp",
          "--mcp-config",
          dynamic,
          "--strict-mcp-config",
        ],
        { timeoutMs: 60_000 },
      )
      opencode.expectExit(strict, 0)
      const strictInit = JSON.parse(strict.stdout.split(/\r?\n/)[0]!) as Record<string, unknown>
      expect(strictInit.mcp_servers).toEqual([{ name: "dynamic", status: "connected" }])
      const releasedStrict = yield* Effect.promise(() => fetch(`${server.url}/mcp`).then((response) => response.json()))
      expect(releasedStrict).toEqual({ configured: { status: "disabled" } })
    }),
  120_000,
)
