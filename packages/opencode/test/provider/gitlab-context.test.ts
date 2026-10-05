import { expect, spyOn, test } from "bun:test"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import {
  GitLabWorkflowClient,
  GitLabWorkflowLanguageModel,
  GitLabWorkflowTokenClient,
  type GitLabWorkflowContext,
  type StartRequest,
  type WorkflowClientEvent,
} from "gitlab-ai-provider"
import { tmpdir } from "../fixture/fixture"

function transport() {
  const events = new Map<GitLabWorkflowClient, (event: WorkflowClientEvent) => void>()
  const starts: { client: GitLabWorkflowClient; request: StartRequest }[] = []
  const waiting = new Map<number, ReturnType<typeof Promise.withResolvers<(typeof starts)[number]>>>()
  const responses = new Map<string, ReturnType<typeof Promise.withResolvers<string>>>()
  const created: string[] = []
  const mocks = [
    spyOn(GitLabWorkflowTokenClient.prototype, "getToken").mockResolvedValue({
      gitlab_rails: { base_url: "https://gitlab.invalid", token: "test", token_expires_at: "2100-01-01" },
      duo_workflow_service: {
        base_url: "https://workflow.invalid",
        token: "test",
        secure: true,
        token_expires_at: 4102444800,
        headers: {},
      },
      duo_workflow_executor: { executor_binary_url: "", version: "test" },
    }),
    spyOn(GitLabWorkflowTokenClient.prototype, "createWorkflow").mockImplementation(async (goal) => {
      created.push(goal)
      return `workflow-${created.length}`
    }),
    spyOn(GitLabWorkflowClient.prototype, "connect").mockImplementation(async function (
      this: GitLabWorkflowClient,
      _,
      onEvent,
    ) {
      events.set(this, onEvent)
    }),
    spyOn(GitLabWorkflowClient.prototype, "sendStartRequest").mockImplementation(function (
      this: GitLabWorkflowClient,
      request,
    ) {
      const item = { client: this, request }
      starts.push(item)
      waiting.get(starts.length - 1)?.resolve(item)
    }),
    spyOn(GitLabWorkflowClient.prototype, "sendActionResponse").mockImplementation((id, result) => {
      responses.get(id)?.resolve(result)
    }),
    spyOn(GitLabWorkflowClient.prototype, "stop").mockImplementation(() => {}),
    spyOn(GitLabWorkflowClient.prototype, "close").mockImplementation(() => {}),
  ]
  return {
    created,
    wait(index: number) {
      const existing = starts[index]
      if (existing) return Promise.resolve(existing)
      const pending = Promise.withResolvers<(typeof starts)[number]>()
      waiting.set(index, pending)
      return pending.promise
    },
    emit(client: GitLabWorkflowClient, event: WorkflowClientEvent) {
      const callback = events.get(client)
      if (!callback) throw new Error("Missing connected client")
      callback(event)
    },
    tool(client: GitLabWorkflowClient, id: string) {
      const result = Promise.withResolvers<string>()
      responses.set(id, result)
      const callback = events.get(client)
      if (!callback) throw new Error("Missing connected client")
      callback({ type: "tool-request", requestID: id, data: { name: "read", args: "{}" } })
      return result.promise
    },
    [Symbol.dispose]() {
      for (const mock of mocks) mock.mockRestore()
    },
  }
}

function model(directory: string) {
  return new GitLabWorkflowLanguageModel(
    "duo-workflow-sonnet-4-5",
    {
      provider: "gitlab.workflow",
      instanceUrl: "https://gitlab.invalid",
      getHeaders: () => ({}),
      fetch: Object.assign(
        async () => {
          throw new Error("Unexpected real GitLab request")
        },
        {
          preconnect() {
            throw new Error("Unexpected real GitLab preconnect")
          },
        },
      ),
    },
    { projectId: "test/project", workingDirectory: directory },
  )
}

function options(goal: string): LanguageModelV3CallOptions {
  return {
    prompt: [{ role: "user", content: [{ type: "text", text: goal }] }],
    tools: ["read", "shell"].map((name) => ({ type: "function", name, inputSchema: { type: "object" } })),
  }
}

test("GitLab concurrent streams retain their own tools, approvals, usage, and session continuation", async () => {
  await using tmp = await tmpdir()
  using wire = transport()
  const language = model(tmp.path)
  const approvals: string[] = []
  const usage: string[] = []
  const context = (sessionID: string): GitLabWorkflowContext => ({
    sessionID,
    sessionPreapprovedTools: ["read"],
    toolExecutor: async () => ({ result: sessionID }),
    approvalHandler: async () => {
      approvals.push(sessionID)
      return { approved: true }
    },
    onUsageUpdate: () => {
      usage.push(sessionID)
    },
  })
  const first = language.doStream(options("first-a"), context("session-a"))
  const second = language.doStream(options("first-b"), context("session-b"))
  language.sessionID = "wrong-session"
  language.toolExecutor = async () => ({ result: "wrong-tool" })
  language.approvalHandler = async () => {
    approvals.push("wrong-approval")
    return { approved: false }
  }
  language.onUsageUpdate = () => {
    usage.push("wrong-usage")
  }
  await Promise.all([first, second])
  const started = await Promise.all([wire.wait(0), wire.wait(1)])
  const a = started.find((item) => item.request.goal === "first-a")!
  const b = started.find((item) => item.request.goal === "first-b")!
  expect(a.request.workflowID).not.toBe(b.request.workflowID)
  expect(await wire.tool(a.client, "tool-a")).toBe("session-a")
  expect(await wire.tool(b.client, "tool-b")).toBe("session-b")
  expect(usage).toEqual(["session-a", "session-b"])
  wire.emit(a.client, { type: "approval-required", tools: [{ name: "shell", args: "{}" }] })
  const approved = await wire.wait(2)
  expect(approvals).toEqual(["session-a"])
  expect(approved.request.workflowID).toBe(a.request.workflowID)
  wire.emit(approved.client, { type: "completed" })
  wire.emit(b.client, { type: "completed" })
  await language.doStream(options("second-a"), context("session-a"))
  const continued = await wire.wait(3)
  expect(continued.request.workflowID).toBe(a.request.workflowID)
  expect(wire.created).toEqual(["first-a", "first-b"])
  wire.emit(continued.client, { type: "completed" })
})

