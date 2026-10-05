import assert from "node:assert/strict"
import path from "node:path"
import { runVerificationWorkspace } from "./verification-workspace"
import type { VerificationInputScope } from "./input-scope"

export type VerificationStep = {
  name: string
  args: string[]
  timeoutMs: number
  generatesMigrations?: boolean
  allowTestDatabases?: boolean
}

// The caller supplies an already authorized task scratch directory. This does
// not grant permissions or replace the coordinator's existing evidence gates.
export async function runVerificationPlan(project: string, scratch: string, steps: VerificationStep[], inputScope?: VerificationInputScope) {
  assert.ok(steps.length && new Set(steps.map((step) => step.name)).size === steps.length)
  assert.ok(steps.every((step) => /^[a-z0-9-]+$/.test(step.name)))
  const started = Date.now()
  const results: Array<{ name: string } & Awaited<ReturnType<typeof runVerificationWorkspace>>> = []
  for (const step of steps) {
    // Each command gets the exact original inputs. Regenerating migrations in
    // one check must not repair a broken delivery before a later check sees it.
    const result = await runVerificationWorkspace(
      project,
      scratch,
      step.args,
      step.timeoutMs,
      !step.generatesMigrations,
      step.allowTestDatabases,
      [],
      inputScope,
    )
    results.push({ name: step.name, ...result })
    if (result.exitCode !== 0 || result.inputSHA256 !== results[0]!.inputSHA256) break
  }
  const unchanged = results.every((result) => result.inputSHA256 === results[0]!.inputSHA256)
  const passed = unchanged && results.length === steps.length && results.every((result) => result.exitCode === 0)
  const file = path.join(results[0]!.evidence, "plan.json")
  const report = {
    scope: "Declared command execution only; not independent semantic review or complete acceptance",
    passed,
    sameInputRevision: unchanged,
    elapsedMs: Date.now() - started,
    steps: results,
    notRun: steps.slice(results.length).map((step) => step.name),
  }
  await Bun.write(file, JSON.stringify(report, null, 2))
  const failed = results.find((result) => result.exitCode !== 0)
  const failureOutput = failed
    ? (
        (await Bun.file(path.join(failed.evidence, "stdout.log")).text()) +
        (await Bun.file(path.join(failed.evidence, "stderr.log")).text())
      ).slice(-1500)
    : undefined
  return {
    scope: report.scope,
    passed,
    exitCode: passed ? 0 : 1,
    sameInputRevision: unchanged,
    elapsedMs: report.elapsedMs,
    evidence: file,
    steps: results.map((result) => ({
      name: result.name,
      status: result.status,
      exitCode: result.exitCode,
      elapsedMs: result.elapsedMs,
      evidence: path.join(result.evidence, "result.json"),
    })),
    notRun: report.notRun,
    ...(failed
      ? {
          diagnostic:
            failed.status === "source_changed" || failed.status === "copy_changed"
              ? JSON.stringify({
                  status: failed.status,
                  commandExitCode: failed.commandExitCode,
                  commandDiagnostic: failureOutput,
                  sourceChanges: failed.sourceChanges,
                  copyInputChanges: failed.copyChanges.changed,
                  unexpectedCreatedFiles: failed.unexpectedCreatedFiles.map((entry) => entry.file),
                  allowedCreatedFiles: failed.allowedCreatedFiles.map((entry) => entry.file),
                })
              : failureOutput,
        }
      : {}),
  }
}

export const schemaVerificationSteps: VerificationStep[] = [
  { name: "typecheck", args: ["run", "typecheck"], timeoutMs: 90_000 },
  { name: "tests", args: ["test", "--timeout", "60000"], timeoutMs: 180_000 },
  { name: "schema", args: ["run", "schema:check", "all"], timeoutMs: 90_000 },
  { name: "metadata", args: ["support/check-metadata.ts"], timeoutMs: 90_000 },
  { name: "migration-generation", args: ["run", "db:generate"], timeoutMs: 90_000, generatesMigrations: true },
]

export const verificationPlanCLI = `import path from "node:path"
import { runVerificationPlan, schemaVerificationSteps } from "./verification-plan.ts"
import binding from "./verification-binding.json"
const result = await runVerificationPlan(path.resolve(import.meta.dir, ".."), binding.scratch, schemaVerificationSteps)
console.log(JSON.stringify(result))
process.exitCode = result.exitCode
`

export const contractVerificationSteps: VerificationStep[] = [
  { name: "api", args: ["support/check-api.ts"], timeoutMs: 90_000 },
  ...schemaVerificationSteps,
]

export const contractVerificationCLI = `import path from "node:path"
import { runVerificationPlan, contractVerificationSteps } from "./verification-plan.ts"
import binding from "./verification-binding.json"
const result = await runVerificationPlan(path.resolve(import.meta.dir, ".."), binding.scratch, contractVerificationSteps)
console.log(JSON.stringify(result))
process.exitCode = result.exitCode
`

export const regressionVerificationSteps: VerificationStep[] = [
  ...contractVerificationSteps.map((step) => (step.name === "tests" ? { ...step, allowTestDatabases: true } : step)),
  { name: "regressions", args: ["support/check-regressions.ts"], timeoutMs: 300_000, allowTestDatabases: true },
]

export const regressionVerificationCLI = `import path from "node:path"
import { runVerificationPlan, regressionVerificationSteps } from "./verification-plan.ts"
import binding from "./verification-binding.json"
const result = await runVerificationPlan(path.resolve(import.meta.dir, ".."), binding.scratch, regressionVerificationSteps)
console.log(JSON.stringify(result))
process.exitCode = result.exitCode
`
