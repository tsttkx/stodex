import { expect, test } from "bun:test"
import path from "node:path"
import { Effect, Layer, Stream } from "effect"
import { LLMClient, LLMEvent, LLMResponse, Model, type LLMRequest } from "@opencode-ai/llm"
import { route } from "@opencode-ai/llm/protocols/openai-chat"
import { AgentV2 } from "../src/agent"
import { ModelV2 } from "../src/model"
import { BackgroundJob } from "../src/background-job"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNodePlatform } from "../src/effect/app-node-platform"
import { LayerNode } from "../src/effect/layer-node"
import { EventV2 } from "../src/event"
import { Global } from "../src/global"
import { Location } from "../src/location"
import { LocationServiceMap } from "../src/location-service-map"
import { AbsolutePath } from "../src/schema"
import { SessionV2 } from "../src/session"
import { SessionAgentTask } from "../src/session/agent-task"
import { SessionExecution } from "../src/session/execution"
import { SessionExecutionLocal } from "../src/session/execution/local"
import { Prompt } from "../src/session/prompt"
import { SessionProjector } from "../src/session/projector"
import { SessionRunnerModel } from "../src/session/runner/model"
import { SessionSchema } from "../src/session/schema"
import { SessionStore } from "../src/session/store"
import { Snapshot } from "../src/snapshot"
import { SystemContextBuiltIns } from "../src/system-context/builtins"
import { TeamStore } from "../src/team-store"
import { tmpdir } from "./fixture/tmpdir"

const finish = (id: string, text: string): LLMEvent[] => [
  LLMEvent.stepStart({ index: 0 }),
  LLMEvent.textStart({ id }),
  LLMEvent.textDelta({ id, text }),
  LLMEvent.textEnd({ id }),
  LLMEvent.stepFinish({ index: 0, reason: "stop" }),
  LLMEvent.finish({ reason: "stop" }),
]
const call = (id: string, name: string, input: unknown): LLMEvent[] => [
  LLMEvent.stepStart({ index: 0 }),
  LLMEvent.toolCall({ id, name, input }),
  LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
  LLMEvent.finish({ reason: "tool-calls" }),
]

