import path from "node:path"
import { Effect } from "effect"
import { array, boolean, check, object } from "./assertions"
import { http, route } from "./dsl"
import type { Scenario } from "./types"

const missing = "ses_httpapi_missing"

export const extendedScenarios: Scenario[] = [
  // The unattended exerciser must verify native routes without opening an OS window.
  http.protected
    .get("/native/directory-picker", "native.directoryPicker.available.requiresLocalBrowser")
    .global()
    .json(403, (body) => {
      object(body)
      check(typeof body.message === "string", "native selection must reject requests without a local browser origin")
    }),
  http.protected
    .post("/native/directory-picker", "native.directoryPicker.open.requiresLocalBrowser")
    .global()
    .at(() => ({ path: "/native/directory-picker", body: {} }))
    .json(403, (body) => {
      object(body)
      check(typeof body.message === "string", "unattended native selection must not launch a system dialog")
    }),
  http.protected.get("/config/doctor", "config.doctor").json(200, (body) => {
    object(body)
    check(typeof body.version === "string", "doctor should report the running version")
    object(body.ripgrepStatus)
    boolean(body.ripgrepStatus.working)
    array(body.pluginErrors)
    array(body.agentParseErrors)
  }),
  http.protected
    .get("/config/output-styles", "config.outputStyles")
    .seeded((ctx) =>
      ctx.file(
        ".stodex/output-styles/exercise.md",
        "---\nname: exercise\ndescription: Project style\n---\nUse a concise answer.\n",
      ),
    )
    .json(200, (body) => {
      array(body)
      check(
        body.some(
          (style) => typeof style === "object" && style !== null && "name" in style && style.name === "Explanatory",
        ),
        "built-in styles should remain available",
      )
      check(
        body.some(
          (style) =>
            typeof style === "object" &&
            style !== null &&
            "name" in style &&
            style.name === "exercise" &&
            "source" in style &&
            style.source === "project" &&
            "prompt" in style &&
            style.prompt === "Use a concise answer.",
        ),
        "project styles should load through the route's location",
      )
    }),
  http.protected
    .get("/config/permission-source/{source}", "config.permissionSource.get")
    .at((ctx) => ({ path: "/config/permission-source/projectSettings", headers: ctx.headers() }))
    .json(200, (body) => {
      object(body)
      object(body.permission)
    }),
  http.protected
    .put("/config/permission-source/{source}", "config.permissionSource.update")
    .at((ctx) => ({
      path: "/config/permission-source/localSettings",
      headers: ctx.headers(),
      body: { permission: { bash: { "git status": "allow" } }, permissionMode: "default" },
    }))
    .jsonEffect(200, (body, ctx) =>
      Effect.gen(function* () {
        object(body)
        check(body.permissionMode === "default", "permission update should preserve its mode")
        const saved: unknown = yield* Effect.promise(() =>
          Bun.file(path.join(ctx.directory!, ".stodex", "stodex.jsonc")).json(),
        )
        object(saved)
        object(saved.permission)
        object(saved.permission.bash)
        check(saved.permission.bash["git status"] === "allow", "local permission update should persist its exact rule")
        check(saved.permission_mode === "default", "local permission mode should persist under its config key")
      }),
    ),
  http.protected.post("/config/reload-plugins", "config.reloadPlugins").mutating().status(204),
  http.protected
    .post("/config/statusline", "config.statusLine.unconfigured")
    .at((ctx) => ({ path: "/config/statusline", headers: ctx.headers(), body: { input: {} } }))
    .json(200, (body) => {
      object(body)
      check(body.configured === false && body.text === undefined, "unconfigured status line should not run a command")
    }),
  http.protected.get("/experimental/dynamic-workflow/state", "dynamicWorkflow.state").json(200, (body) => {
    object(body)
    array(body.runs)
    array(body.named)
    check(body.runs.length === 0, "a fresh project should not inherit workflow runs")
  }),
  http.protected.get("/experimental/dynamic-workflow/named", "dynamicWorkflow.named").json(200, array),
  ...[
    { path: "/experimental/dynamic-workflow/control", body: { action: "pause", runId: "missing", sessionID: missing } },
    { path: "/experimental/dynamic-workflow/relaunch", body: { mode: "resume", runId: "missing", sessionID: missing } },
    {
      path: "/experimental/dynamic-workflow/save",
      body: { name: "saved-run", scope: "project", runId: "missing", sessionID: missing },
    },
    {
      path: "/experimental/coordinator/save",
      body: { name: "saved-run", scope: "project", runId: "missing", sessionID: missing },
    },
  ].map((item) =>
    http.protected
      .post(item.path, `${item.path}.missing`)
      .at((ctx) => ({ path: item.path, headers: ctx.headers(), body: item.body }))
      .json(200, (body) => {
        object(body)
        check(body.ok === false && typeof body.reason === "string", "a missing workflow host must be rejected")
      }),
  ),
  http.protected.get("/experimental/worktree/status", "worktree.status").json(200, (body) => {
    object(body)
    check(
      Number.isInteger(body.changedFiles) && Number.isInteger(body.commits),
      "worktree status should contain counts",
    )
  }),
  http.protected.get("/mcp/inspect", "mcp.inspect").json(200, (body) => {
    object(body)
    check(Object.keys(body).length === 0, "a fresh project should have no MCP servers")
  }),
  http.protected.get("/mcp/project", "mcp.project").json(200, (body) => {
    object(body)
    array(body.pending)
    array(body.errors)
    check(body.pending.length === 0 && body.errors.length === 0, "a fresh project should have no pending MCP approvals")
  }),
  http.protected
    .put("/mcp/project", "mcp.approveProject.missing")
    .at((ctx) => ({ path: "/mcp/project", headers: ctx.headers(), body: { name: "missing", choice: "no" } }))
    .json(404, object),
  http.protected
    .put("/mcp/{name}/enabled", "mcp.setEnabled.missing")
    .at((ctx) => ({ path: "/mcp/missing/enabled", headers: ctx.headers(), body: { enabled: false } }))
    .json(404, object),
  http.protected
    .post("/mcp/session/{sessionID}", "mcp.session.configure")
    .seeded((ctx) => ctx.session())
    .at((ctx) => ({
      path: route("/mcp/session/{sessionID}", { sessionID: ctx.state.id }),
      headers: ctx.headers(),
      body: { servers: {}, strict: true },
    }))
    .json(200, (body) => {
      object(body)
      check(Object.keys(body).length === 0, "empty strict session MCP configuration should stay empty")
    }),
  http.protected
    .delete("/mcp/session/{sessionID}", "mcp.session.release")
    .seeded((ctx) => ctx.session())
    .at((ctx) => ({ path: route("/mcp/session/{sessionID}", { sessionID: ctx.state.id }), headers: ctx.headers() }))
    .json(200, (body) => check(body === true, "releasing an idle session MCP scope should succeed")),
  http.protected
    .post("/mcp/session/{sessionID}/tool", "mcp.session.tool.missing")
    .seeded((ctx) => ctx.session())
    .at((ctx) => ({
      path: route("/mcp/session/{sessionID}/tool", { sessionID: ctx.state.id }),
      headers: ctx.headers(),
      body: { name: "missing", input: {} },
    }))
    .json(404, (body) => {
      object(body)
      check(body.name === "missing", "missing MCP tool response should identify the requested tool")
      array(body.available)
    }),
  http.protected.get("/session/recent-activity", "session.recentActivity").json(200, array),
  http.protected
    .post("/session/usage", "session.usage.empty")
    .at((ctx) => ({ path: "/session/usage", headers: ctx.headers(), body: { sessionIDs: [] } }))
    .json(200, (body) => {
      object(body)
      check(Object.keys(body).length === 0, "an empty usage query should not include unrelated sessions")
    }),
  http.protected
    .get("/session/{sessionID}/goal", "session.goal.empty")
    .seeded((ctx) => ctx.session())
    .at((ctx) => ({ path: route("/session/{sessionID}/goal", { sessionID: ctx.state.id }), headers: ctx.headers() }))
    .json(200, (body) => check(body === null, "new sessions should not have a goal")),
  http.protected
    .post("/session/{sessionID}/goal", "session.goal.status")
    .seeded((ctx) => ctx.session())
    .at((ctx) => ({
      path: route("/session/{sessionID}/goal", { sessionID: ctx.state.id }),
      headers: ctx.headers(),
      body: { arguments: "" },
    }))
    .json(200, (body) => {
      object(body)
      check(body.goal === null && body.shouldQuery === false, "viewing an absent goal must not start model execution")
    }),
  http.protected
    .post("/session/{sessionID}/btw", "session.sideQuestion.missing")
    .at((ctx) => ({ path: `/session/${missing}/btw`, headers: ctx.headers(), body: { question: "hello" } }))
    .json(404, object),
  http.protected.get("/teams", "teams.list").json(200, array),
  ...["/context/request", "/shell", "/task"].map((suffix) =>
    http.protected
      .get(`/api/session/{sessionID}${suffix}`, `v2.session${suffix}.empty`)
      .seeded((ctx) => ctx.session())
      .at((ctx) => ({ path: `/api/session/${ctx.state.id}${suffix}`, headers: ctx.headers() }))
      .json(200, (body) => {
        object(body)
        if (suffix === "/context/request") return check(body.data === null, "new sessions have no provider request")
        if (suffix === "/shell") return array(body.data)
        array(body.tasks)
      }),
  ),
  http.protected
    .post("/api/session/{sessionID}/background-tasks", "v2.session.backgroundTasks.empty")
    .seeded((ctx) => ctx.session())
    .at((ctx) => ({ path: `/api/session/${ctx.state.id}/background-tasks`, headers: ctx.headers() }))
    .json(200, (body) => {
      object(body)
      array(body.data)
      check(body.data.length === 0, "new sessions have no tasks")
    }),
  ...[
    { method: "get", suffix: "/shell/{taskID}/output" },
    { method: "post", suffix: "/shell/{taskID}/stop" },
    { method: "post", suffix: "/resume" },
    { method: "post", suffix: "/runtime/open" },
    { method: "post", suffix: "/runtime/close" },
    { method: "post", suffix: "/task/clear-completed", body: { listID: "missing" } },
    { method: "post", suffix: "/worktree/enter", body: { name: "exercise" } },
    { method: "post", suffix: "/worktree/exit", body: { keep: true } },
  ].map((item) =>
    http.protected[item.method as "get" | "post"](
      `/api/session/{sessionID}${item.suffix}`,
      `v2.session${item.suffix}.missing`,
    )
      .at((ctx) => ({
        path: route(`/api/session/{sessionID}${item.suffix}`, { sessionID: missing, taskID: "missing" }),
        headers: ctx.headers(),
        body: item.body,
      }))
      .json(404, (body) => {
        object(body)
        check(body._tag === "SessionNotFoundError", "missing sessions must report a typed error")
      }),
  ),
  http.protected
    .patch("/api/skill/mode", "v2.skill.updateMode.missing")
    .at((ctx) => ({
      path: `/api/skill/mode?${new URLSearchParams({ directory: ctx.directory! })}`,
      headers: ctx.headers(),
      body: { name: "httpapi-missing-skill", mode: "off" },
    }))
    .json(400, (body) => {
      object(body)
      check(body._tag === "InvalidRequestError", "unknown skills must be rejected")
    }),
  http.protected.get("/api/agent-view", "v2.agentView.list").json(200, (body) => {
    object(body)
    array(body.data)
  }),
  ...["status", "peek", "requests"].map((action) =>
    http.protected
      .get(`/api/agent-view/{sessionID}/${action}`, `v2.agentView.${action}.missing`)
      .at((ctx) => ({ path: `/api/agent-view/${missing}/${action}`, headers: ctx.headers() }))
      .json(400, (body) => {
        object(body)
        check(body._tag === "InvalidRequestError", "unregistered background sessions must be rejected")
      }),
  ),
  http.protected
    .post("/api/agent-view", "v2.agentView.dispatch.invalid")
    .at((ctx) => ({ path: "/api/agent-view", headers: ctx.headers(), body: {} }))
    .json(400, object),
  ...[
    { action: "background" },
    { action: "fork", body: {} },
    { action: "stop" },
    { action: "reply", body: { messageID: "msg_httpapi_missing", text: "hello" } },
    { action: "answer", body: { answer: { kind: "question", requestID: "que_missing", answers: [] } } },
  ].map((item) =>
    http.protected
      .post(`/api/agent-view/{sessionID}/${item.action}`, `v2.agentView.${item.action}.missing`)
      .at((ctx) => ({ path: `/api/agent-view/${missing}/${item.action}`, headers: ctx.headers(), body: item.body }))
      .json(400, (body) => {
        object(body)
        check(body._tag === "InvalidRequestError", "unregistered background actions must be rejected")
      }),
  ),
  http.protected
    .patch("/api/agent-view/{sessionID}", "v2.agentView.update.missing")
    .at((ctx) => ({ path: `/api/agent-view/${missing}`, headers: ctx.headers(), body: { pinned: true } }))
    .json(400, (body) => {
      object(body)
      check(body._tag === "InvalidRequestError", "unregistered background updates must be rejected")
    }),
  http.protected.get("/api/local-message/roots", "v2.localMessage.roots").json(200, (body) => {
    object(body)
    array(body.data)
  }),
  http.protected
    .post("/api/local-message/receive", "v2.localMessage.receive.invalid")
    .at((ctx) => ({ path: "/api/local-message/receive", headers: ctx.headers(), body: {} }))
    .json(400, object),
  http.protected
    .post("/api/local-message/wake", "v2.localMessage.wake.missing")
    .at((ctx) => ({
      path: "/api/local-message/wake",
      headers: ctx.headers(),
      body: { sessionID: missing, inputID: "msg_httpapi_missing" },
    }))
    .json(400, (body) => {
      object(body)
      check(body._tag === "InvalidRequestError", "unknown local message targets must be rejected")
    }),
]
