import assert from "node:assert/strict"
import path from "node:path"
import { readdir, realpath } from "node:fs/promises"
import { Option, Schema } from "effect"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import type { Decision } from "../session/completion-check"
import { harvestToolExecutions, SHELL_TOOLS } from "./coordinator-evidence"
import { scopedVerificationInputs } from "./coordinator-input-scope"

const FileHash = Schema.Struct({ file: Schema.String, sha256: Schema.String })
export const Plan = Schema.Struct({
  executionID: Schema.String,
  taskID: Schema.String,
  specHash: Schema.String,
  project: Schema.String,
  workdir: Schema.String,
  evidence: Schema.String,
  command: Schema.String,
  timeoutMs: Schema.optional(Schema.Number),
  upstream: Schema.optional(Schema.Array(Schema.String)),
  inputScope: Schema.optional(Schema.Struct({ files: Schema.Array(Schema.String), allowed: Schema.Array(Schema.String) })),
  immutable: Schema.Array(FileHash),
  steps: Schema.Array(Schema.Struct({ name: Schema.String, args: Schema.Array(Schema.String) })),
})

const Output = Schema.Struct({ evidence: Schema.String, passed: Schema.Boolean, exitCode: Schema.Number })
const Receipt = Schema.Struct({
  passed: Schema.Boolean,
  sameInputRevision: Schema.Boolean,
  notRun: Schema.Array(Schema.String),
  steps: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      project: Schema.String,
      command: Schema.Array(Schema.String),
      sourceUnchanged: Schema.Boolean,
      inputSHA256: Schema.String,
      commandExitCode: Schema.NullOr(Schema.Number),
      signalCode: Schema.NullOr(Schema.String),
      exitCode: Schema.Number,
      status: Schema.String,
    }),
  ),
})

export async function loadCompletionPlan(
  file: string,
  scope: { executionID: string; taskID: string; specHash?: string; project: string },
) {
  const value: unknown = await Bun.file(file).json()
  const plans = Schema.decodeUnknownSync(Schema.Array(Plan))(Array.isArray(value) ? value : [value])
  assert.ok(plans.length && new Set(plans.map(plan => JSON.stringify([plan.executionID, plan.taskID]))).size === plans.length,
    "Completion plans must have unique execution/task bindings")
  const plan = plans.find(plan => plan.executionID === scope.executionID && plan.taskID === scope.taskID)
  if (!plan) return undefined
  assert.equal(plan.specHash, scope.specHash, "Completion plan belongs to another task revision")
  assert.equal(
    await realpath(plan.project),
    await realpath(scope.project),
    "Completion plan belongs to another project",
  )
  assert.ok(inside(plan.project, plan.workdir) && inside(plan.project, plan.evidence))
  assert.ok(inside(await realpath(plan.project), await realpath(plan.workdir)))
  assert.ok(inside(await realpath(plan.project), await realpath(plan.evidence)))
  assert.ok(!inside(plan.workdir, plan.evidence), "Verification evidence must be outside product inputs")
  assert.ok(plan.steps.length && new Set(plan.steps.map((step) => step.name)).size === plan.steps.length)
  assert.ok(plan.immutable.length, "The supplied verification entrypoint must be frozen")
  assert.ok(plan.command.trim().length > 0)
  assert.ok(
    plan.timeoutMs === undefined ||
      (Number.isInteger(plan.timeoutMs) && plan.timeoutMs > 0 && plan.timeoutMs <= 600_000),
    "Completion plan shell budget must fit the finite ten-minute tool limit",
  )
  assert.ok(
    plan.immutable.every(
      (entry) => !path.isAbsolute(entry.file) && inside(plan.workdir, path.resolve(plan.workdir, entry.file)),
    ),
  )
  if (plan.inputScope) await validateTaskScope(plan)
  return bindCommittedUpstream(plan)
}