test.each([
  "model-explicit",
  "model-definition",
  "model-inherit",
  "model-force",
  "model-force-reject",
  "model-fork",
  "permission-plan",
  "permission-accept",
  "permission-deny",
  "permission-strong",
  "team-mode",
  "tools-types",
  "tools-scope",
  "team-tools",
  "skills-fresh",
  "skills-worktree",
  "team-skills",
  "workflow",
] as const)(
  "agent definition reaches real execution: %s",
  (scenario) =>
    Effect.gen(function* () {
      const temp = yield* Effect.acquireRelease(Effect.promise(tmpdir), (temp) =>
        Effect.promise(() => temp[Symbol.asyncDispose]()),
      )
      const team = scenario.startsWith("team-")
      const worktree = scenario === "skills-worktree"
      const permission = scenario.startsWith("permission-")
      const blocked = scenario === "tools-types" || scenario === "model-force-reject"
      const env = {
        STODEX_EXPERIMENTAL_AGENT_TEAMS: team ? "1" : "0",
        STODEX_FORK_SUBAGENT: scenario === "model-fork" ? "1" : "0",
        STODEX_SUBAGENT_MODEL_FORCE: scenario.startsWith("model-force") ? "1" : "0",
        STODEX_SUBAGENT_MODEL: scenario.startsWith("model-") ? "controlled/environment" : "",
        STODEX_DISABLE_BACKGROUND_TASKS: "0",
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const saved = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]))
          Object.entries(env).forEach(([name, value]) => {
            process.env[name] = value
          })
          return saved
        }),
        (saved) =>
          Effect.sync(() =>
            Object.entries(saved).forEach(([name, value]) => {
              if (value === undefined) delete process.env[name]
              else process.env[name] = value
            }),
          ),
      )
      const source = path.join(temp.path, "source")
      const output = path.join(source, "changed.txt")
      yield* Effect.promise(async () => {
        await Bun.write(path.join(source, "README.md"), "Definition fixture")
        if (worktree)
          for (const args of [
            ["init", "--quiet"],
            ["add", "README.md"],
            [
              "-c",
              "user.name=Definition test",
              "-c",
              "user.email=definition@example.test",
              "-c",
              "commit.gpgsign=false",
              "-c",
              "core.hooksPath=.git/no-hooks",
              "commit",
              "--quiet",
              "-m",
              "Fixture",
            ],
          ]) {
            const process = Bun.spawn(["git", ...args], { cwd: source, stdout: "ignore", stderr: "pipe" })
            const error = await new Response(process.stderr).text()
            if ((await process.exited) !== 0) throw new Error(error)
          }
        await Bun.write(
          path.join(temp.path, "config", "stodex.json"),
          JSON.stringify({
            autoMemoryEnabled: false,
            autoDreamEnabled: false,
            providers: {
              controlled: {
                models: Object.fromEntries(
                  ["parent", "definition", "environment", "claude-sonnet-5"].map((name) => [name, {}]),
                ),
              },
            },
            agents: {
              build: {
                permissions: [{ action: "*", resource: "*", effect: "allow" }],
                ...(scenario === "tools-types" ? { tools: ["Agent(allowed)", "Read"] } : {}),
              },
            },
          }),
        )
        await Bun.write(
          path.join(source, ".stodex", "skills", "review", "SKILL.md"),
          "---\nname: review\ndescription: Review method\n---\nSOURCE_SKILL_BODY_MUST_BE_PRELOADED",
        )
        await Bun.write(
          path.join(source, ".stodex", "agents", "reviewer.md"),
          `---\n${JSON.stringify(
            {
              name: "reviewer",
              mode: "subagent",
              description: "Definition runtime probe",
              model: scenario === "model-inherit" ? "inherit" : "controlled/definition",
              permissions: [{ action: "*", resource: "*", effect: "allow" }],
              ...(permission
                ? {
                    permissionMode: ["permission-plan", "permission-strong"].includes(scenario)
                      ? "plan"
                      : "acceptEdits",
                  }
                : {}),
              ...(scenario === "team-mode" ? { permissionMode: "bypassPermissions" } : {}),
              ...(["tools-scope", "team-tools"].includes(scenario) ? { tools: ["Read"] } : {}),
              ...(scenario.includes("skills") ? { skills: ["review"] } : {}),
            },
            null,
            2,
          )}\n---\nREVIEWER_ROLE_BODY`,
        )
      })
      const requests: LLMRequest[] = []
      const layer = AppNodeBuilder.build(
        LayerNode.group([
          Database.node,
          BackgroundJob.node,
          EventV2.node,
          SessionProjector.node,
          SessionStore.node,
          SessionV2.node,
          SessionExecutionLocal.node,
          LocationServiceMap.node,
          TeamStore.node,
        ]),
        [
          [
            LayerNodePlatform.llmClient,
            Layer.succeed(
              LLMClient.Service,
              LLMClient.Service.of({
                prepare: () => Effect.die("Unexpected network preparation"),
                stream: (request) => {
                  requests.push(request)
                  const turn = requests.filter((item) => item.querySource === request.querySource).length
                  if (request.querySource === "repl_main_thread")
                    return Stream.fromIterable(
                      turn === 1
                        ? call("launch", "Task", {
                            name: "reviewer",
                            subagent_type: scenario === "model-fork" ? "fork" : "reviewer",
                            description: "Check definition",
                            prompt: "CHECK_DEFINITION",
                            ...(["model-explicit", "model-force-reject", "model-fork"].includes(scenario)
                              ? { model: "sonnet" }
                              : {}),
                            ...(worktree ? { isolation: "worktree" } : {}),
                          })
                        : finish(`main-${turn}`, "MAIN_COMPLETE"),
                    )
                  if (request.querySource?.startsWith("agent:"))
                    return Stream.fromIterable(
                      turn === 1 && (permission || scenario === "tools-scope")
                        ? call("mutate", "write", { path: output, content: "CHILD_WRITE" })
                        : turn === 1 && scenario === "team-tools"
                          ? call("create-task", "TaskCreate", {
                              subject: "Definition task",
                              description: "Team tools retained",
                            })
                          : finish(`child-${turn}`, "CHILD_COMPLETE"),
                    )
                  return Stream.fromIterable(finish("other", "Unused helper"))
                },
                generate: () => Effect.succeed(LLMResponse.fromEvents(finish("title", "Definition verification"))!),
              }),
            ),
          ],
          [
            SessionRunnerModel.node,
            SessionRunnerModel.layerWith(
              (session) =>
                Effect.succeed(
                  Model.make({
                    id: session.model?.id ?? "parent",
                    provider: "controlled",
                    route,
                  }),
                ),
              undefined,
              () => ["BASE_MODEL_INSTRUCTIONS"],
            ),
          ],
          [Snapshot.node, Snapshot.noopLayer],
          [SystemContextBuiltIns.node, Layer.empty],
          [
            Global.node,
            Global.layerWith({ config: path.join(temp.path, "config"), data: path.join(temp.path, "data") }),
          ],
          [SessionExecution.node, SessionExecutionLocal.node],
        ],
      )
      yield* Effect.gen(function* () {
        const sessions = yield* SessionV2.Service
        const jobs = yield* BackgroundJob.Service
        const store = yield* SessionStore.Service
        const database = yield* Database.Service
        const parentMode =
          scenario === "permission-strong"
            ? "auto"
            : scenario === "team-mode"
              ? "dontAsk"
              : permission
                ? "default"
                : undefined
        const parent = yield* sessions.create({
          location: Location.Ref.make({ directory: AbsolutePath.make(source) }),
          agent: AgentV2.ID.make("build"),
          title: "Definition test",
          metadata: {
            ...(parentMode ? { permissionMode: parentMode } : {}),
            ...(scenario === "workflow" ? { staticWorkflow: {} } : {}),
          },
          permissions: permission
            ? [
                {
                  action: "edit",
                  resource: "*",
                  effect: scenario === "permission-strong" ? "allow" : "ask",
                  origin: "mode",
                },
                ...(scenario === "permission-deny" ? [{ action: "edit", resource: "*", effect: "deny" as const }] : []),
              ]
            : [{ action: "*", resource: "*", effect: "allow" }],
        })
        yield* sessions.prompt({
          sessionID: parent.id,
          prompt: Prompt.make({ text: "Delegate the check", execution: { interactive: team } }),
          resume: false,
        })
        yield* sessions.resume(parent.id)
        const job = (yield* jobs.list()).find(
          (job) => job.metadata?.ordinaryTask === true || job.metadata?.teamTask === true,
        )
        if (team || scenario === "model-fork") {
          expect(job).toBeDefined()
          if (job) yield* jobs.wait({ id: job.id })
        }
        const taskPart = (yield* sessions.context(parent.id))
          .flatMap((message) => (message.type === "assistant" ? message.content : []))
          .find((part) => part.type === "tool" && part.id === "launch")
        if (blocked) {
          expect(taskPart).toMatchObject({ type: "tool", state: { status: "error" } })
          expect(JSON.stringify(taskPart)).toContain(
            scenario === "tools-types" ? "tools definition" : "SUBAGENT_MODEL_FORCE",
          )
          expect(requests.filter((request) => request.querySource?.startsWith("agent:"))).toHaveLength(0)
          expect(job).toBeUndefined()
          return
        }
        expect(taskPart).toMatchObject({ type: "tool", state: { status: "completed" } })
        const childRequests = requests.filter((request) => request.querySource?.startsWith("agent:"))
        expect(childRequests.length).toBeGreaterThan(0)
        const child = job ? yield* store.get(SessionSchema.ID.make(String(job.metadata?.sessionId))) : undefined
        if (scenario.startsWith("model-")) {
          const expected =
            scenario === "model-explicit"
              ? "claude-sonnet-5"
              : scenario === "model-force"
                ? "environment"
                : scenario === "model-inherit" || scenario === "model-fork"
                  ? "parent"
                  : "definition"
          expect(String(childRequests[0].model.id)).toBe(expected)
          expect(child?.model?.id).toBe(ModelV2.ID.make(expected))
          expect(
            Object.keys(requests[0].tools.find((tool) => tool.name === "Task")?.inputSchema.properties ?? {}).includes(
              "model",
            ),
          ).toBe(scenario !== "model-force")
        }
        if (permission) {
          expect(child?.metadata?.permissionMode).toBe(
            scenario === "permission-plan" ? "plan" : scenario === "permission-strong" ? "auto" : "acceptEdits",
          )
          expect(yield* Effect.promise(() => Bun.file(output).exists())).toBe(
            scenario === "permission-accept" || scenario === "permission-strong",
          )
          if (job) expect((yield* SessionAgentTask.get(database.db, job.id))?.outcome?.status).toBe("completed")
        }
        if (scenario === "team-mode") expect(child?.metadata?.permissionMode).toBe("default")
        if (scenario === "tools-scope") {
          expect(childRequests[0].tools.map((tool) => tool.name)).toEqual(["read"])
          expect(yield* Effect.promise(() => Bun.file(output).exists())).toBe(false)
        }
        if (scenario === "team-tools") {
          expect(childRequests[0].tools.map((tool) => tool.name)).toEqual(
            expect.arrayContaining(["read", "SendMessage", "TaskCreate", "TaskGet", "TaskList", "TaskUpdate"]),
          )
          expect(childRequests[0].tools.some((tool) => tool.name === "write")).toBe(false)
          expect((yield* sessions.tasks(parent.id)).tasks.some((task) => task.subject === "Definition task")).toBe(true)
        }
        if (scenario.includes("skills")) {
          expect(JSON.stringify(childRequests[0].system).includes("SOURCE_SKILL_BODY_MUST_BE_PRELOADED")).toBe(!team)
          if (worktree && job)
            expect((yield* SessionAgentTask.get(database.db, job.id))?.query.isolation).toBe("worktree")
        }
        if (scenario === "workflow") {
          expect(job).toBeUndefined()
          expect(String(childRequests[0].model.id)).toBe("parent")
          expect(
            Object.keys(requests[0].tools.find((tool) => tool.name === "Task")?.inputSchema.properties ?? {}),
          ).not.toContain("model")
        }
      }).pipe(Effect.provide(layer))
    }).pipe(Effect.scoped, Effect.timeout("35 seconds"), Effect.runPromise),
  40_000,
)
