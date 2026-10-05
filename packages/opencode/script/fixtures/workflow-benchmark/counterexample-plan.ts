import assert from "node:assert/strict"
import path from "node:path"
import { mkdir, realpath } from "node:fs/promises"
import { runVerificationPlan, regressionVerificationSteps } from "./verification-plan"
import type { VerificationStep } from "./verification-plan"
import { verificationInputs } from "./verification-workspace"
import type { runContractCounterexamples } from "./contract-counterexamples"
import type { VerificationInputScope } from "./input-scope"

export const counterexampleStep: VerificationStep = {
  name: "counterexamples",
  args: ["support/check-counterexamples.ts"],
  timeoutMs: 300_000,
}

// The existing plan keeps its fresh-copy semantics. The final command manages
// its own verified copies, avoiding nested Windows paths and a fabricated shell
// receipt. It still runs through the Worker's original permitted verifier call.
export async function runCounterexamplePlan(
  project: string,
  scratch: string,
  steps = regressionVerificationSteps,
  coverage: VerificationStep | VerificationStep[] = counterexampleStep,
  inputScope?: VerificationInputScope,
) {
  const appended = Array.isArray(coverage) ? coverage : [coverage]
  assert.ok(appended.length)
  assert.equal(new Set([...steps, ...appended].map((step) => step.name)).size, steps.length + appended.length)
  const started = Date.now()
  let result = await runVerificationPlan(project, scratch, steps, inputScope)
  await Bun.write(path.join(path.dirname(result.evidence), "base-plan.json"), Bun.file(result.evidence))
  for (const [index, step] of appended.entries()) {
    if (!result.passed) {
      const receipt = await Bun.file(result.evidence).json()
      const notRun = [...result.notRun, ...appended.slice(index).map((step) => step.name)]
      await Bun.write(result.evidence, JSON.stringify({ ...receipt, notRun }, null, 2))
      return { ...result, notRun }
    }
    result = await appendCoverage(project, scratch, result, step, started, inputScope)
  }
  return result
}

