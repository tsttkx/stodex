import assert from "node:assert/strict"
import type { TaskGraph } from "../../../src/tool/coordinator-state"
import { schemaGroups, schemaTables } from "./schema-contract"
import type { SchemaGroup } from "./schema-contract"
import { schemaGenerationGroups } from "./schema-scope"
import type { VerificationStep } from "./verification-plan"
import { regressionVerificationSteps } from "./verification-plan"
import { schemaCoverageStep, schemaCoverageCLI } from "./schema-coverage"
import { counterexampleStep } from "./counterexample-plan"

export const schemaAssemblySteps = [
  ...regressionVerificationSteps,
  { ...schemaCoverageStep, args: ["support/check-assembly-schema-coverage.ts"] },
  counterexampleStep,
]

export function schemaUnitSteps(group: SchemaGroup): VerificationStep[] {
  assert.ok(schemaGroups.includes(group))
  return [
    { name: "api", args: ["support/check-schema-unit.ts", group, "api"], timeoutMs: 90_000 },
    { name: "schema-types", args: ["support/check-schema-unit.ts", group, "types"], timeoutMs: 90_000 },
    {
      name: "schema-tests",
      args: ["test", ...schemaGenerationGroups[group].map((name) => `test/${name}.test.ts`), "--timeout", "60000"],
      timeoutMs: 180_000,
    },
    { name: "schema-metadata", args: ["support/check-schema-unit.ts", group, "metadata"], timeoutMs: 90_000 },
    { name: "schema-coverage", args: ["support/check-schema-unit.ts", group, "coverage"], timeoutMs: 300_000 },
  ]
}

export function contractUnitGraph(graph: TaskGraph): TaskGraph {
  assert.deepEqual(
    graph.tasks.map((task) => task.id),
    ["schema", "assembly"],
  )
  const schema = graph.tasks[0]!
  const assembly = graph.tasks[1]!
  assert.equal(schema.review_mode, "full")
  assert.equal(assembly.review_mode, "full")
  assert.deepEqual(
    [...schema.outputs!].sort(),
    schemaGroups.flatMap((group) => [`app/src/schema/${group}.ts`, `app/test/${group}.test.ts`]).sort(),
  )
  assert.deepEqual(assembly.dependencies, ["schema"])
  return {
    ...graph,
    tasks: [
      ...schemaGroups.map((group) => ({
        ...schema,
        id: group,
        title: `${group[0]!.toUpperCase()}${group.slice(1)} schema`,
        dependencies: schemaGenerationGroups[group].filter((name) => name !== group),
        outputs: [`app/src/schema/${group}.ts`, `app/test/${group}.test.ts`],
        description: `Implement the ${group} unit: ${schemaTables
          .filter((table) => table.group === group)
          .map((table) => table.name)
          .join(
            ", ",
          )}. Deliver its real Drizzle module and durable tests together. Read the shared rules and relevant requirements in app/CONTRACT.md; preserve accepted dependency modules and their tests. Only this unit's declared outputs may change.`,
        prompt: `Use exact named exports and snake_case public properties and SQL names. Exercise generated SQLite through schemaDatabase('${group}'), with valid and invalid values, nullable uniqueness, foreign keys and actual delete effects. Isolate each behavioral boundary with fresh valid parents or a savepoint; unrelated rows, duplicate keys and earlier deletions must not mask the intended constraint. Do not create future modules, Assembly placeholders or delivered migrations. Dependencies and immutable support are supplied; do not install packages or use network tools. The declared verifier is bun support/verify-${group}.ts with shell timeout: 300000. It checks this module and its required dependencies for public API, types, real tests and metadata, then every owned public CHECK/relation case. Read the actual failure and repair its cause before rerunning; individual checks are for diagnosis, not substitutes for the complete declared plan. Future modules are verified by their own units and all modules are verified again before final delivery. A successful plan is not an independent PASS verdict. Reviewer must execute the same verifier independently and inspect all assigned requirements, test adequacy and behaviors not proven by these checks. Never change accepted upstream files or immutable support, import evaluator assertions, or delete required behavior tests to make verification faster.`,
        acceptance_criteria: [
          `All ${group} tables satisfy their full CONTRACT.md requirements and exact public export/property/SQL-name API`,
          "Owned tables have durable positive/negative assertions for keys, nullability, nullable uniqueness, CHECKs, foreign keys and delete actions without masked constraints",
          "The module and all required dependencies pass API, scoped compilation, real behavioral tests and generated metadata without future-module placeholders",
          "Every owned public invalid UPDATE and declared relation mutation is detected by this module's tests; accepted dependency outputs remain unchanged",
        ],
        constraints: { ...schema.constraints, verifiers: [`bun support/verify-${group}.ts`] },
      })),
      {
        ...assembly,
        dependencies: [...schemaGroups],
        prompt:
          assembly.prompt +
          " Final Assembly verification preserves the seven ordinary checks and independently runs both full 124-case generated-schema coverage and delivered-migration CHECK coverage, nine steps total. Only a complete passing plan is eligible for submission.",
      },
    ],
  }
}

