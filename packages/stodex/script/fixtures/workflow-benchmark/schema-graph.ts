import path from "node:path"
import { mkdir } from "node:fs/promises"
import { schemaContract, schemaGroups, schemaTables } from "./schema-contract"
import { schemaContractData } from "./schema-contract-data"
import { metadataCLI } from "./contract-metadata"
import { apiCLI } from "./contract-api"
import { contractTypes } from "./contract-types"
import { contractStageGraph, schemaStageFiles, schemaStageSteps } from "./contract-stages"
import { schemaCoverageCLI, schemaCoverageStep } from "./schema-coverage"
import { verificationPlanCLI, contractVerificationCLI, regressionVerificationCLI } from "./verification-plan"
import { regressionPreflightCLI } from "./regression-preflight"
import { counterexampleCheckCLI, counterexamplePlanCLI } from "./counterexample-plan"
import type { TaskGraph } from "../../../src/tool/coordinator-state"

const assemblyOutputs = [
  "app/migrations/",
  "app/src/store.ts",
  "app/src/seed.ts",
  "app/test/assembly.test.ts",
  "app/README.md",
]
const constraints =
  "Read app/CONTRACT.md and existing files first. Implement only assigned outputs. Dependencies are preinstalled; do not install packages, use network tools, edit scaffold/support/contract or upstream outputs. Use actual SQLite constraints and real tests. Record executed verification evidence."
const assemblyDescription =
  "Deliver the CONTRACT.md Assembly API: generated Drizzle migrations including journal/snapshot, synchronous openDatabase(filename) in src/store.ts, transactional idempotent seed(db) in src/seed.ts, assembly tests and README. Test from outside app as well as inside, reopen persistent data, and inject seed failures to verify complete rollback."

export function schemaWorkflowGraph(split: boolean): TaskGraph {
  const tasks: TaskGraph["tasks"] = schemaGroups.map((group) => ({
    id: group,
    type: "code",
    title: `${group[0]!.toUpperCase()}${group.slice(1)} schema`,
    phase: 1,
    dependencies: group === "identity" ? [] : group === "operations" ? ["identity", "commerce"] : ["identity"],
    outputs: [`app/src/schema/${group}.ts`, `app/test/${group}.test.ts`],
    description: `${constraints} Implement the ${group} module containing ${schemaTables
      .filter((table) => table.group === group)
      .map((table) => table.name)
      .join(
        ", ",
      )}. Existing upstream table exports must be imported, not reimplemented. Do not generate delivered migrations yet. The supplied schemaDatabase('${group}') helper generates scratch migrations for tests without needing future modules.`,
    acceptance_criteria: [
      "All assigned SQL keys, nullability, foreign keys/delete actions and CHECK constraints match CONTRACT.md",
      "Real positive and negative tests execute against generated Drizzle schema",
      "Existing accepted dependencies remain unchanged",
    ],
    verification_mode: "executable_check",
    review_mode: "full",
    constraints: {
      workdir: "app",
      verifiers: [
        `bun run schema:check ${group}`,
        `bun test test/${group}.test.ts`,
        `bun run typecheck:group ${group}`,
      ],
      retry_budget: 2,
    },
  }))
  return {
    tasks: split
      ? [
          ...tasks,
          {
            id: "assembly",
            type: "code",
            title: "Migration and seed",
            phase: 1,
            dependencies: [...schemaGroups],
            outputs: assemblyOutputs,
            description: `${constraints} ${assemblyDescription}`,
            acceptance_criteria: [
              "All 17 delivered tables match the accepted modules",
              "Migration reopen and seed replay preserve data",
              "Injected database failures roll back all seed changes",
              "All tests and typecheck pass",
            ],
            verification_mode: "executable_check",
            review_mode: "full",
            constraints: {
              workdir: "app",
              verifiers: ["bun run db:generate", "bun test", "bun run typecheck"],
              retry_budget: 2,
            },
          },
        ]
      : [
          {
            id: "database",
            type: "code",
            title: "Database schema",
            phase: 1,
            outputs: [...tasks.flatMap((task) => task.outputs ?? []), ...assemblyOutputs],
            description: `${constraints} Implement all 17 schema tables in the four specified modules and test/<group>.test.ts for every group. ${assemblyDescription}`,
            acceptance_criteria: [
              "All 17 tables and four modules satisfy CONTRACT.md",
              "All keys, SQL constraints and delete actions are enforced",
              "Migration reopen, seed idempotency, failure rollback and external working directory work",
              "Real tests and typecheck pass",
            ],
            verification_mode: "executable_check",
            review_mode: "full",
            constraints: {
              workdir: "app",
              verifiers: ["bun run db:generate", "bun run schema:check all", "bun test", "bun run typecheck"],
              retry_budget: 2,
            },
          },
        ],
  }
}

