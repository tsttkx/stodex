import { describe, expect, test } from "bun:test"
import { Config } from "@opencode-ai/core/config"
import { ConfigClaudeSettings } from "@opencode-ai/core/config/claude-settings"
import { Location } from "@opencode-ai/core/location"
import { AppProcess } from "@opencode-ai/core/process"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { StatusLine } from "@opencode-ai/core/status-line"
import { Duration, Effect, Layer } from "effect"
import type { ChildProcess } from "effect/unstable/process"
import path from "node:path"
import { location } from "./fixture/location"

describe("Claude statusLine", () => {
  test("uses Claude's dynamic default and custom setup prompts", () => {
    expect(StatusLine.commandPrompt(undefined)).toBe(
      'Create a Task with subagent_type "statusline-setup" and the prompt "Configure my statusLine from my shell PS1 configuration"',
    )
    expect(StatusLine.commandPrompt("  show git state  ")).toBe(
      'Create a Task with subagent_type "statusline-setup" and the prompt "show git state"',
    )
  })

  test("keeps the complete Claude setup rules while adapting the settings path", () => {
    const prompt = StatusLine.setupAgentPrompt("/stodex-config")
    expect(prompt).toContain("Extract the PS1 value using this regex pattern")
    expect(prompt).toContain("\\u → $(whoami)")
    expect(prompt).toContain("statusline-setup")
    expect(prompt).toContain(path.join("/stodex-config", "stodex.json"))
    expect(prompt).toContain(path.join("/stodex-config", "stodex.jsonc"))
  })

  test("maps Claude settings fields into both configuration generations", () => {
    const settings = {
      disableAllHooks: true,
      statusLine: { type: "command", command: "printf ready", padding: 2 },
    }
    expect(ConfigClaudeSettings.v1(settings)).toMatchObject(settings)
    expect(ConfigClaudeSettings.v2(settings)).toMatchObject(settings)
  })

  test("writes newline-terminated JSON to stdin and cleans successful stdout", async () => {
    const calls: Array<{ command: ChildProcess.Command; options?: AppProcess.RunOptions }> = []
    const controller = new AbortController()
    const output = await Effect.runPromise(
      StatusLine.execute({ session_id: "session", cwd: "/project" }, controller.signal).pipe(
        Effect.provide(testLayer(calls, { stdout: "  first  \n\n \u001b[31msecond\u001b[0m  \n" })),
      ),
    )

    expect(output).toBe("first\n\u001b[31msecond\u001b[0m")
    expect(calls).toHaveLength(1)
    expect(calls[0]?.options?.stdin).toBe('{"session_id":"session","cwd":"/project"}\n')
    expect(Duration.toMillis(calls[0]?.options?.timeout ?? 0)).toBe(5_000)
    expect(calls[0]?.options?.signal).toBe(controller.signal)
  })

  test("ignores nonzero exits and disableAllHooks suppresses execution", async () => {
    const failed: Array<{ command: ChildProcess.Command; options?: AppProcess.RunOptions }> = []
    const failedOutput = await Effect.runPromise(
      StatusLine.execute({}).pipe(
        Effect.provide(testLayer(failed, { exitCode: 1, stdout: "must not render" })),
      ),
    )
    expect(failedOutput).toBeUndefined()
    expect(failed).toHaveLength(1)

    const disabled: Array<{ command: ChildProcess.Command; options?: AppProcess.RunOptions }> = []
    const disabledOutput = await Effect.runPromise(
      StatusLine.execute({}).pipe(
        Effect.provide(testLayer(disabled, { stdout: "must not run" }, true)),
      ),
    )
    expect(disabledOutput).toBeUndefined()
    expect(disabled).toHaveLength(0)
  })
})

function testLayer(
  calls: Array<{ command: ChildProcess.Command; options?: AppProcess.RunOptions }>,
  result: { exitCode?: number; stdout?: string; stderr?: string },
  disabled = false,
) {
  return Layer.mergeAll(
    Layer.succeed(
      Config.Service,
      Config.Service.of({
        entries: () =>
          Effect.succeed([
            new Config.Document({
              type: "document",
              info: new Config.Info({
                disableAllHooks: disabled,
                statusLine: { type: "command", command: "printf status", padding: 2 },
              }),
            }),
          ]),
      }),
    ),
    Layer.succeed(
      Location.Service,
      Location.Service.of(location({ directory: AbsolutePath.make(process.cwd()) })),
    ),
    Layer.succeed(
      AppProcess.Service,
      AppProcess.Service.of({
        run: (command: ChildProcess.Command, options?: AppProcess.RunOptions) => {
          calls.push({ command, options })
          return Effect.succeed({
            command: "statusline",
            exitCode: result.exitCode ?? 0,
            stdout: Buffer.from(result.stdout ?? ""),
            stderr: Buffer.from(result.stderr ?? ""),
            stdoutTruncated: false,
            stderrTruncated: false,
          })
        },
      } as unknown as AppProcess.Interface),
    ),
  )
}
