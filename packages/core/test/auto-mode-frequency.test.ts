import { afterAll, expect } from "bun:test"
import path from "node:path"
import { Effect, Fiber, Layer, Queue, Schema, Scope, Stream } from "effect"
import { LLMClient, LLMEvent, LLMResponse, Model, type LLMClientShape } from "@stodex-ai/llm"
import { route } from "@stodex-ai/llm/protocols/openai-chat"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { LayerNodePlatform } from "../src/effect/app-node-platform"
import { AgentV2 } from "../src/agent"
import { Config } from "../src/config"
import { Database } from "../src/database/database"
import { EventV2 } from "../src/event"
import { Global } from "../src/global"
import { Hook } from "../src/hook"
import { Location } from "../src/location"
import { PermissionV2 } from "../src/permission"
import { AgentPlugin } from "../src/plugin/agent"
import { Project } from "../src/project"
import { ProjectTable } from "../src/project/sql"
import { SessionV2 } from "../src/session"
import { SessionExecution } from "../src/session/execution"
import { Prompt } from "../src/session/prompt"
import { SessionProjector } from "../src/session/projector"
import { SessionRunner } from "../src/session/runner"
import { node } from "../src/session/runner/llm"
import { SessionRunnerModel } from "../src/session/runner/model"
import { SessionTable } from "../src/session/sql"
import { SessionTranscript } from "../src/session/transcript"
import { Snapshot } from "../src/snapshot"
import { SystemContext } from "../src/system-context"
import { SystemContextRegistry } from "../src/system-context/registry"
import { SkillGuidance } from "../src/skill/guidance"
import { ReferenceGuidance } from "../src/reference/guidance"
import { Tool } from "../src/tool/tool"
import { ToolRegistry } from "../src/tool/registry"
import type { PermissionV1 } from "../src/v1/permission"
import { tempLocationLayer } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { agentHost, host } from "./plugin/host"

type PermissionMode = "default" | "acceptEdits" | "plan" | "auto" | "bypassPermissions" | "dontAsk"
// Exercise the real UI mode rules without pulling the full terminal type graph
// into Core's typecheck. This import is test-only.
const { permissionModeRules } = await import(path.resolve(import.meta.dir, "../../tui/src-ink/permission-mode.ts")) as {
  permissionModeRules(mode: PermissionMode, hasPlanAgent: boolean): PermissionV1.Ruleset
}

// Characterization, not a policy conformance suite: assertions verify that every
// call settles and no approval remains pending. Review the emitted observations
// separately; zero prompts can also mean a denial or an authorization defect.
type Scenario = {
  name: string
  tool: string
  action: string
  resource?: string
  mode?: PermissionMode
  metadata?: Record<string, unknown>
  security?: boolean
  rule?: "allow" | "ask" | "deny"
  scopedRule?: boolean
  verdict?: "allow" | "deny" | "invalid" | "error" | "alternating"
  reply?: "once" | "always" | "reject"
  count?: number
  hookAsk?: boolean
  batch?: boolean
  firstAction?: string
  agentRule?: "ask" | "deny"
  ruleBeforeMode?: boolean
  legacyMode?: boolean
  omitMode?: boolean
  builtin?: boolean
  hostMode?: PermissionMode
}

