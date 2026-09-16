import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { DateTime, Effect, Layer, Stream } from "effect"
import { LLMClient, LLMEvent, LLMResponse, Model, type LLMRequest } from "@opencode-ai/llm"
import { route } from "@opencode-ai/llm/protocols/openai-chat"
import { AgentV2 } from "../src/agent"
import { BackgroundJob } from "../src/background-job"
import { Config } from "../src/config"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNodePlatform } from "../src/effect/app-node-platform"
import { LayerNode } from "../src/effect/layer-node"
import { EventV2 } from "../src/event"
import { FSUtil } from "../src/fs-util"
import { Git } from "../src/git"
import { Global } from "../src/global"
import { Location } from "../src/location"
import { LocationServiceMap } from "../src/location-service-map"
import { AppProcess } from "../src/process"
import { ProjectCopy } from "../src/project/copy"
import { ProjectDirectories } from "../src/project/directories"
import { AbsolutePath, RelativePath } from "../src/schema"
import { SessionV2 } from "../src/session"
import { SessionCopy } from "../src/session/copy"
import { SessionEvent } from "../src/session/event"
import { SessionExecution } from "../src/session/execution"
import { SessionExecutionLocal } from "../src/session/execution/local"
import { SessionProjector } from "../src/session/projector"
import { SessionRunnerModel } from "../src/session/runner/model"
import { SessionSchema } from "../src/session/schema"
import { SessionStore } from "../src/session/store"
import { TaskIsolation } from "../src/session/task-isolation"
import { Snapshot } from "../src/snapshot"
import { SystemContextBuiltIns } from "../src/system-context/builtins"
import { tmpdir } from "./fixture/tmpdir"

const final = (text: string): LLMEvent[] => [
  LLMEvent.stepStart({ index: 0 }),
  LLMEvent.textStart({ id: "text" }),
  LLMEvent.textDelta({ id: "text", text }),
  LLMEvent.textEnd({ id: "text" }),
  LLMEvent.stepFinish({ index: 0, reason: "stop" }),
  LLMEvent.finish({ reason: "stop" }),
]

async function git(directory: string, args: string[]) {
  const child = Bun.spawn(["git", "-C", directory, ...args], { stdout: "pipe", stderr: "pipe" })
  const output = await new Response(child.stdout).text()
  const error = await new Response(child.stderr).text()
  if (await child.exited) throw new Error(error)
  return output.trim()
}

