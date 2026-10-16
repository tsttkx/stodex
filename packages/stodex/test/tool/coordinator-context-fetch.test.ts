import { expect } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { Effect, Exit } from "effect"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Agent } from "@/agent/agent"
import { MessageID, SessionID } from "@/session/schema"
import { buildTaskContextCapsule, capsulePath } from "@/tool/coordinator-context"
import { CoordinatorContextFetchTool } from "@/tool/coordinator-context-fetch"
import {
  createCoordinatorExecution,
  readTaskRuntime,
  setCoordinatorSessionScope,
  writeTaskGraph,
  type TaskGraph,
} from "@/tool/coordinator-state"
import { Truncate } from "@/tool/truncate"
import { Token } from "@/util/token"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Agent.node, Truncate.node])))

for (const role of ["worker", "reviewer"] as const) {
  it.instance(`${role} fetch keeps declared direct upstream scope beyond the capsule display budget`, () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const sessionID = SessionID.make(`ses_fetch_${role}`)
      const execution = createCoordinatorExecution({
        project_directory: instance.directory,
        session_id: "root",
        mode: "ensure",
        context_protocol: "capsule_v1",
      })
      const graph: TaskGraph = {
        tasks: [
          { id: "ancestor", title: "Ancestor", type: "text", outputs: ["ancestor.txt"] },
          {
            id: "upstream",
            title: "Upstream",
            type: "text",
            outputs: ["upstream/*.md", "chapters/*/"],
            dependencies: ["ancestor"],
          },
          { id: "current", title: "Current", type: "text", outputs: ["own/"], dependencies: [{ task_id: "upstream" }] },
          {
            id: "downstream",
            title: "Downstream",
            type: "text",
            outputs: ["downstream.txt"],
            dependencies: ["current"],
          },
        ],
      }
      writeTaskGraph(execution, graph)
      yield* Effect.promise(() =>
        Promise.all([
          ...Array.from({ length: 40 }, (_, index) =>
            Bun.write(
              path.join(instance.directory, `own/file-${index.toString().padStart(2, "0")}.txt`),
              `Own ${index}`,
            ),
          ),
          ...[
            "ancestor.txt",
            "downstream.txt",
            "private.txt",
            "upstream/source.md",
            "upstream/private.txt",
            "package.json",
            "chapters/one/source.txt",
          ].map((file) => Bun.write(path.join(instance.directory, file), file)),
        ]),
      )
      const capsule = buildTaskContextCapsule({
        execution,
        task: graph.tasks[2],
        runtime: readTaskRuntime(execution, graph).tasks.current,
        taskMap: new Map(graph.tasks.map((task) => [task.id, task])),
        role,
        spec_hash: "scope",
        referenceArtifacts: true,
      })
      setCoordinatorSessionScope({ execution, session_id: sessionID, task_id: "current", role, spec_hash: "scope" })
      expect(capsule.allowed_paths.length).toBeLessThanOrEqual(32)
      expect(capsule.allowed_paths).not.toContain("upstream/source.md")
      expect(capsule.allowed_paths).not.toContain("own/file-39.txt")
      expect(capsule.truncated).toBe(true)
      expect(Token.estimate(JSON.stringify(capsule))).toBeLessThanOrEqual(3000)
      const tool = yield* CoordinatorContextFetchTool
      const definition = yield* tool.init()
      const context = {
        sessionID,
        messageID: MessageID.ascending(),
        agent: role,
        abort: new AbortController().signal,
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }
      const result = yield* definition.execute(
        {
          requests: [{ path: "upstream/source.md" }, { path: "own/file-39.txt" }, { path: "chapters/one/source.txt" }],
        },
        context,
      )
      expect(JSON.parse(result.output).map((item: { content: string }) => item.content)).toEqual([
        "upstream/source.md",
        "Own 39",
        "chapters/one/source.txt",
      ])
      for (const file of [
        "ancestor.txt",
        "downstream.txt",
        "private.txt",
        "upstream/private.txt",
        "own/../private.txt",
        "own/../../escape.txt",
        ".stodex/secret",
      ]) {
        expect(
          Exit.isFailure(yield* definition.execute({ requests: [{ path: file }] }, context).pipe(Effect.exit)),
        ).toBe(true)
      }
      const anchor = yield* definition.execute({ requests: [{ path: "package.json" }] }, context).pipe(Effect.exit)
      expect(Exit.isSuccess(anchor)).toBe(role === "worker")
      // The preview cannot become an authorization boundary when the token budget trims it.
      capsule.allowed_paths = []
      fs.writeFileSync(capsulePath(execution, "current", role), JSON.stringify(capsule))
      expect((yield* definition.execute({ requests: [{ path: "upstream/source.md" }] }, context)).output).toContain(
        "upstream/source.md",
      )
      // Symlink targets stay outside the declared output scope even within this project.
      fs.mkdirSync(path.join(instance.directory, "private"))
      fs.writeFileSync(path.join(instance.directory, "private/secret.txt"), "secret")
      fs.symlinkSync(
        path.join(instance.directory, "private"),
        path.join(instance.directory, "own/link"),
        process.platform === "win32" ? "junction" : "dir",
      )
      expect(
        Exit.isFailure(
          yield* definition.execute({ requests: [{ path: "own/link/secret.txt" }] }, context).pipe(Effect.exit),
        ),
      ).toBe(true)
      fs.writeFileSync(capsule.context_scope!.path, "{}")
      expect(
        Exit.isFailure(
          yield* definition.execute({ requests: [{ path: "upstream/source.md" }] }, context).pipe(Effect.exit),
        ),
      ).toBe(true)
      // Persisted capsules from before this change retain their literal allowlist.
      delete capsule.context_scope
      capsule.allowed_paths = ["own/file-00.txt"]
      fs.writeFileSync(capsulePath(execution, "current", role), JSON.stringify(capsule))
      expect((yield* definition.execute({ requests: [{ path: "own/file-00.txt" }] }, context)).output).toContain(
        "Own 0",
      )
      expect(
        Exit.isFailure(
          yield* definition.execute({ requests: [{ path: "upstream/source.md" }] }, context).pipe(Effect.exit),
        ),
      ).toBe(true)
    }),
  )
}