export const schemaUnitFiles = [
  {
    file: "check-assembly-schema-coverage.ts",
    text: schemaCoverageCLI.replace("binding.schemaScratch", "binding.scratch"),
  },
  {
    file: "check-schema-unit.ts",
    text: `import assert from "node:assert/strict"
import path from "node:path"
import {scopeSchemaTables} from "./schema-scope.ts"
import {readVerificationScope} from "./input-scope.ts"
import {tables} from "./contract.ts"
import binding from "./verification-binding.json"
const allowed = ["identity","stock","commerce","operations"] as const
assert.ok(allowed.some(group => group === process.argv[2]), "Expected a declared schema unit")
const group = process.argv[2] as typeof allowed[number]
const mode = process.argv[3]
assert.ok(["api","types","metadata","coverage"].includes(mode ?? ""), "Unknown unit check")
const scope = scopeSchemaTables(tables,group)
const app = path.resolve(import.meta.dir,"..")
if (mode === "api") {
 const {compareContractApi} = await import("./contract-api.ts")
 const result = await compareContractApi(app,scope.tables)
 console.log(JSON.stringify(result));process.exitCode = result.status === "matched" ? 0 : 1
}
if (mode === "types") {
 const files = scope.groups.flatMap(name => ["src/schema/"+name+".ts","test/"+name+".test.ts","support/api-contract."+name+".ts"])
 files.push("support/schema.ts","support/check-schema-unit.ts","support/verify-"+group+".ts")
 const config = path.join(app,".checks",group+"-types-"+crypto.randomUUID()+".json")
 await Bun.write(config,JSON.stringify({extends:path.join(app,"tsconfig.json"),files:files.map(file=>path.join(app,file)),include:[]}))
 const child = Bun.spawn([process.execPath,"run","typecheck","--project",config],{cwd:app,stdin:"ignore",stdout:"inherit",stderr:"inherit"})
 process.exitCode = await child.exited
}
if (mode === "metadata") {
 const {schemaDatabase} = await import("./schema.ts")
 const {compareContractMetadata} = await import("./metadata.ts")
 const db = await schemaDatabase(group)
 try {
  const result = compareContractMetadata(db,scope.tables)
  console.log(JSON.stringify(result));process.exitCode = result.status === "matched" ? 0 : result.status === "mismatch" ? 1 : 2
 } finally { db.close() }
}
if (mode === "coverage") {
 const {runSchemaCoverage,schemaCoverageSummary} = await import("./schema-coverage.ts")
 const result = await runSchemaCoverage(app,binding.schemaUnits[group],tables,group,await readVerificationScope(app,group))
 console.log(JSON.stringify(schemaCoverageSummary(result)));process.exitCode = result.exitCode
}
`,
  },
  ...schemaGroups.map((group) => ({
    file: `verify-${group}.ts`,
    text: `import path from "node:path"
import {runCounterexamplePlan} from "./counterexample-plan.ts"
import {readVerificationScope} from "./input-scope.ts"
import binding from "./verification-binding.json"
const app=path.resolve(import.meta.dir,"..")
const result = await runCounterexamplePlan(app,binding.schemaUnits[${JSON.stringify(group)}],${JSON.stringify(schemaUnitSteps(group).slice(0, -1))},${JSON.stringify(schemaUnitSteps(group).at(-1))},await readVerificationScope(app,${JSON.stringify(group)}))
console.log(JSON.stringify(result));process.exitCode = result.exitCode
`,
  })),
]