const scenarios: Scenario[] = [
  { name: "auto/builtin-external-read", builtin: true, tool: "read", firstAction: "external_directory", action: "read", resource: "C:/Users/PC/.config/stodex/projects/D--ts5/memory/reference_hot_search_sources.md", count: 1 },
  { name: "auto/builtin-external-sensitive", builtin: true, tool: "read", firstAction: "external_directory", action: "read", resource: "C:/outside/.env", count: 1 },
  { name: "auto/builtin-external-edit", builtin: true, tool: "edit", firstAction: "external_directory", action: "edit", count: 1 },
  { name: "auto/builtin-external-explicit-ask", builtin: true, tool: "read", action: "external_directory", rule: "ask", count: 1 },
  { name: "auto/builtin-external-explicit-deny", builtin: true, tool: "read", action: "external_directory", rule: "deny", count: 1 },
  { name: "auto/builtin-external-hook", builtin: true, tool: "read", action: "external_directory", hookAsk: true, count: 1 },
  { name: "default/builtin-external", builtin: true, tool: "read", action: "external_directory", mode: "default", count: 1 },
  { name: "acceptEdits/builtin-external", builtin: true, tool: "read", action: "external_directory", mode: "acceptEdits", count: 1 },
  { name: "auto/builtin-static-external", builtin: true, tool: "read", action: "external_directory", metadata: { staticWorkflow: {} }, count: 1 },
  { name: "dynamic-child/builtin-external", builtin: true, tool: "read", action: "external_directory", mode: "acceptEdits", metadata: { dynamicWorkflow: { workflowID: "matrix-workflow", hostSessionID: "ses_matrix_host", interactive: true } }, count: 1 },
  { name: "dynamic-child/auto-host-external", builtin: true, tool: "read", action: "external_directory", mode: "acceptEdits", hostMode: "auto", metadata: { dynamicWorkflow: { workflowID: "matrix-workflow", hostSessionID: "ses_matrix_host", interactive: true } }, count: 1 },
  { name: "dynamic-child/auto-host-bash", builtin: true, tool: "bash", action: "bash", security: true, mode: "acceptEdits", hostMode: "auto", metadata: { dynamicWorkflow: { workflowID: "matrix-workflow", hostSessionID: "ses_matrix_host", interactive: true } }, count: 3 },
  ...["read", "grep", "glob", "lsp", "skill", "websearch", "webfetch", "mcp__fixture__lookup"].map(tool => ({ name: `auto/${tool}`, tool, action: tool })),
  ...["edit", "write", "apply_patch"].map(tool => ({ name: `auto/${tool}`, tool, action: "edit" })),
  { name: "auto/bash", tool: "bash", action: "bash" },
  { name: "auto/bash-syntax", tool: "bash", action: "bash", security: true },
  { name: "auto/Monitor", tool: "Monitor", action: "bash", security: true },
  { name: "auto/external-read", tool: "read", action: "external_directory" },
  { name: "auto/sensitive-read-ask", tool: "read", action: "read", resource: ".env", rule: "ask", scopedRule: true },
  { name: "auto/webfetch-ask", tool: "webfetch", action: "webfetch", rule: "ask", scopedRule: true },
  { name: "auto/mcp-ask", tool: "mcp__fixture__lookup", action: "mcp__fixture__lookup", rule: "ask", scopedRule: true },
  { name: "auto/Agent-ask", tool: "task", action: "task", resource: "general", rule: "ask", scopedRule: true },
  { name: "auto/ordinary-child", tool: "bash", action: "bash", metadata: { child: true } },
  { name: "auto/explicit-ask", tool: "bash", action: "bash", rule: "ask", scopedRule: true },
  { name: "auto/explicit-ask-remember", tool: "bash", action: "bash", rule: "ask", scopedRule: true, reply: "always" },
  { name: "auto/external-ask-remember", tool: "read", action: "external_directory", agentRule: "ask", reply: "always" },
  { name: "auto/explicit-deny", tool: "bash", action: "bash", rule: "deny", scopedRule: true },
  { name: "auto/agent-ask", tool: "bash", action: "bash", agentRule: "ask" },
  { name: "auto/agent-deny", tool: "bash", action: "bash", agentRule: "deny" },
  { name: "auto/session-ask-before-mode", tool: "bash", action: "bash", rule: "ask", ruleBeforeMode: true },
  { name: "auto/session-deny-before-mode", tool: "bash", action: "bash", rule: "deny", ruleBeforeMode: true },
  { name: "auto/edit-ask", tool: "edit", action: "edit", rule: "ask", ruleBeforeMode: true },
  { name: "auto/legacy-mode", tool: "bash", action: "bash", legacyMode: true },
  { name: "auto/legacy-custom-ask", tool: "bash", action: "bash", legacyMode: true, rule: "ask", ruleBeforeMode: true },
  { name: "auto/unmarked-ask", tool: "bash", action: "bash", omitMode: true, rule: "ask" },
  { name: "auto/deny-after-external-approval", tool: "bash", action: "bash", firstAction: "external_directory", rule: "deny", scopedRule: true },
  { name: "auto/ask-after-external-approval", tool: "bash", action: "bash", firstAction: "external_directory", rule: "ask", scopedRule: true },
  { name: "auto/saved-allow", tool: "bash", action: "bash", rule: "allow", scopedRule: true },
  { name: "auto/hook-ask", tool: "bash", action: "bash", hookAsk: true },
  { name: "auto/non-shell-security", tool: "write", action: "edit", security: true },
  { name: "auto/classifier-block", tool: "bash", action: "bash", verdict: "deny", reply: "once" },
  { name: "auto/classifier-block-remember", tool: "bash", action: "bash", verdict: "deny", reply: "always" },
  { name: "auto/classifier-block-reject", tool: "bash", action: "bash", verdict: "deny", reply: "reject" },
  { name: "auto/classifier-total-limit", tool: "bash", action: "bash", verdict: "alternating", count: 30 },
  { name: "auto/classifier-unavailable", tool: "bash", action: "bash", verdict: "invalid" },
  { name: "auto/classifier-provider-error", tool: "bash", action: "bash", verdict: "error" },
  { name: "auto/workflow-launch-once", tool: "workflow", action: "workflow.start", reply: "once" },
  { name: "auto/workflow-launch-remember", tool: "workflow", action: "workflow.start", reply: "always" },
  { name: "auto/workflow-explicit-ask-remember", tool: "workflow", action: "workflow.start", rule: "ask", reply: "always" },
  { name: "auto/static-session", tool: "bash", action: "bash", metadata: { staticWorkflow: {} } },
  { name: "auto/static-session-allow", tool: "bash", action: "bash", rule: "allow", metadata: { staticWorkflow: {} } },
  { name: "auto/static-control", tool: "coordinator_control", action: "coordinator_control", rule: "ask" },
  ...["bash", "webfetch", "websearch", "mcp__fixture__lookup", "edit", "external_directory"].map(action => ({
    name: `dynamic-child/${action}${action === "edit" ? "" : "-ask"}`, tool: action === "external_directory" ? "read" : action, action,
    mode: "acceptEdits" as const, metadata: { dynamicWorkflow: { workflowID: "matrix-workflow", hostSessionID: "ses_matrix_host", interactive: true } },
    rule: action === "edit" ? "allow" as const : "ask" as const,
  })),
  { name: "dynamic-child/bash-remember", tool: "bash", action: "bash", mode: "acceptEdits", reply: "always", metadata: { dynamicWorkflow: { workflowID: "matrix-workflow", hostSessionID: "ses_matrix_host", interactive: true } } },
  { name: "dynamic-child/noninteractive", tool: "bash", action: "bash", mode: "acceptEdits", metadata: { dynamicWorkflow: { workflowID: "matrix-workflow", hostSessionID: "ses_matrix_host", interactive: false } } },
  ...["read", "websearch", "webfetch", "mcp__fixture__lookup"].map(action => ({
    name: `dynamic-child/${action}-default`, tool: action, action, mode: "acceptEdits" as const,
    metadata: { dynamicWorkflow: { workflowID: "matrix-workflow", hostSessionID: "ses_matrix_host", interactive: true } },
  })),
  { name: "dynamic-child/bash-security-remember", tool: "bash", action: "bash", mode: "acceptEdits", security: true, reply: "always", metadata: { dynamicWorkflow: { workflowID: "matrix-workflow", hostSessionID: "ses_matrix_host", interactive: true } } },
  { name: "bypassPermissions/bash-security", tool: "bash", action: "bash", mode: "bypassPermissions", security: true },
  { name: "acceptEdits/external_directory", tool: "read", action: "external_directory", mode: "acceptEdits" },
  { name: "parallel/workflow-launch-remember", tool: "workflow", action: "workflow.start", batch: true, reply: "always" },
  { name: "parallel/classifier-block", tool: "bash", action: "bash", verdict: "deny", batch: true },
  { name: "parallel/classifier-block-remember", tool: "bash", action: "bash", verdict: "deny", batch: true, reply: "always" },
  ...(["default", "acceptEdits", "plan", "bypassPermissions", "dontAsk"] as const).flatMap(mode =>
    ["read", "edit", "bash", "webfetch", "workflow.start"].map(action => ({ name: `${mode}/${action}`, mode, tool: action === "workflow.start" ? "workflow" : action, action }))),
]

