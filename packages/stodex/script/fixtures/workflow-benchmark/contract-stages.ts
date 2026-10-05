import assert from "node:assert/strict"
import type { TaskGraph } from "../../../src/tool/coordinator-state"
import type { VerificationStep } from "./verification-plan"
import { schemaGroups } from "./schema-contract"

export const schemaStageSteps: VerificationStep[] = [
  { name: "api", args: ["support/check-api.ts"], timeoutMs: 90_000 },
  { name: "schema-types", args: ["support/check-schema-types.ts"], timeoutMs: 90_000 },
  { name: "schema-tests", args: ["test", ...schemaGroups.map(group => `test/${group}.test.ts`), "--timeout", "60000"], timeoutMs: 180_000 },
  { name: "schema-metadata", args: ["support/check-schema-metadata.ts"], timeoutMs: 90_000 },
]

// Both units keep independent full review and the same final delivery contract.
// This changes the experiment's artifact boundaries, not coordinator semantics.
export function contractStageGraph(graph: TaskGraph): TaskGraph {
  assert.equal(graph.tasks.length, 1)
  const original = graph.tasks[0]!
  assert.equal(original.id, "database")
  assert.equal(original.review_mode, "full")
  const schema = schemaGroups.flatMap(group => [`app/src/schema/${group}.ts`, `app/test/${group}.test.ts`])
  assert.ok(schema.every(file => original.outputs?.includes(file)))
  const assembly = original.outputs!.filter(file => !schema.includes(file))
  assert.ok(assembly.includes("app/test/contract.test.ts"))
  return {
    ...graph,
    phases: [{id:1,name:"Schema"},{id:2,name:"Assembly"}],
    tasks: [
      {
        id: "schema", type: original.type, title: "Schema contract", phase: 1,
        outputs: schema, dependencies: [], review_mode: "full", verification_mode: original.verification_mode,
        description: "Implement all four schema modules and their durable behavioral tests for the 17 tables in app/CONTRACT.md. Deliver this complete schema unit before migration/seed assembly. Read the full contract and inspect existing files; modify only assigned outputs, never support, dependency configuration, or other tasks' files.",
        prompt: "Use actual Drizzle tables with exact named exports and snake_case property/SQL names. Test real SQLite generated from those tables via support/schema.ts::schemaDatabase(group). Cover valid and invalid values, keys, nullability, nullable uniqueness, foreign keys and real delete actions. Do not write store.ts, seed.ts, delivered migrations or placeholders for the next unit. Dependencies are preinstalled; do not install packages or use network tools. The declared entrypoint is bun support/verify-schema.ts with shell timeout: 300000. It checks public API, compiles all assigned source/tests and public type assertions once, runs all four test files, and compares real generated-schema metadata. Failures stop the plan. Inspect evidence and repair the cause before rerunning; do not repeat successful checks on unchanged inputs. The full-project compiler and shipped-migration/transaction checks belong to Assembly and remain mandatory before delivery. Reviewer must independently execute this entrypoint and inspect the full schema requirements plus durable test adequacy; metadata alone does not prove behavior or coverage. Temporary probes are not shipped tests. A successful plan is not an independent PASS verdict. Never edit immutable support.",
        acceptance_criteria: [
          "All 17 tables and exact public exports/properties satisfy the schema portion of CONTRACT.md",
          "Keys, SQL constraints, nullable uniqueness, foreign keys and deletion behavior have durable positive/negative tests",
          "All four modules, associated tests and public type assertions compile and execute without any Assembly placeholder",
        ],
        constraints: {...original.constraints, workdir:"app", verifiers:["bun support/verify-schema.ts"]},
      },
      {
        ...original, id:"assembly", title:"Migration and seed", phase:2, dependencies:["schema"], outputs:assembly,
        description:"Complete the Assembly API in app/CONTRACT.md using the independently accepted schema modules. Produce actual delivered migrations, synchronous openDatabase, idempotent transactional seed, durable assembly/contract tests, and README. Treat schema modules and their accepted tests as upstream inputs, not outputs you may rewrite. Read the complete contract, preserve the existing permissions and report concrete upstream defects through the existing workflow mechanism.",
      },
    ],
  }
}

export const schemaStageFiles = [
  {
    file: "check-schema-types.ts",
    text: `import path from "node:path"
const app = path.resolve(import.meta.dir, "..")
const groups = ${JSON.stringify(schemaGroups)}
const files = groups.flatMap(group => ["src/schema/" + group + ".ts", "test/" + group + ".test.ts"])
for (const group of groups) {
  const file = "support/api-contract." + group + ".ts"
  if (await Bun.file(path.join(app, file)).exists()) files.push(file)
}
files.push("support/schema.ts", "support/check-api.ts", "support/check-schema-metadata.ts", "support/verify-schema.ts")
const config = path.join(app, ".checks", "schema-types-" + crypto.randomUUID() + ".json")
await Bun.write(config, JSON.stringify({extends:path.join(app,"tsconfig.json"),files:files.map(file=>path.join(app,file)),include:[]}))
const child = Bun.spawn([process.execPath,"run","typecheck","--project",config],{cwd:app,stdin:"ignore",stdout:"inherit",stderr:"inherit"})
process.exitCode = await child.exited
`,
  },
  {
    file: "check-schema-metadata.ts",
    text: `import { compareContractMetadata } from "./metadata.ts"
import { schemaDatabase } from "./schema.ts"
import { tables } from "./contract.ts"
const schema = await schemaDatabase("all")
try {
  const result = compareContractMetadata(schema,tables)
  console.log(JSON.stringify({source:"generated-schema",...result}))
  process.exitCode = result.status === "matched" ? 0 : result.status === "mismatch" ? 1 : 2
} finally { schema.close() }
`,
  },
  {
    file: "verify-schema.ts",
    text: `import path from "node:path"
import {runVerificationPlan} from "./verification-plan.ts"
import binding from "./verification-binding.json"
const result = await runVerificationPlan(path.resolve(import.meta.dir,".."),binding.schemaScratch,${JSON.stringify(schemaStageSteps)})
console.log(JSON.stringify(result))
process.exitCode = result.exitCode
`,
  },
]