async function validateTaskScope(plan: typeof Plan.Type) {
  const { getCoordinatorExecution, readTaskGraph } = await import("./coordinator-state")
  const execution = getCoordinatorExecution(plan.project, plan.executionID)
  assert.ok(execution, "Scoped verification execution is missing")
  const graph = readTaskGraph(execution)
  const task = graph?.tasks.find(task => task.id === plan.taskID)
  assert.ok(graph && task, "Scoped verification task is missing")
  const dependencies = (task.dependencies ?? []).map(item => typeof item === "string" ? item : item.task_id)
  assert.deepEqual([...(plan.upstream ?? [])].sort(), [...dependencies].sort(), "Scope must bind every task dependency")
  const outputs = (files: readonly string[]) => files.map(file => {
    const target = path.resolve(plan.project, file)
    assert.ok(!path.isAbsolute(file) && inside(plan.workdir, target), "Scoped output escaped the workdir")
    return path.relative(plan.workdir, target).replaceAll("\\", "/") + (file.endsWith("/") ? "/" : "")
  })
  const selected = [task.id, ...dependencies].flatMap(id => {
    const selected = graph.tasks.find(task => task.id === id)
    assert.ok(selected?.outputs?.length, "Scoped task must declare its complete file outputs")
    assert.ok(selected.outputs.every(file => !file.endsWith("/")), "Required scope outputs must be explicit files")
    return outputs(selected.outputs)
  })
  const immutable = plan.immutable.map(entry => entry.file.replaceAll("\\", "/"))
  assert.deepEqual([...plan.inputScope!.files].sort(), [...new Set([...immutable, ...selected])].sort(), "Scope must contain every immutable helper, task output and dependency output")
  assert.deepEqual([...plan.inputScope!.allowed].sort(), [...new Set([...immutable, ...outputs(graph.tasks.flatMap(task => task.outputs ?? []))])].sort(), "Scope allowed paths must match the complete registered graph")
}

async function bindCommittedUpstream(plan: typeof Plan.Type) {
  if (!plan.upstream?.length) return plan
  const { getCoordinatorExecution, readTaskGraph, readTaskRuntime, readCoordinatorAttempt, taskSpecHash } = await import("./coordinator-state")
  const execution = getCoordinatorExecution(plan.project, plan.executionID)
  assert.ok(execution, "Upstream completion execution is missing")
  const graph = readTaskGraph(execution)
  assert.ok(graph, "Upstream completion graph is missing")
  const runtime = readTaskRuntime(execution, graph)
  assert.equal(new Set(plan.upstream).size, plan.upstream.length, "Duplicate upstream completion task")
  const entries = await Promise.all(plan.upstream.map(async taskID => {
    assert.match(taskID, /^[a-zA-Z0-9_-]+$/)
    assert.notEqual(taskID, plan.taskID, "A task cannot be its own upstream input")
    const task = graph.tasks.find(task => task.id === taskID)
    const state = runtime.tasks[taskID]
    assert.ok(task && state?.state.kind === "completed", "Upstream task has not completed acceptance")
    assert.equal(state.artifact_spec_hash, taskSpecHash(task), "Upstream acceptance belongs to an older contract")
    assert.ok(state.artifact_revision && state.artifact_job_id, "Upstream artifact identity is missing")
    const committed = readCoordinatorAttempt(execution, taskID, state.artifact_revision)
    assert.ok(committed?.status === "committed" && committed.manifest_sha256, "Upstream manifest is not committed")
    const file = path.join(execution.directory,"artifacts",taskID,"attempt-manifest.json")
    const bytes = await Bun.file(file).arrayBuffer()
    assert.equal(hash(bytes), committed.manifest_sha256, "Upstream manifest changed after commitment")
    const manifest = Schema.decodeUnknownSync(Schema.UnknownFromJsonString.pipe(Schema.decodeTo(Schema.Struct({
      schema_version: Schema.Number, task_id: Schema.String, attempt: Schema.String, worker_job_id: Schema.String,
      files: Schema.Array(Schema.Struct({path:Schema.String,sha256:Schema.String})),
    }))))(new TextDecoder().decode(bytes))
    assert.ok([2,3,4].includes(manifest.schema_version) && manifest.files.length)
    assert.equal(manifest.task_id,taskID)
    assert.equal(manifest.attempt,state.artifact_revision)
    assert.equal(manifest.worker_job_id,state.artifact_job_id)
    return Promise.all(manifest.files.map(async entry => {
      const target = path.resolve(plan.project,entry.path)
      assert.ok(!path.isAbsolute(entry.path) && inside(plan.workdir,target), "Upstream input escaped the task workdir")
      assert.ok(inside(await realpath(plan.workdir),await realpath(target)), "Upstream input link escaped the task workdir")
      assert.equal(hash(await Bun.file(target).arrayBuffer()),entry.sha256,`Accepted upstream input changed: ${entry.path}`)
      return {file:path.relative(plan.workdir,target),sha256:entry.sha256}
    }))
  }))
  const immutable = [...plan.immutable,...entries.flat()]
  assert.equal(new Set(immutable.map(entry=>path.resolve(plan.workdir,entry.file))).size,immutable.length,"Duplicate immutable input binding")
  return {...plan,immutable}
}

