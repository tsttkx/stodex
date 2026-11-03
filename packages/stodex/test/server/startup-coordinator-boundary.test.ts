import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"

test("a fresh server reads and controls an existing workflow through the lazy state boundary", async () => {
  await using directory = await tmpdir({
    config: { formatter: false, lsp: false, autoMemoryEnabled: false, autoDreamEnabled: false },
  })
  const { createCoordinatorExecution, pauseCoordinatorExecution } = await import("../../src/tool/coordinator-state")
  const execution = createCoordinatorExecution({
    project_directory: directory.path,
    session_id: "coordinator-boundary-owner",
    mode: "ensure",
    label: "boundary-workflow",
  })
  expect(pauseCoordinatorExecution(execution).status).toBe("paused")
  const script = `
    const { readFileSync } = await import("node:fs")
    let allowed = false
    let loads = 0
    Bun.plugin({ name: "coordinator-execution-boundary", setup(build) {
      build.onLoad({ filter: /[\\\\/]tool[\\\\/]coordinator-state\\.ts$/ }, args => {
        if (!allowed) throw new Error("COORDINATOR_STATE_LOADED_BEFORE_WORKFLOW_ACCESS: " + args.path)
        loads++
        return { loader: "ts", contents: readFileSync(args.path, "utf8") }
      })
    } })
    const { Server } = await import("./src/server/server")
    const server = await Server.listen({ hostname: "127.0.0.1", port: 0, preferDefaultPort: false })
    const headers = { "x-stodex-directory": ${JSON.stringify(directory.path)}, "content-type": "application/json" }
    const request = async (route, body) => {
      const response = await fetch(new URL(route, server.url), {
        method: body === undefined ? "GET" : "POST", headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      if (!response.ok) throw new Error(route + ": " + response.status + " " + await response.text())
      return response.json()
    }
    try {
      if (loads !== 0) throw new Error("Listening initialized the coordinator")
      allowed = true
      const route = "/experimental/coordinator/state?sessionID=coordinator-boundary-owner"
      const state = await request(route)
      if (state.execution?.id !== ${JSON.stringify(execution.id)} || state.execution.status !== "paused")
        throw new Error("Existing workflow was not restored: " + JSON.stringify(state))
      if (loads === 0) throw new Error("Real workflow access did not load the state implementation")
      const { readCoordinatorSnapshot } = await import("./src/server/routes/instance/httpapi/handlers/coordinator")
      const snapshot = readCoordinatorSnapshot(${JSON.stringify(directory.path)}, "coordinator-boundary-owner")
      if (snapshot instanceof Promise || snapshot.execution?.id !== state.execution.id)
        throw new Error("Synchronous snapshot contract changed")
      const denied = await request("/experimental/coordinator/control", {
        executionID: state.execution.id, sessionID: "another-owner", action: "cancel_execution",
      })
      if (denied.ok || (await request(route)).execution?.status !== "paused")
        throw new Error("Workflow ownership check was bypassed")
      const cancelled = await request("/experimental/coordinator/control", {
        executionID: state.execution.id, sessionID: "coordinator-boundary-owner", action: "cancel_execution",
      })
      if (!cancelled.ok || cancelled.status !== "cancelled")
        throw new Error("Workflow cancellation failed: " + JSON.stringify(cancelled))
      const history = await request(route + "&history=include")
      const stopped = history.executions.find(run => run.execution.id === state.execution.id)
      if (stopped?.execution.status !== "cancelled" || typeof stopped.execution.finishedAt !== "number")
        throw new Error("Cancelled workflow was not retained in durable history")
      console.log("COORDINATOR_EXISTING_DATABASE_BOUNDARY_OK")
    } finally {
      await server.stop(true)
    }
    process.exit(0)
  `
  const child = Bun.spawn([process.execPath, "--conditions=browser", "--eval", script], {
    cwd: path.resolve(import.meta.dir, "../.."),
    env: { ...process.env, STODEX_DISABLE_MODELS_FETCH: "1", STODEX_DB: path.join(directory.path, "boundary.sqlite") },
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(60_000),
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (code !== 0) throw new Error(stderr || stdout)
  expect(stdout).toContain("COORDINATOR_EXISTING_DATABASE_BOUNDARY_OK")
}, 65_000)