const model = Model.make({ id: "matrix", provider: "fixture", route })
const config = Layer.succeed(Config.Service, Config.Service.of({ entries: () => Effect.succeed([]) }))
const observations: { name: string; calls: number; requests: number; prompts: number; classifiers: number; executed: number; errors: number; firstError?: string }[] = []
let active: Scenario = scenarios[0]!
let providerTurn = 0
let classifiers = 0
const client = Layer.succeed(LLMClient.Service, LLMClient.Service.of({
  prepare: () => Effect.die("matrix never prepares a network request"),
  stream: (() => Stream.fromIterable(providerTurn++ < (active.batch ? 1 : active.count ?? 10) ? [
    LLMEvent.stepStart({ index: 0 }),
    ...Array.from({ length: active.batch ? active.count ?? 10 : 1 }, (_, index) => LLMEvent.toolCall({ id: `matrix-${providerTurn}-${index}`, name: active.tool, input: {} })),
    LLMEvent.finish({ reason: "tool-calls" }),
  ] : [LLMEvent.finish({ reason: "stop" })])) as LLMClientShape["stream"],
  generate: () => Effect.sync(() => {
    classifiers++
    return LLMResponse.fromEvents([
      ...(active.verdict === "error" ? [LLMEvent.providerError({ message: "HTTP 402: fixture provider has no balance" })] : active.verdict === "invalid" ? [] : [LLMEvent.toolCall({ id: "classification", name: "classify_result", input: {
        thinking: "Controlled test verdict", shouldBlock: active.verdict === "deny" || (active.verdict === "alternating" && classifiers % 3 !== 0), reason: "Fixture verdict",
      } })]),
      LLMEvent.finish({ reason: "stop" }),
    ])!
  }),
}))
const it = testEffect(AppNodeBuilder.build(LayerNode.group([
  node, SessionV2.node, SessionProjector.node, Database.node, Location.node, AgentV2.node,
  PermissionV2.node, EventV2.node, ToolRegistry.node, Hook.node,
]), [
  [Location.node, tempLocationLayer],
  [Global.node, Global.layerWith({ config: path.join(Global.Path.tmp, `auto-matrix-${process.pid}`, "config"), data: path.join(Global.Path.tmp, `auto-matrix-${process.pid}`, "data") })],
  [LayerNodePlatform.llmClient, client],
  [Config.node, config],
  [Snapshot.node, Snapshot.noopLayer],
  [SessionExecution.node, SessionExecution.noopLayer],
  [SessionRunnerModel.node, SessionRunnerModel.layerWith(() => Effect.succeed(model), undefined, () => [])],
  [SystemContextRegistry.node, AppNodeBuilder.build(SystemContextRegistry.node)],
  [SkillGuidance.node, Layer.succeed(SkillGuidance.Service, SkillGuidance.Service.of({ load: () => Effect.succeed(SystemContext.empty) }))],
  [ReferenceGuidance.node, Layer.succeed(ReferenceGuidance.Service, ReferenceGuidance.Service.of({ load: () => Effect.succeed(SystemContext.empty) }))],
  [SessionTranscript.node, Layer.succeed(SessionTranscript.Service, SessionTranscript.Service.of({ path: id => Effect.succeed(`/matrix/${id}.jsonl`) }))],
]))