test("GitLab explicit empty preapprovals stay empty while legacy calls retain SDK defaults", async () => {
  await using tmp = await tmpdir()
  using wire = transport()
  const language = model(tmp.path)
  language.sessionPreapprovedTools = ["shell"]
  await language.doStream(options("explicit"), {
    sessionID: "explicit",
    toolExecutor: null,
    sessionPreapprovedTools: [],
  })
  const explicit = await wire.wait(0)
  expect(explicit.request.preapproved_tools).toEqual([])
  wire.emit(explicit.client, { type: "completed" })
  language.sessionID = "legacy"
  await language.doStream(options("legacy"))
  const legacy = await wire.wait(1)
  expect(legacy.request.preapproved_tools).toEqual(["read", "shell", "shell"])
  wire.emit(legacy.client, { type: "completed" })
})

test("GitLab snapshots context before await, including preapproval arrays", async () => {
  await using tmp = await tmpdir()
  using wire = transport()
  const language = model(tmp.path)
  const approvals = ["read"]
  const context: GitLabWorkflowContext = {
    sessionID: "original",
    toolExecutor: async () => ({ result: "original" }),
    sessionPreapprovedTools: approvals,
  }
  const pending = language.doStream(options("snapshot"), context)
  context.sessionID = "mutated"
  context.toolExecutor = async () => ({ result: "mutated" })
  approvals.push("shell")
  await pending
  const started = await wire.wait(0)
  expect(started.request.preapproved_tools).toEqual(["read"])
  expect(await wire.tool(started.client, "snapshot-tool")).toBe("original")
  wire.emit(started.client, { type: "completed" })
  await language.doStream(options("continue"), {
    sessionID: "original",
    toolExecutor: null,
    sessionPreapprovedTools: [],
  })
  const continued = await wire.wait(1)
  expect(continued.request.workflowID).toBe(started.request.workflowID)
  expect(wire.created).toHaveLength(1)
  wire.emit(continued.client, { type: "completed" })
})

test("GitLab same-session concurrent streams keep invocation-specific callbacks", async () => {
  await using tmp = await tmpdir()
  using wire = transport()
  const language = model(tmp.path)
  const context = (result: string): GitLabWorkflowContext => ({
    sessionID: "shared-session",
    toolExecutor: async () => ({ result }),
    sessionPreapprovedTools: [],
  })
  await language.doStream(options("seed"), context("seed"))
  const seed = await wire.wait(0)
  wire.emit(seed.client, { type: "completed" })
  await Promise.all([
    language.doStream(options("parallel-a"), context("a")),
    language.doStream(options("parallel-b"), context("b")),
  ])
  const started = await Promise.all([wire.wait(1), wire.wait(2)])
  for (const item of started) {
    expect(item.request.workflowID).toBe(seed.request.workflowID)
    expect(await wire.tool(item.client, item.request.goal)).toBe(item.request.goal === "parallel-a" ? "a" : "b")
    wire.emit(item.client, { type: "completed" })
  }
  expect(wire.created).toHaveLength(1)
})

test("GitLab cancellation clears only the captured session workflow", async () => {
  await using tmp = await tmpdir()
  using wire = transport()
  const language = model(tmp.path)
  const context = (sessionID: string): GitLabWorkflowContext => ({
    sessionID,
    toolExecutor: null,
    sessionPreapprovedTools: [],
  })
  const cancelled = await language.doStream(options("cancel-a"), context("session-a"))
  const a = await wire.wait(0)
  await language.doStream(options("keep-b"), context("session-b"))
  const b = await wire.wait(1)
  language.sessionID = "session-b"
  await cancelled.stream.cancel()
  wire.emit(b.client, { type: "completed" })
  await language.doStream(options("continue-b"), context("session-b"))
  const continued = await wire.wait(2)
  expect(continued.request.workflowID).toBe(b.request.workflowID)
  wire.emit(continued.client, { type: "completed" })
  await language.doStream(options("restart-a"), context("session-a"))
  const restarted = await wire.wait(3)
  expect(restarted.request.workflowID).not.toBe(a.request.workflowID)
  expect(wire.created).toEqual(["cancel-a", "keep-b", "restart-a"])
  wire.emit(restarted.client, { type: "completed" })
})

test("GitLab nonstreaming calls forward explicit context into the real stream implementation", async () => {
  await using tmp = await tmpdir()
  using wire = transport()
  const language = model(tmp.path)
  const generated = language.doGenerate(options("generate"), {
    sessionID: "generated-session",
    toolExecutor: async () => ({ result: "generated-tool" }),
    sessionPreapprovedTools: [],
  })
  const started = await wire.wait(0)
  expect(started.request.preapproved_tools).toEqual([])
  expect(await wire.tool(started.client, "generated-call")).toBe("generated-tool")
  wire.emit(started.client, { type: "completed" })
  expect((await generated).finishReason.unified).toBe("stop")
  await language.doStream(options("continued"), {
    sessionID: "generated-session",
    toolExecutor: null,
    sessionPreapprovedTools: [],
  })
  const continued = await wire.wait(1)
  expect(continued.request.workflowID).toBe(started.request.workflowID)
  wire.emit(continued.client, { type: "completed" })
})