async function appendCoverage(
  project: string,
  scratch: string,
  base: Awaited<ReturnType<typeof runVerificationPlan>>,
  coverageStep: VerificationStep,
  started: number,
  inputScope?: VerificationInputScope,
) {
  const original = (await Bun.file(base.evidence).json()) as {
    passed: boolean
    sameInputRevision: boolean
    notRun: string[]
    elapsedMs: number
    steps: Array<{ inputSHA256: string } & Record<string, unknown>>
  }
  await Bun.write(
    path.join(path.dirname(base.evidence), `before-${coverageStep.name}.json`),
    JSON.stringify(original, null, 2),
  )
  const evidence = path.join(path.dirname(base.evidence), coverageStep.name)
  await mkdir(evidence)
  const workdir = await realpath(project)
  const before = await verificationInputs(workdir, "", inputScope)
  const inputSHA256 = new Bun.CryptoHasher("sha256").update(JSON.stringify(before)).digest("hex")
  const command = [process.execPath, ...coverageStep.args]
  const commandStarted = Date.now()
  const child = Bun.spawn(command, {
    cwd: workdir,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: coverageStep.timeoutMs,
  })
  const [stdout, stderr, commandExitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const commandEnded = Date.now()
  await Bun.write(path.join(evidence, "stdout.log"), stdout)
  await Bun.write(path.join(evidence, "stderr.log"), stderr)
  const sourceUnchanged = JSON.stringify(before) === JSON.stringify(await verificationInputs(workdir, "", inputScope))
  const sameInputRevision = original.steps.every((step) => step.inputSHA256 === inputSHA256)
  const validation =
    commandExitCode === 0 && !child.signalCode
      ? await readCoverage(stdout, scratch, commandStarted, commandEnded).then(
          (coverage) => ({ coverage, error: undefined }),
          (error) => ({ coverage: undefined, error: String(error) }),
        )
      : { coverage: undefined, error: undefined }
  const coverage = validation.coverage
  const passed =
    sourceUnchanged &&
    sameInputRevision &&
    coverage?.passed === true &&
    coverage.inputSHA256 === inputSHA256 &&
    coverage.results.length > 0 &&
    coverage.results.every((result) => result.status === "detected") &&
    coverage.errors.length === 0
  const result = {
    name: coverageStep.name,
    project: workdir,
    inputScope,
    command,
    commandStarted,
    commandEnded,
    sourceUnchanged,
    inputSHA256,
    commandExitCode,
    signalCode: child.signalCode,
    exitCode: passed ? 0 : 1,
    status: !sourceUnchanged
      ? "source_changed"
      : validation.error
        ? "invalid_evidence"
        : passed
          ? "passed"
          : "execution_failed",
    elapsedMs: commandEnded - commandStarted,
    evidence,
    coverage: coverage?.evidence,
    evidenceError: validation.error,
  }
  await Bun.write(path.join(evidence, "result.json"), JSON.stringify(result, null, 2))
  await Bun.write(
    base.evidence,
    JSON.stringify(
      { ...original, passed, sameInputRevision, elapsedMs: Date.now() - started, steps: [...original.steps, result] },
      null,
      2,
    ),
  )
  return {
    ...base,
    passed,
    exitCode: passed ? 0 : 1,
    sameInputRevision,
    elapsedMs: Date.now() - started,
    steps: [
      ...base.steps,
      {
        name: result.name,
        status: result.status,
        exitCode: result.exitCode,
        elapsedMs: result.elapsedMs,
        evidence: path.join(evidence, "result.json"),
      },
    ],
    ...(!passed
      ? {
          diagnostic:
            sourceUnchanged && sameInputRevision
              ? (validation.error ?? (stdout + stderr).slice(-6_000))
              : "Verification input changed between or during required checks",
        }
      : {}),
  }
}

async function readCoverage(stdout: string, scratch: string, started: number, ended: number) {
  const output = JSON.parse(stdout) as { passed: boolean; exitCode: number; evidence: string }
  assert.equal(output.passed, true)
  assert.equal(output.exitCode, 0)
  assert.equal(typeof output.evidence, "string")
  const file = output.evidence
  assert.equal(path.basename(file), "report.json")
  const directory = await realpath(path.join(scratch, "../evidence"))
  const relative = path.relative(directory, await realpath(file))
  assert.ok(
    relative && !relative.startsWith("..") && !path.isAbsolute(relative),
    "Coverage evidence belongs to another task",
  )
  const stat = await Bun.file(file).stat()
  assert.ok(stat.mtimeMs >= started - 1_000 && stat.mtimeMs <= ended + 1_000, "Coverage evidence is stale")
  const report = (await Bun.file(file).json()) as Awaited<ReturnType<typeof runContractCounterexamples>>
  assert.ok(Array.isArray(report.results) && Array.isArray(report.errors))
  return { ...report, evidence: file }
}

export const counterexampleCheckCLI = `import path from "node:path"
import {runContractCounterexamples} from "./contract-counterexamples.ts"
import {tables} from "./contract.ts"
import binding from "./verification-binding.json"
const result = await runContractCounterexamples(path.resolve(import.meta.dir,".."),binding.scratch,tables,{testFiles:["test/contract.test.ts"]})
console.log(JSON.stringify({passed:result.passed,exitCode:result.exitCode,evidence:result.evidence,elapsedMs:result.elapsedMs,
 counts:Object.fromEntries([...new Set(result.results.map(row=>row.status))].map(status=>[status,result.results.filter(row=>row.status===status).length])),
 unresolved:[...new Set(result.results.filter(row=>row.status!=="detected").map(row=>row.table))].map(table=>({table,cases:result.results.filter(row=>row.table===table&&row.status!=="detected").map(row=>({patch:row.patch,status:row.status,detail:row.detail}))})),errors:result.errors}))
process.exitCode=result.exitCode
`

export const counterexamplePlanCLI = `import path from "node:path"
import {runCounterexamplePlan} from "./counterexample-plan.ts"
import binding from "./verification-binding.json"
const result = await runCounterexamplePlan(path.resolve(import.meta.dir,".."),binding.scratch)
console.log(JSON.stringify(result))
process.exitCode=result.exitCode
`
