import path from "node:path"
import { prepareSchemaBenchmark } from "./schema-graph"
import { contractUnitGraph, schemaUnitFiles, schemaAssemblySteps } from "./contract-units"
import { schemaGenerationGroups } from "./schema-scope"
import { schemaGroups } from "./schema-contract"

// Serial by default. The experimental opt-in uses complete declared input
// copies for two slots and retains whole-project final verification.
export async function prepareSchemaUnits(workspace: string, root: string, isolatedVerification = false) {
  const fixture = await prepareSchemaBenchmark(
    workspace,
    root,
    false,
    "checks-counterexamples",
    true,
    true,
    true,
    true,
    true,
    true,
  )
  for (const generated of schemaUnitFiles) {
    await Bun.write(path.join(workspace, "app/support", generated.file), generated.text)
    fixture.scaffold.push("app/support/" + generated.file)
  }
  await Bun.write(
    path.join(workspace, "app/support/verify.ts"),
    `import path from "node:path"
import {runCounterexamplePlan} from "./counterexample-plan.ts"
import binding from "./verification-binding.json"
const result = await runCounterexamplePlan(path.resolve(import.meta.dir,".."),binding.scratch,${JSON.stringify(schemaAssemblySteps.slice(0, -2))},${JSON.stringify(schemaAssemblySteps.slice(-2))})
console.log(JSON.stringify(result));process.exitCode = result.exitCode
`,
  )
  const graph = contractUnitGraph(fixture.graph)
  if (isolatedVerification) {
    fixture.scaffold.push("app/support/verification-scopes.json")
    const immutable = fixture.scaffold.map(file => file.slice("app/".length))
    const allowed = [...new Set([...immutable, ...graph.tasks.flatMap(task => task.outputs!.map(file => file.slice("app/".length)))])].sort()
    const scopes = Object.fromEntries(schemaGroups.map(group => [group, {
      files: [...new Set([...immutable, ...schemaGenerationGroups[group].flatMap(name => [`src/schema/${name}.ts`, `test/${name}.test.ts`])])].sort(),
      allowed,
    }]))
    await Bun.write(path.join(workspace, "app/support/verification-scopes.json"), JSON.stringify(scopes, null, 2))
    for (const task of graph.tasks.filter(task => task.id !== "assembly"))
      task.prompt += " Verification copies contain the complete declared unit, accepted dependency modules/tests and frozen support. Unrelated task outputs are unavailable inside these copies and may change concurrently in the shared workspace. Do not import or read another task's outputs or undeclared files. Every required input must stay unchanged through the full plan and submission; final Assembly still verifies the entire project."
  }
  return { ...fixture, graph, maxConcurrency: isolatedVerification ? 2 : 1 }
}
