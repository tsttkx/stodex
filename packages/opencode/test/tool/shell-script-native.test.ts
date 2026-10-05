import { describe, expect } from "bun:test"
import path from "node:path"
import { mkdirSync, existsSync } from "node:fs"
import { Effect, Exit, Layer, Schema } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Config } from "../../src/config/config"
import { Agent } from "../../src/agent/agent"
import { Plugin } from "../../src/plugin"
import { Truncate } from "../../src/tool/truncate"
import { RuntimeFlags } from "../../src/effect/runtime-flags"
import { ShellTool } from "../../src/tool/shell"
import { ScriptShell } from "../../src/tool/shell/script"
import { Tool } from "../../src/tool/tool"
import { SessionID, MessageID } from "../../src/session/schema"
import { createCoordinatorExecution, setCoordinatorSessionScope } from "../../src/tool/coordinator-state"
import { harvestToolExecutions, hasSuccessfulExecution, SHELL_TOOLS } from "../../src/tool/coordinator-evidence"
import { provideInstance, testInstanceStoreLayer, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(
    LayerNode.compile(
      LayerNode.group([
        CrossSpawnSpawner.node,
        FSUtil.node,
        Plugin.node,
        Truncate.node,
        Config.node,
        Agent.node,
        RuntimeFlags.node,
      ]),
    ),
    testInstanceStoreLayer,
  ),
)
const enabled = process.platform === "linux" && process.env.STODEX_EXPERIMENT_SCRIPT_INPUT === "1"

describe("native Static script boundary", () => {
  it.live(
    "uses actual permissions, cwd, process exits and evidence",
    () =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped({ config: { shell: "bash" } })
        mkdirSync(path.join(directory, "work"))
        const sessionID = SessionID.make("ses_script_boundary")
        const execution = createCoordinatorExecution({
          project_directory: directory,
          session_id: sessionID,
          mode: "ensure",
        })
        setCoordinatorSessionScope({
          execution,
          session_id: sessionID,
          role: "worker",
          task_id: "script-test",
          dispatch_key: `${execution.id}/script-test#1`,
          workdir: "work",
          spec_hash: "script-test",
        })
        yield* Effect.gen(function* () {
          const info = yield* ShellTool
          const tool = yield* info.init()
          const requests: Array<Parameters<Tool.Context["ask"]>[0]> = []
          const ctx: Tool.Context = {
            sessionID,
            messageID: MessageID.make("msg_script_boundary"),
            agent: "worker",
            abort: AbortSignal.any([]),
            messages: [],
            metadata: () => Effect.void,
            ask: (request) =>
              Effect.sync(() => {
                requests.push(request)
              }),
          }
          const python =
            "from pathlib import Path\nassert Path.cwd().name == 'work'\nassert b'1\\n' == bytes([49, 10])\nprint('verified')"
          if (!enabled) {
            expect(Exit.isFailure(yield* tool.execute({ python }, ctx).pipe(Effect.exit))).toBe(true)
            expect(requests).toHaveLength(0)
            expect(tool.description).toContain("The command argument is required.")
            return
          }
          const result = yield* tool.execute({ python }, ctx)
          expect(result.metadata.exit).toBe(0)
          expect(result.output).toContain("verified")
          expect(result.metadata.cwd).toBe(path.join(directory, "work"))
          expect(result.metadata.executedCommand).toBe(ScriptShell.pythonScriptCommand(python))
          expect(requests.some((request) => request.permission === "bash")).toBe(true)

          const denied = yield* tool
            .execute(
              { python: "from pathlib import Path\nPath('forbidden').touch()" },
              {
                ...ctx,
                ask: () => Effect.die(new Error("permission denied")),
              },
            )
            .pipe(Effect.exit)
          expect(Exit.isFailure(denied)).toBe(true)
          expect(existsSync(path.join(directory, "work", "forbidden"))).toBe(false)

          const failed = yield* tool.execute({ python: "raise SystemExit(7)" }, ctx)
          expect(failed.metadata.exit).toBe(7)
          const timed = yield* tool.execute(
            Schema.decodeUnknownSync(ScriptShell.Parameters)({
              python: "import time\ntime.sleep(10)",
              timeout: 50,
            }),
            ctx,
          )
          expect(timed.metadata.exit).toBeNull()
          expect(timed.output).toContain("exceeding timeout")
          expect(
            hasSuccessfulExecution(
              harvestToolExecutions([
                {
                  type: "tool",
                  tool: "bash",
                  state: {
                    status: "completed",
                    input: { python: "import time\ntime.sleep(10)" },
                    ...timed,
                    time: { start: 1, end: 2 },
                  },
                },
              ]),
              SHELL_TOOLS,
            ),
          ).toBe(false)
          expect(
            hasSuccessfulExecution(
              harvestToolExecutions([
                {
                  type: "tool",
                  tool: "bash",
                  state: {
                    status: "completed",
                    input: { python: "raise SystemExit(7)" },
                    ...failed,
                    time: { start: 1, end: 2 },
                  },
                },
              ]),
              SHELL_TOOLS,
            ),
          ).toBe(false)

          const previous = requests.length
          expect(
            Exit.isFailure(
              yield* tool
                .execute(
                  { python },
                  {
                    ...ctx,
                    sessionID: SessionID.make("ses_not_static"),
                  },
                )
                .pipe(Effect.exit),
            ),
          ).toBe(true)
          expect(requests).toHaveLength(previous)
          expect(Exit.isFailure(yield* tool.execute({ command: "true", python }, ctx).pipe(Effect.exit))).toBe(true)
          expect(requests).toHaveLength(previous)
          expect(
            Exit.isFailure(
              yield* tool
                .execute(
                  {
                    python: "from pathlib import Path\nprint(Path('.stodex/local/coordinator.sqlite').read_bytes())",
                  },
                  ctx,
                )
                .pipe(Effect.exit),
            ),
          ).toBe(true)
          expect(requests).toHaveLength(previous)
        }).pipe(provideInstance(directory))
      }),
    60_000,
  )
})
