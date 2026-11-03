import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"

test.each(["empty", "completed", "running"] as const)("dynamic workflow %s state does not load execution modules", async status => {
  await using directory = await tmpdir()
  const saved = {
    schemaVersion: 1,
    run: {
      runId: "wfr_startup_history", hostSessionID: "ses_owner", workflowName: "read-history", status,
      paused: status === "running", phases: [], declaredPhases: [], currentPhase: null,
      agents: [{ id: 0, status: status === "running" ? "running" : "done", sessionId: "ses_child" }],
      agentCount: 1, startedAt: 1, updatedAt: 2,
    },
  }
  const file = path.join(directory.path, ".stodex", "workflow-runs", saved.run.runId, "state.json")
  if (status !== "empty") await Bun.write(file, JSON.stringify(saved))
  await Bun.write(path.join(directory.path, ".stodex", "workflows", "named-project.js"), "not valid JavaScript")
  await Bun.write(path.join(directory.path, "personal", "workflows", "named-personal.js"), "not valid JavaScript")
  const child = Bun.spawn([process.execPath, "--conditions=browser", "-e", `
    Bun.plugin({ name: "reject-execution-during-state-read", setup(build) {
      build.onLoad({ filter: /(?:[\\\\/]workflow-engine[\\\\/]src[\\\\/](?:index|engine[\\\\/](?:runWorkflow|script|script-worker|structuredOutput))\\.ts|[\\\\/]stodex[\\\\/]src[\\\\/](?:tool[\\\\/]|session[\\\\/]schema\\.ts)|[\\\\/]core[\\\\/]src[\\\\/]session[\\\\/]runner[\\\\/])/ }, args => {
        throw new Error("WORKFLOW_EXECUTION_LOADED_FOR_STATE " + args.path)
      })
    } })
    const { getDynamicWorkflowRuntime } = await import("./src/dynamic-workflow/runtime.ts")
    const runtime = getDynamicWorkflowRuntime(${JSON.stringify(directory.path)})
    const runs = await runtime.listRuns()
    const run = await runtime.getRun("wfr_startup_history")
    const named = await runtime.listNamed()
    const control = runtime.control({ action: "kill", runId: "wfr_startup_history" }, "ses_owner")
    const invalid = await runtime.getRun("../outside")
    console.log(JSON.stringify({ runs, run, named, control, invalid, reused: getDynamicWorkflowRuntime(${JSON.stringify(directory.path)}) === runtime }))
  `], {
    cwd: path.resolve(import.meta.dir, "../.."),
    env: { ...process.env, STODEX_CONFIG_DIR: path.join(directory.path, "personal") },
    stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(15_000),
  })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  if (code !== 0) throw new Error(stderr || stdout)
  const result = JSON.parse(stdout.trim())
  expect(result.named).toEqual(["named-personal", "named-project"])
  expect(result.reused).toBe(true)
  expect(result.control).toEqual({ ok: false, reason: "Dynamic workflow is not running" })
  expect(result.invalid).toBeUndefined()
  if (status === "empty") {
    expect(result.runs).toEqual([])
    expect(result.run).toBeUndefined()
    expect(await Bun.file(file).exists()).toBe(false)
    return
  }
  expect(result.runs).toHaveLength(1)
  expect(result.run).toEqual(result.runs[0])
  expect(result.run).toMatchObject({
    runId: saved.run.runId, hostSessionID: "ses_owner", status: status === "running" ? "killed" : status,
    paused: false, agents: [{ id: 0, sessionId: "ses_child", status: "done", ...(status === "running" ? { resultKind: "stopped" } : {}) }],
  })
  expect(await Bun.file(file).json()).toEqual(saved)
}, 20_000)