test.each(["task-root", "task-subdirectory", "linked-subdirectory", "bare-linked"] as const)(
  "independent copy survives source worktree retirement: %s",
  async (scenario) => {
    await using temp = await tmpdir()
    const main = path.join(temp.path, "main")
    const linked = path.join(temp.path, "linked")
    const bare = path.join(temp.path, "bare.git")
    const subdirectory = scenario === "task-root" ? "" : "nested"
    const content = subdirectory ? "NESTED_ORIGINAL_SEED" : "ROOT_ORIGINAL_SEED"
    await mkdir(path.join(main, "nested"), { recursive: true })
    await Bun.write(path.join(main, "seed.txt"), "ROOT_ORIGINAL_SEED\n")
    await Bun.write(path.join(main, "nested", "seed.txt"), "NESTED_ORIGINAL_SEED\n")
    await Bun.write(path.join(main, ".gitattributes"), "* text eol=lf\n")
    await git(main, ["init", "--quiet"])
    await git(main, ["add", "."])
    await git(main, [
      "-c",
      "user.name=Copy Worktree Test",
      "-c",
      "user.email=copy@example.test",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=.git/no-hooks",
      "commit",
      "--quiet",
      "-m",
      "Seed fixture",
    ])
    if (scenario === "linked-subdirectory") await git(main, ["worktree", "add", "--detach", linked, "HEAD"])
    if (scenario === "bare-linked") {
      await git(main, ["clone", "--bare", main, bare])
      await git(bare, ["worktree", "add", "--detach", linked, "HEAD"])
    }
    const requests: Array<{ copy: boolean; request: LLMRequest }> = []
    const resolved: Array<{ sessionID: SessionSchema.ID; directory: string }> = []
    const model = Model.make({ id: "copy-worktree", provider: "controlled", route })
    const layer = AppNodeBuilder.build(
      LayerNode.group([
        SessionV2.node,
        SessionStore.node,
        SessionProjector.node,
        SessionExecutionLocal.node,
        LocationServiceMap.node,
        Database.node,
        EventV2.node,
        Git.node,
        FSUtil.node,
        ProjectCopy.node,
        Global.node,
        AppProcess.node,
        ProjectDirectories.node,
        BackgroundJob.node,
      ]),
      [
        [
          LayerNodePlatform.llmClient,
          Layer.succeed(
            LLMClient.Service,
            LLMClient.Service.of({
              prepare: () => Effect.die("The controlled copy provider does not prepare HTTP"),
              generate: () => Effect.succeed(LLMResponse.fromEvents(final("Copy worktree"))!),
              stream: (request) =>
                Stream.unwrap(
                  Effect.sync(() => {
                    const copy = JSON.stringify(request.messages).includes("COPY_CONTINUE")
                    requests.push({ copy, request })
                    const turn = requests.filter((item) => item.copy === copy).length
                    if (turn === 1)
                      return Stream.fromIterable([
                        LLMEvent.stepStart({ index: 0 }),
                        LLMEvent.toolCall({
                          id: copy ? "copy-read" : "source-read",
                          name: "read",
                          input: { path: "seed.txt" },
                        }),
                        LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
                        LLMEvent.finish({ reason: "tool-calls" }),
                      ])
                    return Stream.fromIterable(
                      final(
                        JSON.stringify(request.messages).includes(content)
                          ? copy
                            ? "COPY_READ_CONFIRMED"
                            : "SOURCE_READ_CONFIRMED"
                          : "SEED_READ_FAILED",
                      ),
                    )
                  }),
                ),
            }),
          ),
        ],
        [
          SessionRunnerModel.node,
          Layer.unwrap(
            Effect.gen(function* () {
              const current = yield* Location.Service
              return SessionRunnerModel.layerWith(
                (session) =>
                  Effect.sync(() => {
                    resolved.push({ sessionID: session.id, directory: current.directory })
                    return model
                  }),
                undefined,
                () => [],
              )
            }),
          ),
        ],
        [Snapshot.node, Snapshot.noopLayer],
        [SystemContextBuiltIns.node, Layer.empty],
        [Global.node, Global.layerWith({ config: path.join(temp.path, "config"), data: path.join(temp.path, "data") })],
        [
          Config.node,
          Layer.succeed(
            Config.Service,
            Config.Service.of({
              entries: () =>
                Effect.succeed([
                  new Config.Document({
                    type: "document",
                    path: path.join(temp.path, "config.json"),
                    info: new Config.Info({ autoMemoryEnabled: false, autoDreamEnabled: false }),
                  }),
                ]),
            }),
          ),
        ],
        [SessionExecution.node, SessionExecutionLocal.node],
      ],
    )
    await Effect.gen(function* () {
      const sessions = yield* SessionV2.Service
      const store = yield* SessionStore.Service
      const execution = yield* SessionExecution.Service
      const locations = yield* LocationServiceMap.Service
      const events = yield* EventV2.Service
      const fs = yield* FSUtil.Service
      const origin = Location.Ref.make({
        directory: AbsolutePath.make(path.join(scenario === "bare-linked" ? linked : main, subdirectory)),
      })
      const source = yield* sessions.create({
        location: origin,
        title: "Worktree source",
        agent: AgentV2.ID.make("build"),
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      })
      const prepared = scenario.startsWith("task-")
        ? yield* Effect.gen(function* () {
            const isolation = yield* TaskIsolation.make
            return yield* isolation.prepare({ parent: source, childID: source.id })
          }).pipe(Effect.provide(locations.get(origin).pipe(Layer.orDie)))
        : undefined
      if (prepared) yield* Effect.addFinalizer(() => prepared.release.pipe(Effect.orDie))
      if (!prepared)
        yield* events.publish(SessionEvent.Moved, {
          sessionID: source.id,
          location: { directory: AbsolutePath.make(path.join(linked, subdirectory)) },
          subdirectory: RelativePath.make(subdirectory),
          timestamp: yield* DateTime.now,
        })
      const active = yield* sessions.get(source.id)
      const oldDirectory = prepared?.state.directory ?? linked
      expect(active.location.directory).toBe(AbsolutePath.make(path.join(oldDirectory, subdirectory)))
      yield* sessions.prompt({ sessionID: source.id, prompt: { text: "SOURCE_INITIAL_READ" }, resume: false })
      yield* sessions.resume(source.id)
      expect(requests.filter((item) => !item.copy)).toHaveLength(2)
      const history = yield* sessions.messages({ sessionID: source.id, order: "asc" })
      expect(JSON.stringify(history)).toContain("SOURCE_READ_CONFIRMED")
      const copy = yield* SessionCopy.copy(
        {
          source: yield* sessions.get(source.id),
          id: SessionSchema.ID.create(),
          metadata: {
            agentView: { background: true, sourceDirectory: active.location.directory, createdAt: 1, pinned: false },
          },
        },
        sessions,
      )
      const expected = scenario === "bare-linked" ? path.join(linked, subdirectory) : path.join(main, subdirectory)
      expect(copy.location.directory).toBe(AbsolutePath.make(expected))
      expect(copy.parentID).toBeUndefined()
      expect(copy.metadata?.taskIsolation).toBeUndefined()
      expect(copy.metadata?.sessionWorktree).toBeUndefined()
      expect(copy.metadata?.agentView).toMatchObject({ sourceDirectory: expected })
      expect(copy.metadata?.copiedWorktree).toEqual(
        scenario === "bare-linked" ? undefined : { sourceDirectory: oldDirectory },
      )
      const copied = yield* sessions.messages({ sessionID: copy.id, order: "asc" })
      expect(copied).toHaveLength(history.length)
      expect(copied.every((message) => message.metadata?.copiedFromSession === source.id)).toBe(true)
      expect(JSON.stringify(copied)).toContain("source-read")
      expect(JSON.stringify(copied)).toContain("SOURCE_READ_CONFIRMED")
      if (prepared) {
        expect(yield* prepared.finish).toEqual({ directory: oldDirectory, retained: false })
        expect(yield* fs.isDir(AbsolutePath.make(oldDirectory))).toBe(false)
      }
      if (scenario === "linked-subdirectory") {
        yield* events.publish(SessionEvent.Moved, {
          sessionID: source.id,
          location: origin,
          subdirectory: RelativePath.make(subdirectory),
          timestamp: yield* DateTime.now,
        })
        yield* Effect.promise(() => git(main, ["worktree", "remove", linked]))
        expect(yield* fs.isDir(AbsolutePath.make(oldDirectory))).toBe(false)
      }
      if (scenario === "bare-linked") {
        expect(
          yield* Effect.promise(() => git(linked, ["rev-parse", "--path-format=absolute", "--git-common-dir"])),
        ).toBe(bare.replaceAll("\\", "/"))
        expect(yield* fs.isDir(AbsolutePath.make(oldDirectory))).toBe(true)
      }
      expect(yield* fs.isDir(copy.location.directory)).toBe(true)
      expect(yield* Effect.promise(() => Bun.file(path.join(copy.location.directory, "seed.txt")).text())).toBe(
        content + "\n",
      )
      yield* sessions.prompt({
        sessionID: copy.id,
        prompt: { text: "COPY_CONTINUE read the seed from this working directory" },
      })
      yield* execution.wait(copy.id)
      const continued = yield* sessions.messages({ sessionID: copy.id, order: "asc" })
      const read = continued
        .flatMap((message) => (message.type === "assistant" ? message.content : []))
        .find((part) => part.type === "tool" && part.id === "copy-read")
      expect(read).toMatchObject({ type: "tool", state: { status: "completed" } })
      expect(JSON.stringify(read)).toContain(content)
      expect(JSON.stringify(continued)).toContain("COPY_READ_CONFIRMED")
      expect(requests.filter((item) => item.copy)).toHaveLength(2)
      expect(requests.filter((item) => !item.copy)).toHaveLength(2)
      expect(resolved.filter((item) => item.sessionID === copy.id).every((item) => item.directory === expected)).toBe(
        true,
      )
      expect((yield* sessions.messages({ sessionID: source.id, order: "asc" })).map((message) => message.id)).toEqual(
        history.map((message) => message.id),
      )
      const retried = yield* SessionCopy.copy({ source: yield* sessions.get(source.id), id: copy.id }, sessions)
      expect(retried.location).toEqual(copy.location)
      expect(yield* store.get(copy.id)).toMatchObject({ location: copy.location })
      expect(requests).toHaveLength(4)
    }).pipe(Effect.provide(layer), Effect.scoped, Effect.timeout("40 seconds"), Effect.runPromise)
  },
  60_000,
)