export async function prepareSchemaBenchmark(
  workspace: string,
  root: string,
  split: boolean,
  verification:
    | "plain"
    | "typed-probes"
    | "contract-data"
    | "contract-workspace"
    | "contract-metadata"
    | "contract-checks"
    | "checks-primary"
    | "checks-contract"
    | "checks-regression"
    | "checks-counterexamples" = "plain",
  counterexampleGate = true,
  apiTypeContract = false,
  deliveryStages = false,
  schemaCoverage = false,
  schemaCoverageGate = true,
  schemaGenerationReuse = false,
) {
  if (schemaGenerationReuse && !schemaCoverage) throw new Error("Schema generation reuse requires the coverage experiment")
  if (schemaCoverage && !deliveryStages) throw new Error("Schema coverage requires delivery stages")
  if (deliveryStages && (split || verification !== "checks-counterexamples" || !counterexampleGate))
    throw new Error("Delivery stages require the complete final counterexample plan")
  if (apiTypeContract && verification !== "checks-counterexamples")
    throw new Error("Early API type feedback requires the complete counterexample trial contract")
  if (split && ["contract-metadata", "contract-checks", "checks-primary", "checks-contract", "checks-regression", "checks-counterexamples"].includes(verification))
    throw new Error("Metadata CLI requires the whole delivery contract")
  const started = Date.now()
  const app = path.join(workspace, "app")
  await mkdir(path.join(app, "src/schema"), { recursive: true })
  await Bun.write(
    path.join(app, "package.json"),
    JSON.stringify(
      {
        name: "schema-benchmark",
        private: true,
        type: "module",
        scripts: {
          typecheck: "tsc --noEmit",
          verify: "bun test",
          "schema:check": "bun support/schema.ts",
          "typecheck:group": "bun support/typecheck.ts",
          "db:generate": "drizzle-kit generate --config ./drizzle.config.ts",
        },
        dependencies: { "drizzle-orm": "0.45.3" },
        devDependencies: { "drizzle-kit": "0.31.11", typescript: "5.9.3", "@types/bun": "1.3.13" },
      },
      null,
      2,
    ),
  )
  await Bun.write(
    path.join(app, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ESNext",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
          skipLibCheck: true,
          noEmit: true,
          types: ["bun"],
          allowImportingTsExtensions: true,
        },
        include: ["src/**/*.ts", "test/**/*.ts", "support/**/*.ts", "drizzle.config.ts"],
      },
      null,
      2,
    ),
  )
  await Bun.write(
    path.join(app, "drizzle.config.ts"),
    'import { defineConfig } from "drizzle-kit"\nexport default defineConfig({dialect:"sqlite",schema:"./src/schema/*.ts",out:"./migrations"})\n',
  )
  await Bun.write(path.join(app, "CONTRACT.md"), schemaContract)
  await Bun.write(path.join(app, "support/schema.ts"), Bun.file(path.join(import.meta.dir, "schema-support.ts")))
  for (const file of ["schema-generation-reuse.ts", "schema-scope.ts", "verification-workspace.ts"])
    await Bun.write(path.join(app, "support", file), Bun.file(path.join(import.meta.dir, file)))
  await Bun.write(path.join(app, "support/input-scope.ts"), Bun.file(path.resolve(import.meta.dir, "../../../src/tool/coordinator-input-scope.ts")))
  await Bun.write(path.join(app, "support/typecheck.ts"), Bun.file(path.join(import.meta.dir, "schema-typecheck.ts")))
  const lock = Bun.file(path.join(import.meta.dir, "schema-bun.lock"))
  if (await lock.exists()) await Bun.write(path.join(app, "bun.lock"), lock)
  const installed = Bun.spawn(
    [
      process.execPath,
      "install",
      "--ignore-scripts",
      "--backend=copyfile",
      ...((await lock.exists()) ? ["--frozen-lockfile"] : []),
    ],
    { cwd: app, stdout: "pipe", stderr: "pipe" },
  )
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(installed.stdout).text(),
    new Response(installed.stderr).text(),
    installed.exited,
  ])
  await Bun.write(path.join(root, "install.log"), stdout + stderr)
  if (exitCode !== 0) throw new Error(`Benchmark dependency installation failed; see ${root}/install.log`)
  const scaffold = [
    "app/package.json",
    "app/tsconfig.json",
    "app/drizzle.config.ts",
    "app/CONTRACT.md",
    "app/support/schema.ts",
    "app/support/schema-generation-reuse.ts",
    "app/support/schema-scope.ts",
    "app/support/verification-workspace.ts",
    "app/support/input-scope.ts",
    "app/support/typecheck.ts",
    "app/bun.lock",
  ]
  const graph = schemaWorkflowGraph(split)
  if (schemaGenerationReuse) {
    await Bun.write(path.join(app, "support/schema-generation-options.json"), JSON.stringify({ reuse: true }))
    scaffold.push("app/support/schema-generation-options.json")
  }
  if (verification === "typed-probes") {
    await Bun.write(path.join(app, "support/probe.ts"), Bun.file(path.join(import.meta.dir, "verification-probe.ts")))
    scaffold.push("app/support/probe.ts")
    for (const task of graph.tasks)
      task.prompt =
        "Verification tooling: for independent checks containing TypeScript/JavaScript/SQL, write a .ts file with the normal file tool in this task's artifact scratch directory (use a unique filename per role/check). From app run bun support/probe.ts <absolute-script-path>. This checks the script and imported source with the real project compiler before executing it; source, commands, stdout/stderr and exit codes are saved in the sibling evidence directory and referenced in the result. Each run uses unique paths. Import actual application files with their exact relative or absolute paths; built-in bun:sqlite and node modules are available. Bind SQLite parameters on Statement.get/run/all, not Database.query. Use fresh databases and close them in finally; do not delete open databases or edit submitted artifacts. Simple existing project test/typecheck commands can run directly. A check_failed result is a diagnostic, not an automatic product FAIL: distinguish probe mistakes from errors in imported product files using the actual paths and messages. Independently cover all task requirements and legitimate/invalid boundaries; submit the usual evidence/verdict only after real verification. Do not change the supplied helper, compiler settings or contract."
  }
  if (
    [
      "contract-data",
      "contract-workspace",
      "contract-metadata",
      "contract-checks",
      "checks-primary",
      "checks-contract",
      "checks-regression",
      "checks-counterexamples",
    ].includes(verification)
  ) {
    await Bun.write(path.join(app, "support/contract.ts"), schemaContractData)
    scaffold.push("app/support/contract.ts")
    for (const task of graph.tasks)
      task.prompt =
        "The immutable support/contract.ts exports tables: ContractTable[] (name, group, columns, primary, unique, foreign, checks, row, invalid). It is a machine-readable mirror of the table facts and example UPDATE patches already listed in CONTRACT.md, not an implementation or a verifier. You may import it as runtime data for tests instead of manually transcribing those lists. It is verification input only: production src/ files and delivered migrations must not import or load this mirror. Preserve the full Markdown contract and all its requirements, including assembly behavior and legitimate boundaries. A fixture, test name, or the presence of this file proves no behavior: verify the actual application and real executed assertions. Reviewers remain independent and must inspect implementation/test adequacy and execute the required checks. Do not edit support files or weaken requirements."
  }
  if (verification === "contract-workspace") {
    await Bun.write(
      path.join(app, "support/verify-workspace.ts"),
      Bun.file(path.join(import.meta.dir, "verification-workspace.ts")),
    )
    scaffold.push("app/support/verify-workspace.ts")
    for (const task of graph.tasks)
      task.prompt +=
        " Reviewers: verify the declared bun run db:generate command using bun support/verify-workspace.ts <absolute-task-artifact-scratch-directory> -- run db:generate. This executes that command in a fresh copy with its cwd already set and reuses installed dependencies; it keeps the copy, manifest and logs in sibling evidence, checks original source hashes, and returns the actual failure status. Do not manually copy/delete the project for this check. Other required tests and typechecks still run normally. Workers must generate delivered migrations in the original assigned app, not only in a copy. The helper supplies no tests, assertions, verdict or schema implementation; independent review and all original acceptance criteria remain required."
  }
  if (["contract-metadata", "contract-checks", "checks-primary", "checks-contract", "checks-regression", "checks-counterexamples"].includes(verification)) {
    await Bun.write(path.join(app, "support/metadata.ts"), Bun.file(path.join(import.meta.dir, "contract-metadata.ts")))
    await Bun.write(path.join(app, "support/check-metadata.ts"), metadataCLI)
    scaffold.push("app/support/metadata.ts", "app/support/check-metadata.ts")
    for (const task of graph.tasks) {
      task.constraints!.verifiers!.push("bun support/check-metadata.ts")
      task.prompt +=
        " Verification includes bun support/check-metadata.ts. It compares the public contract's column names, primary keys, required unique keys and foreign keys/delete actions with real SQLite metadata from both generated source schema and delivered migrations. A mismatch identifies an unsatisfied declared requirement; unresolved partial indexes require independent behavioral evidence. Read the actual findings. A matched result covers only the printed metadata clauses: it does not validate CHECK constraints, column nullability, transactions, seed behavior, or the full application. Retain all other required verification and independent review, and do not change the supplied verifier or contract."
    }
  }
  if (["contract-checks", "checks-primary", "checks-contract", "checks-regression", "checks-counterexamples"].includes(verification)) {
    for (const file of ["verification-plan.ts", "verification-workspace.ts"])
      await Bun.write(path.join(app, "support", file), Bun.file(path.join(import.meta.dir, file)))
    await Bun.write(path.join(app, "support/verify.ts"), verificationPlanCLI)
    scaffold.push(
      "app/support/verification-plan.ts",
      "app/support/verify.ts",
      "app/support/verification-binding.json",
    )
    for (const task of graph.tasks)
      task.prompt +=
        " The declared verification commands can be executed together with bun support/verify.ts. It uses the already bound task evidence directory without path arguments, runs each command separately on a fresh copy of the submitted input revision, checks original source stability, preserves each exit code and complete logs, and returns a compact summary with evidence paths. Tests use a 60-second per-test timeout with a finite command limit. Failed commands stop the plan and later commands are explicitly notRun; inspect the failure evidence and repair the cause. A passing plan means these commands ran successfully, not that semantic review is complete. Workers must first produce real migrations in the assigned app with bun run db:generate. Reviewers must run their own verification and independently inspect requirements, test adequacy and behavior not proven by the declared checks. Re-run after input changes or unresolved failures; do not duplicate the same passing checks on an unchanged revision just to accumulate logs. Do not edit support files."
  }
  if (["checks-primary", "checks-contract", "checks-regression", "checks-counterexamples"].includes(verification))
    for (const task of graph.tasks) {
      task.constraints!.verifiers = ["bun support/verify.ts"]
      task.prompt +=
        " Verification entrypoint for this task: bun support/verify.ts is the declared verifier and normal path for both Worker self-check and independent Reviewer verification. It runs all five required checks, not a subset. Do not first run the same five commands separately and then repeat the plan on the same unchanged input. Run individual commands only to diagnose a failure; after a repair, run the complete plan again. Workers must still generate the actual delivered migrations before invoking the plan. Independent semantic review, requirements not established by these checks, and review of test adequacy remain mandatory. A successful plan is not a PASS verdict."
    }
  if (["checks-contract", "checks-regression", "checks-counterexamples"].includes(verification)) {
    await Bun.write(path.join(app, "support/contract-api.ts"), Bun.file(path.join(import.meta.dir, "contract-api.ts")))
    await Bun.write(path.join(app, "support/check-api.ts"), apiCLI)
    await Bun.write(path.join(app, "support/verify.ts"), contractVerificationCLI)
    scaffold.push("app/support/contract-api.ts", "app/support/check-api.ts")
    for (const task of graph.tasks)
      task.prompt +=
        " The verification entrypoint now also checks the public API contract by importing the actual Drizzle exports: named exports, exact column property keys and SQL mappings. It does not implement application code or replace independent semantic review. The original five checks remain. For every required behavior verified only by a temporary probe, inspect whether the delivered test suite retains a real assertion for that behavior. If a critical boundary is missing from shipped tests, return FAIL with the concrete requirement and missing case; the Worker must add durable regression coverage. A test title or temporary probe is not durable coverage. Include valid and invalid values, nullable uniqueness, transaction rollback, persisted reopen and outside-cwd startup according to the full contract. Do not change immutable support or add production imports from it."
  }
  if (["checks-regression", "checks-counterexamples"].includes(verification)) {
    await Bun.write(path.join(app, "support/regression-preflight.ts"), Bun.file(path.join(import.meta.dir, "regression-preflight.ts")))
    await Bun.write(path.join(app, "support/check-regressions.ts"), regressionPreflightCLI)
    await Bun.write(path.join(app, "support/verify.ts"), regressionVerificationCLI)
    scaffold.push("app/support/regression-preflight.ts", "app/support/check-regressions.ts")
    for (const task of graph.tasks)
      task.prompt +=
        " The same verification entrypoint additionally checks whether shipped tests detect three selected public-contract regressions: loss of payments.external_ref uniqueness in delivered SQL, loss of refunds.external_ref uniqueness in delivered SQL, and cwd-dependent migration lookup. Write durable behavioral assertions against both generated schema and delivered migrations; do not regenerate away a delivered migration fault before testing it. Include multiple NULL and duplicate non-NULL boundaries. Run bun support/verify.ts, not check-regressions.ts directly: mutations are permitted only in its disposable evidence copies and restored afterward. All original inputs must remain unchanged. The tests and regressions steps permit newly created, valid test/**/*.sqlite data files in those copies, retain them as evidence, and still reject modified/deleted inputs or any other new files. Close database handles. Inspect the reported exact changed or unexpected file paths instead of deleting unrelated scratch directories. The original implementation must pass, and each mutation must first demonstrate its specific semantic defect. survived means the shipped suite did not catch that fault; add the missing regression assertion. invalid or unsupported means this check is unresolved, not proof of a product defect or permission to claim coverage. These are three selected counterexamples, not complete acceptance. Inspect full requirements and retain independent Reviewer verification; no gate, permission or role is removed. Do not edit immutable support or write tests that depend on verifier internals."
  }
  if (verification === "checks-counterexamples") {
    for (const file of ["counterexample-plan.ts", "contract-counterexamples.ts", "sql-counterexample.ts"]) {
      await Bun.write(path.join(app,"support",file),Bun.file(path.join(import.meta.dir,file)))
      scaffold.push("app/support/"+file)
    }
    await Bun.write(path.join(app,"support/check-counterexamples.ts"),counterexampleCheckCLI)
    await Bun.write(path.join(app,"support/verify.ts"),counterexampleGate ? counterexamplePlanCLI : regressionVerificationCLI)
    scaffold.push("app/support/check-counterexamples.ts")
    for (const task of graph.tasks) {
      task.outputs!.push("app/test/contract.test.ts")
      task.acceptance_criteria!.push("Durable test/contract.test.ts rejects every public invalid table patch through the actual delivered migration loader")
      task.prompt += " Durable delivery boundary: implement test/contract.test.ts with real behavioral assertions for every public table.invalid UPDATE patch using the actual synchronous openDatabase API and the delivered migrations. Import the public tables data if useful; do not import verifier internals, inspect mutation markers, regenerate migrations inside these delivery tests, or supply assertions on test labels instead of behavior. Keep valid-row controls and isolate cases so earlier changes cannot mask later constraints. Existing generated-schema tests, metadata, uniqueness/NULL cases, transactional rollback, reopen, cwd behavior and independent semantic review remain required. Run the declared complete verification entrypoint and inspect its actual reported coverage. Unresolved evidence is not a PASS; fix missing durable assertions in the current Worker before submission."
    }
  }
  if (apiTypeContract)
    for (const generated of contractTypes(schemaTables)) {
      await Bun.write(path.join(app, "support", generated.file), generated.text)
      scaffold.push("app/support/" + generated.file)
    }
  if (deliveryStages)
    for (const generated of schemaStageFiles) {
      await Bun.write(path.join(app, "support", generated.file), generated.text)
      scaffold.push("app/support/" + generated.file)
    }
  const result = deliveryStages ? contractStageGraph(graph) : graph
  if (schemaCoverage) {
    for (const file of ["schema-coverage.ts","relation-counterexamples.ts","relation-probe.ts","coverage-witness.ts"]) {
      await Bun.write(path.join(app,"support",file),Bun.file(path.join(import.meta.dir,file)))
      scaffold.push("app/support/"+file)
    }
    await Bun.write(path.join(app,"support/check-schema-coverage.ts"),schemaCoverageCLI)
    scaffold.push("app/support/check-schema-coverage.ts")
    result.tasks[0]!.prompt += " Public regression boundary: each table's declared test/<group>.test.ts must reject every exact public invalid UPDATE patch and exercise each declared foreign key, unique group and delete behavior with independent positive/negative assertions. Use fresh primary keys, valid parents and isolated dependents so another constraint cannot mask the target. The supplied public contract data may be imported; evaluator internals, mutation markers and evaluator assertions must not be imported or inspected by tests. Schema coverage verifies original behavior and full tests first, then changes one CHECK input or relation in a verified disposable copy and runs that owning group's durable tests. A CHECK survivor does not stop collection of relation findings. It reports all unresolved findings and evidence; invalid/timeout is unresolved, not a detected regression. These selected mutations do not replace complete contract review, nullable unique boundaries or other requirements. Independent Reviewer retains full semantic responsibility."
    result.tasks[0]!.prompt += " Surviving mutations include a diagnostics index with the actual setup SQL, target operation, observation query and original/faulty results. Read those artifacts when repairing a survivor; preserve independent parents and the precise row being exercised. Write your own durable assertions in the assigned test file. Do not import the external evidence path or evaluator implementation into tests. If the inline list is omitted for length, use the full evidence report and diagnostics index; omission never means no remaining findings. Do not delete behavioral tests to avoid generation cost or timeouts; diagnose the actual failed command and preserve coverage."
    result.tasks[0]!.acceptance_criteria!.push("Owning group tests detect every public invalid UPDATE and declared generated-schema relation mutation; no masked or evaluator-dependent assertions")
    if (schemaCoverageGate) {
      await Bun.write(path.join(app,"support/verify-schema.ts"),`import path from "node:path"
import {runCounterexamplePlan} from "./counterexample-plan.ts"
import binding from "./verification-binding.json"
const result=await runCounterexamplePlan(path.resolve(import.meta.dir,".."),binding.schemaScratch,${JSON.stringify(schemaStageSteps)},${JSON.stringify(schemaCoverageStep)})
console.log(JSON.stringify(result))
process.exitCode=result.exitCode
`)
      result.tasks[0]!.prompt += " The declared bun support/verify-schema.ts now also executes schema-coverage after the original four checks. Use timeout: 300000. Read its complete compact unresolved list and fix all named boundary assertions before submission; do not wait for a sequence of Reviewer FAILs to enumerate them. The same input revision must pass every declared step."
    }
    if (!schemaCoverageGate) result.tasks[0]!.prompt += " This comparison retains the original four-step submission entrypoint; the public regression boundary is independently measured on final delivery. The diagnostic bun support/check-schema-coverage.ts is available but is not a mandatory submission step in this comparison. All acceptance requirements and full review remain identical."
  }
  return {
    graph: result,
    scaffold,
    preparationMs: Date.now() - started,
    timeoutMs: 2_700_000,
    maxConcurrency: 2,
  }
}