export function assertCompletionTimeout(
  plan: typeof Plan.Type,
  command: string,
  cwd: string,
  timeout: number,
  shell: string,
) {
  if (plan.timeoutMs === undefined || path.relative(plan.workdir, cwd) !== "") return
  if (!completionInvocation(command, plan.command, shell)) return
  assert.ok(
    timeout >= plan.timeoutMs,
    `Declared verification needs a shell budget of ${plan.timeoutMs} ms, but this call allows ${timeout} ms. Nothing was started. Retry ${plan.command} with timeout: ${plan.timeoutMs}. This does not change permissions or the task deadline.`,
  )
}

// This opt-in experiment reads receipts from actual Agent tool invocations. It
// runs no commands and cannot replace the coordinator gates or independent review.
export async function checkCompletion(
  plan: typeof Plan.Type,
  messages: readonly SessionV1.WithParts[],
): Promise<Decision> {
  const fail = (reason: string, detail: string): Decision => ({
    ok: false,
    reason,
    feedback: `Submission verification is incomplete (${reason}). ${detail}\nRun ${plan.command} in ${plan.workdir} through the normal permitted shell tool. Inspect failures, repair the actual cause, and complete the full plan on the current input revision before submitting. Do not edit immutable support or replace independent review.`,
  })
  for (const entry of plan.immutable) {
    const file = Bun.file(path.resolve(plan.workdir, entry.file))
    if (!(await file.exists()) || hash(await file.arrayBuffer()) !== entry.sha256)
      return fail("verifier_changed", `Frozen input differs: ${entry.file}.`)
  }
  const parts = messages.flatMap((message) => message.parts)
  const invoked = parts
    .filter((part): part is SessionV1.ToolPart => part.type === "tool")
    .filter((part) => {
      const execution = harvestToolExecutions([part], {
        projectDirectory: plan.project,
        defaultWorkdir: plan.workdir,
      })[0]
      return (
        execution?.tool === SHELL_TOOLS[0] &&
        execution.command?.includes(plan.command) &&
        execution.invocations?.some((call) => path.relative(plan.workdir, call.cwd) === "")
      )
    })
    .at(-1)
  if (!invoked)
    return fail(
      "not_executed",
      "There is no completed invocation of the declared full verification entrypoint in this worker session.",
    )
  const execution = harvestToolExecutions([invoked], {
    projectDirectory: plan.project,
    defaultWorkdir: plan.workdir,
  })[0]!
  if (!completionInvocation(execution.command!, plan.command, invoked.state.status === "completed" ? invoked.state.metadata?.shell : undefined))
    return fail(
      "unsupported_invocation",
      "The latest command mentioning the verifier is not a standalone invocation or a supported literal Bun check sequence ending in the verifier.",
    )
  if (!execution.ok || execution.exitCode !== 0)
    return fail(
      "check_failed",
      `The latest verification command did not succeed. ${execution.outputExcerpt.slice(-1200)}`,
    )
  if (invoked.state.status !== "completed") return fail("not_completed", "The verification tool has not completed.")
  const output = Schema.decodeUnknownOption(Schema.UnknownFromJsonString.pipe(Schema.decodeTo(Output)))(
    execution.command!.trim() === plan.command
      ? invoked.state.output.trim()
      : invoked.state.output.trim().split(/\r?\n/).at(-1)!,
  )
  if (Option.isNone(output))
    return fail("receipt_unreadable", "The successful command did not return a valid verification receipt.")
  if (!output.value.passed || output.value.exitCode !== 0)
    return fail("check_failed", "The returned verification plan did not pass.")
  const receiptPath = output.value.evidence
  if (
    !inside(plan.evidence, receiptPath) ||
    path.basename(receiptPath) !== "plan.json" ||
    !(await Bun.file(receiptPath).exists())
  )
    return fail("receipt_missing", "The returned plan path is not evidence for this task.")
  if (!inside(await realpath(plan.evidence), await realpath(receiptPath)))
    return fail("receipt_outside_task", "The evidence path resolves outside this task.")
  const stat = await Bun.file(receiptPath).stat()
  if (stat.mtimeMs < execution.startedAt - 1000 || stat.mtimeMs > execution.endedAt + 1000)
    return fail("receipt_outside_invocation", "The receipt was not written during the actual verification invocation.")
  const receipt = Schema.decodeUnknownOption(Schema.UnknownFromJsonString.pipe(Schema.decodeTo(Receipt)))(
    await Bun.file(receiptPath).text(),
  )
  if (Option.isNone(receipt))
    return fail("receipt_unreadable", "The on-disk verification plan is incomplete or malformed.")
  const result = receipt.value
  if (!result.passed || !result.sameInputRevision || result.notRun.length || result.steps.length !== plan.steps.length)
    return fail("plan_incomplete", "Not every required step passed on the same input revision.")
  const inputs = await (plan.inputScope ? scopedVerificationInputs(plan.workdir, plan.inputScope) : completionInputs(plan.workdir)).then(
    value => ({ value, error: undefined }),
    error => ({ value: undefined, error: String(error) }),
  )
  if (!inputs.value) return fail("inputs_unreadable", inputs.error!)
  const current = hash(JSON.stringify(inputs.value))
  for (const [index, step] of result.steps.entries()) {
    const expected = plan.steps[index]!
    if (
      step.name !== expected.name ||
      JSON.stringify(step.command.slice(1)) !== JSON.stringify(expected.args) ||
      path.relative(plan.workdir, step.project) !== ""
    )
      return fail("plan_mismatch", `Step ${index + 1} differs from the registered plan.`)
    if (
      !step.sourceUnchanged ||
      step.commandExitCode !== 0 ||
      step.signalCode !== null ||
      step.exitCode !== 0 ||
      step.status !== "passed"
    )
      return fail("check_failed", `Step ${step.name} is not a successful execution on unchanged source.`)
    if (step.inputSHA256 !== current)
      return fail("inputs_changed", `Step ${step.name} does not verify the current submitted inputs.`)
  }
  return { ok: true }
}

