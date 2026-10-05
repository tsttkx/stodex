import { expect } from "bun:test"
import { Effect } from "effect"
import path from "node:path"
import { cliIt } from "../lib/cli-process"
import { testProviderConfig } from "../lib/test-provider"

for (const scenario of [
  { identifier: "../escaped", accepted: false },
  { identifier: "../../escaped", accepted: false },
  ...(process.platform === "win32" ? [{ identifier: "..\\escaped", accepted: false }] : []),
  { identifier: "safe-agent", accepted: true },
  { identifier: "..reviewer", accepted: true },
  { identifier: "existing-agent", accepted: false, existing: true },
]) {
  cliIt.live(
    `agent create validates its output path: ${scenario.identifier}`,
    ({ home, opencode }) =>
      Effect.gen(function* () {
        const requests: unknown[] = []
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              async fetch(request) {
                requests.push(await request.json())
                return Response.json({
                  id: "chatcmpl-test",
                  object: "chat.completion",
                  created: 1,
                  model: "test-model",
                  choices: [
                    {
                      index: 0,
                      message: {
                        role: "assistant",
                        content: JSON.stringify({
                          identifier: scenario.identifier,
                          whenToUse: "Review code",
                          systemPrompt: "Review the requested code.",
                        }),
                      },
                      finish_reason: "stop",
                    },
                  ],
                  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
                })
              },
            }),
          ),
          (server) => Effect.promise(() => server.stop(true)),
        )
        const target = path.join(home, "target")
        const file = path.join(target, "agents", `${scenario.identifier}.md`)
        if (scenario.existing) yield* Effect.promise(() => Bun.write(file, "preserve the existing definition"))
        const result = yield* opencode.spawn(
          [
            "agent",
            "create",
            "--path",
            target,
            "--description",
            "Review code",
            "--mode",
            "subagent",
            "--permissions",
            "read",
            "--model",
            "test/test-model",
          ],
          {
            env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(testProviderConfig(`${server.url}v1`)) },
            timeoutMs: 45_000,
          },
        )
        expect(requests).toHaveLength(1)
        if (scenario.existing) {
          expect(result.exitCode, result.stdout + result.stderr).not.toBe(0)
          expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("preserve the existing definition")
          return
        }
        expect(yield* Effect.promise(() => Bun.file(file).exists())).toBe(scenario.accepted)
        if (!scenario.accepted) {
          expect(result.exitCode, result.stdout + result.stderr).not.toBe(0)
          expect(result.stdout + result.stderr).toContain("Generated agent path must stay inside the agents directory")
          return
        }
        expect(result.exitCode, result.stdout + result.stderr).toBe(0)
        const saved = yield* Effect.promise(() => Bun.file(file).text())
        expect(saved).toContain("Review the requested code.")
        expect(saved).toContain("mode: subagent")
        expect(saved).toContain("edit: deny")
      }),
    60_000,
  )
}