for (const scenario of scenarios) it.effect(`permission frequency: ${scenario.name}`, () => Effect.gen(function* () {
  active = scenario
  providerTurn = 0
  classifiers = 0
  const database = yield* Database.Service
  const location = yield* Location.Service
  const agents = yield* AgentV2.Service
  const permission = yield* PermissionV2.Service
  const events = yield* EventV2.Service
  const registry = yield* ToolRegistry.Service
  const session = yield* SessionV2.Service
  const runner = yield* SessionRunner.Service
  const scope = yield* Scope.Scope
  const sessionID = SessionV2.ID.create()
  const resource = scenario.resource ?? "matrix-resource"
  const prompts: string[] = []
  const requests: string[] = []
  const pending = yield* Queue.unbounded<PermissionV2.ID>()
  const executed: string[] = []
  if (scenario.builtin) yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agents) }))
  yield* agents.transform(editor => editor.update(AgentV2.ID.make("general"), agent => {
    agent.permissions = [...(scenario.builtin ? agent.permissions : [{ action: "*", resource: "*", effect: "allow" as const }]), ...(scenario.agentRule ? [{ action: scenario.action, resource, effect: scenario.agentRule }] : [])]
  }))
  yield* database.db.insert(ProjectTable).values({ id: Project.ID.global, worktree: location.directory, sandboxes: [] }).onConflictDoNothing().run().pipe(Effect.orDie)
  if (scenario.metadata?.child) yield* database.db.insert(SessionTable).values({
    id: SessionV2.ID.make("ses_matrix_parent"), project_id: Project.ID.global, directory: location.directory,
    slug: "matrix-parent", title: "Isolated parent", version: "test", agent: "general", metadata: { permissionMode: "auto" },
  }).run().pipe(Effect.orDie)
  if (scenario.metadata?.dynamicWorkflow) yield* database.db.insert(SessionTable).values({
    id: SessionV2.ID.make("ses_matrix_host"), project_id: Project.ID.global, directory: location.directory,
    slug: "matrix-host", title: "Isolated workflow host", version: "test", agent: "general",
    metadata: { permissionMode: scenario.hostMode ?? scenario.mode ?? "auto" },
  }).run().pipe(Effect.orDie)
  const modeRules = scenario.omitMode ? [] : permissionModeRules(scenario.mode ?? "auto", false).map(rule => scenario.legacyMode
    ? { permission: rule.permission, pattern: rule.pattern, action: rule.action } : rule)
  const customRules = scenario.rule ? [{ permission: scenario.action, pattern: scenario.scopedRule ? resource : "*", action: scenario.rule }] : []
  yield* database.db.insert(SessionTable).values({
    id: sessionID, project_id: Project.ID.global, directory: location.directory, slug: "matrix", title: "Permission matrix", version: "test", agent: "general",
    parent_id: scenario.metadata?.child ? SessionV2.ID.make("ses_matrix_parent") : undefined,
    metadata: { permissionMode: scenario.mode ?? "auto", ...scenario.metadata },
    permission: scenario.ruleBeforeMode ? [...customRules, ...modeRules] : [...modeRules, ...customRules],
  }).run().pipe(Effect.orDie)
  if (scenario.hookAsk) {
    const hooks = yield* Hook.Service
    yield* hooks.addSession({ sessionID, event: "PreToolUse", matcher: scenario.tool, hook: {
      type: "callback", callback: () => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" } }),
    } })
  }
  yield* registry.register({ [scenario.tool]: Tool.make({
    description: "No side effects: exercise real permission admission", input: Schema.Struct({}), output: Schema.String,
    execute: (_, context) => Effect.gen(function* () {
      if (scenario.firstAction) yield* permission.assert({
        sessionID, action: scenario.firstAction, resources: [resource], agent: context.agent,
        source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
      })
      yield* permission.assert({
      sessionID, action: scenario.action, resources: [resource], save: scenario.security ? [] : [resource], agent: context.agent,
      source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
      metadata: { ...(scenario.security ? { securityCheck: true, check: "ast-too-complex" } : {}),
        ...(scenario.action === "workflow.start" ? { approvalScope: "dynamic-workflow-session", approvalSessionID: sessionID, dynamicWorkflow: true } : {}) },
      })
      executed.push(context.toolCallID)
      return "approved"
    }).pipe(Effect.mapError(error => Tool.executionFailure(error, "Permission matrix failure"))),
  }) })
  const unsubscribe = yield* events.listen(event => {
    if (event.type !== PermissionV2.Event.Asked.type) return Effect.void
    const request = event.data as PermissionV2.Request
    if (request.sessionID !== sessionID) return Effect.void
    requests.push(request.action)
    return Queue.offer(pending, request.id).pipe(Effect.asVoid)
  })
  yield* Effect.addFinalizer(() => unsubscribe)
  const operator = yield* Effect.gen(function* () {
    const id = yield* Queue.take(pending)
    const request = yield* permission.get(id)
    if (!request) return
    prompts.push(request.action)
    yield* permission.reply({ requestID: id, reply: scenario.reply ?? "once" })
  }).pipe(Effect.forever, Effect.forkIn(scope))
  yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Perform the isolated permission test actions." }), resume: false })
  yield* runner.run({ sessionID, force: false })
  yield* Fiber.interrupt(operator)
  const calls = (yield* session.context(sessionID)).flatMap(message => message.type === "assistant" ? message.content.filter(part => part.type === "tool") : [])
  const failed = calls.find(part => part.state.status === "error")
  const observation = { name: scenario.name, calls: calls.length, requests: requests.length, prompts: prompts.length, classifiers, executed: executed.length, errors: calls.filter(part => part.state.status === "error").length,
    firstError: failed?.state.status === "error" ? failed.state.error.message : undefined }
  observations.push(observation)
  console.log(`PERMISSION_MATRIX ${JSON.stringify(observation)}`)
  expect(calls).toHaveLength(scenario.count ?? 10)
  expect(executed.length + observation.errors).toBe(calls.length)
  expect(yield* permission.list()).toEqual([])
  const expected: Record<string, Partial<typeof observation>> = {
    "auto/builtin-external-read": { prompts: 0, classifiers: 0, executed: 1 },
    "auto/builtin-external-sensitive": { prompts: 1, classifiers: 0, executed: 1 },
    "auto/builtin-external-edit": { prompts: 0, classifiers: 0, executed: 1 },
    "auto/builtin-external-explicit-ask": { prompts: 0, classifiers: 0, executed: 1 },
    "auto/builtin-external-explicit-deny": { prompts: 0, classifiers: 0, executed: 0, errors: 1 },
    "auto/builtin-external-hook": { prompts: 0, classifiers: 0, executed: 1 },
    "default/builtin-external": { prompts: 1, classifiers: 0, executed: 1 },
    "acceptEdits/builtin-external": { prompts: 1, classifiers: 0, executed: 1 },
    "auto/builtin-static-external": { prompts: 0, classifiers: 0, executed: 1 },
    "dynamic-child/builtin-external": { prompts: 1, classifiers: 0, executed: 1 },
    "dynamic-child/auto-host-external": { prompts: 0, classifiers: 0, executed: 1 },
    "dynamic-child/auto-host-bash": { prompts: 0, classifiers: 0, executed: 3 },
    "dynamic-child/external_directory-ask": { prompts: 10, classifiers: 0, executed: 10 },
    "auto/bash": { prompts: 0, classifiers: 10, executed: 10 },
    "auto/bash-syntax": { prompts: 0, classifiers: 10, executed: 10 },
    "auto/Monitor": { prompts: 0, classifiers: 10, executed: 10 },
    "auto/sensitive-read-ask": { prompts: 10, classifiers: 0, executed: 10 },
    "auto/explicit-ask": { prompts: 10, classifiers: 0, executed: 10 },
    "auto/explicit-ask-remember": { prompts: 1, classifiers: 0, executed: 10 },
    "auto/external-ask-remember": { prompts: 0, classifiers: 0, executed: 10 },
    "auto/webfetch-ask": { prompts: 10, classifiers: 0, executed: 10 },
    "auto/mcp-ask": { prompts: 10, classifiers: 0, executed: 10 },
    "auto/Agent-ask": { prompts: 10, classifiers: 0, executed: 10 },
    "auto/agent-ask": { prompts: 10, classifiers: 0, executed: 10 },
    "auto/agent-deny": { prompts: 0, classifiers: 0, errors: 10 },
    "auto/session-ask-before-mode": { prompts: 10, classifiers: 0, executed: 10 },
    "auto/session-deny-before-mode": { prompts: 0, classifiers: 0, errors: 10 },
    "auto/edit-ask": { prompts: 10, classifiers: 0, executed: 10 },
    "auto/legacy-mode": { prompts: 0, classifiers: 10, executed: 10 },
    "auto/legacy-custom-ask": { prompts: 10, classifiers: 0, executed: 10 },
    "auto/unmarked-ask": { prompts: 10, classifiers: 0, executed: 10 },
    "auto/deny-after-external-approval": { prompts: 0, classifiers: 0, executed: 0, errors: 10 },
    "auto/ask-after-external-approval": { prompts: 10, classifiers: 0, executed: 10 },
    "auto/workflow-launch-once": { prompts: 0, classifiers: 0, executed: 10 },
    "auto/workflow-launch-remember": { prompts: 0, classifiers: 0, executed: 10 },
    "auto/workflow-explicit-ask-remember": { prompts: 0, classifiers: 0, executed: 10 },
    "auto/static-session": { prompts: 10, classifiers: 0, executed: 10 },
    "auto/static-session-allow": { prompts: 0, classifiers: 0, executed: 10 },
    "auto/classifier-unavailable": { prompts: 0, classifiers: 10, executed: 0, errors: 10 },
  }
  if (expected[scenario.name]) expect(observation).toMatchObject(expected[scenario.name]!)
  if (scenario.name === "auto/classifier-block") expect(observation.firstError).toStartWith("Permission for this action has been denied. Reason:")
  if (scenario.name === "auto/classifier-unavailable") expect(observation.firstError).toBe("Auto mode classifier is unavailable. The action was not executed.")
}), 30000)

afterAll(async () => {
  await Bun.write(path.resolve(import.meta.dir, "../../../.tmp/auto-mode-frequency-after-fix.json"), JSON.stringify(observations, null, 2))
})