function completionInvocation(command: string, expected: string, shell?: unknown) {
  if (command.trim() === expected) return true
  if (typeof shell !== "string" || !["bash", "dash", "ksh", "sh", "zsh", "powershell", "pwsh"].includes(shell))
    return false
  // Deliberately not a general shell parser. These literal child processes cannot
  // change the parent shell's cwd/environment; the verifier must execute last.
  // Unknown syntax fails closed, including a newer unsupported attempt after PASS.
  const segments = command.trim().split(";").map((segment) => segment.trim())
  if (segments.length < 2 || segments.at(-1) !== expected) return false
  return segments.slice(0, -1).every((segment) =>
    /^bun[ \t]+run[ \t]+[a-zA-Z0-9_][a-zA-Z0-9_:-]*$/.test(segment) ||
    /^bun[ \t]+test(?:[ \t]+[a-zA-Z0-9_.][a-zA-Z0-9_./-]*)*$/.test(segment),
  )
}

export async function completionInputs(root: string, relative = ""): Promise<Array<{ file: string; sha256: string }>> {
  const groups = await Promise.all(
    (await readdir(path.join(root, relative), { withFileTypes: true })).map(async (entry) => {
      if (!relative && ["node_modules", ".git", ".checks"].includes(entry.name)) return []
      const file = path.join(relative, entry.name)
      assert.ok(!entry.isSymbolicLink(), `Verification input must not be a link: ${file}`)
      if (entry.isDirectory()) return completionInputs(root, file)
      assert.ok(entry.isFile(), `Unsupported verification input: ${file}`)
      return [{ file, sha256: hash(await Bun.file(path.join(root, file)).arrayBuffer()) }]
    }),
  )
  return groups.flat().sort((a, b) => a.file.localeCompare(b.file))
}

function inside(parent: string, target: string) {
  const relative = path.relative(path.resolve(parent), path.resolve(target))
  return !relative || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))
}

function hash(value: string | ArrayBuffer) {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex")
}
