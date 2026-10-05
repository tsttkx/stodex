import assert from "node:assert/strict"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { runContractCounterexamples } from "./contract-counterexamples"
import type { CounterexampleTable } from "./contract-counterexamples"
import { runRelationCounterexamples } from "./relation-counterexamples"
import { relationScenario } from "./relation-probe"
import { writeCoverageWitnesses } from "./coverage-witness"
import { scopeSchemaTables } from "./schema-scope"
import type { SchemaDatabaseGroup } from "./schema-scope"
import type { VerificationStep } from "./verification-plan"
import type { VerificationInputScope } from "./input-scope"

type Table = CounterexampleTable & Parameters<typeof relationScenario>[0][number] & { group: string }

export const schemaCoverageStep: VerificationStep = {
  name: "schema-coverage",
  args: ["support/check-schema-coverage.ts"],
  timeoutMs: 300_000,
}

// Public schema facts supply data, never the Worker's durable test assertions.
// Nullable/XOR alternatives are explicit valid examples for this benchmark.
export function schemaRelationScenarios(tables: Table[]) {
  return tables.flatMap((table) => [
    ...table.unique.map((columns) =>
      relationScenario(
        tables,
        { kind: "unique", table: table.name, columns },
        table.name === "promotion_scopes" && columns.includes("category_id")
          ? { ...table.row, product_id: null, category_id: "c1" }
          : ["payments", "refunds"].includes(table.name)
            ? { ...table.row, external_ref: "external-example" }
            : table.row,
      ),
    ),
    ...table.foreign.flatMap((foreign) =>
      (["foreign", "delete"] as const).map((kind) =>
        relationScenario(
          tables,
          { kind, table: table.name, ...foreign },
          table.name === "categories"
            ? { ...table.row, parent_id: "c1" }
            : table.name === "promotion_scopes" && foreign.columns.includes("category_id")
              ? { ...table.row, product_id: null, category_id: "c1" }
              : table.row,
        ),
      ),
    ),
  ])
}

export async function runSchemaCoverage(
  project: string,
  scratch: string,
  tables: Table[],
  group: SchemaDatabaseGroup = "all",
  inputScope?: VerificationInputScope,
) {
  assert.ok(
    tables.length && tables.every((table) => ["identity", "stock", "commerce", "operations"].includes(table.group)),
  )
  const started = Date.now()
  const scope = scopeSchemaTables(tables, group)
  const scenarios = schemaRelationScenarios(scope.tables).filter((scenario) =>
    scope.targets.some((table) => table.name === scenario.relation.table),
  )
  const testFilesByTable = Object.fromEntries(
    scope.tables.map((table) => [table.name, [`test/${table.group}.test.ts`]]),
  )
  // Each checker retains its full-suite baseline. Only individual mutations
  // use the explicitly declared owning group's durable tests.
  const checks = await runContractCounterexamples(project, scratch, scope.tables, {
    source: "generated",
    testFilesByTable,
    budgetMs: 170_000,
    generatedGroup: group,
    inputScope,
  })
  const remaining = 280_000 - (Date.now() - started)
  // A CHECK survivor is useful feedback, not a reason to hide relation gaps.
  const relations =
    remaining >= 5_000
      ? await runRelationCounterexamples(project, scratch, scenarios, {
          testFilesByTable,
          budgetMs: Math.min(remaining, 300_000),
          generatedGroup: group,
          inputScope,
        })
      : undefined
  const errors = [
    ...checks.errors,
    ...(relations?.errors ?? ["Shared coverage budget exhausted before relation checks"]),
  ]
  const results = [
    ...checks.results.map((item) => ({ ...item, kind: "check" })),
    ...(
      relations?.results ?? scenarios.map((scenario) => ({ relation: scenario.relation, status: "not_started" }))
    ).map((item, index) => ({
      ...item,
      id: `relation:${index}`,
      table: item.relation.table,
      kind: item.relation.kind,
    })),
  ]
  const sameInputRevision = checks.inputSHA256 === relations?.inputSHA256
  const directory = path.join(path.dirname(checks.evidence), "schema-coverage")
  await mkdir(directory)
  const diagnostics = await writeCoverageWitnesses(path.join(directory, "diagnostics"), {
    inputSHA256: checks.inputSHA256,
    checks: checks.evidence,
    relations: relations?.evidence,
    results,
    databaseGroup: group,
  }).then(
    (value) => value,
    (error) => {
      errors.push(`Coverage diagnostic evidence failed: ${String(error)}`)
      return undefined
    },
  )
  const passed =
    checks.passed &&
    relations?.passed === true &&
    sameInputRevision &&
    !errors.length &&
    results.every((item) => item.status === "detected")
  const evidence = path.join(directory, "report.json")
  const report = {
    passed,
    inputSHA256: checks.inputSHA256,
    sameInputRevision,
    elapsedMs: Date.now() - started,
    errors,
    results,
    diagnostics,
    databaseGroup: group,
    targetTables: scope.targets.map((table) => table.name),
    sourceTables: scope.tables.map((table) => table.name),
    checks: checks.evidence,
    relations: relations?.evidence,
    testFilesByTable,
    scope:
      "Public CHECK and relationship counterexamples in each declared owning group's durable tests; full baseline preserved. Not complete semantic review, shipped-migration acceptance or a model speed result.",
  }
  await Bun.write(evidence, JSON.stringify(report, null, 2))
  return { ...report, evidence, exitCode: passed ? 0 : 1 }
}

export const schemaCoverageCLI = `import path from "node:path"
import {runSchemaCoverage, schemaCoverageSummary} from "./schema-coverage.ts"
import {tables} from "./contract.ts"
import binding from "./verification-binding.json"
const result=await runSchemaCoverage(path.resolve(import.meta.dir,".."),binding.schemaScratch,tables)
console.log(JSON.stringify(schemaCoverageSummary(result)))
process.exitCode=result.exitCode
`

export function schemaCoverageSummary(result: Awaited<ReturnType<typeof runSchemaCoverage>>) {
  const summary = {
    passed: result.passed,
    exitCode: result.exitCode,
    evidence: result.evidence,
    elapsedMs: result.elapsedMs,
    counts: Object.fromEntries(
      [...new Set(result.results.map((row) => row.status))].map((status) => [
        status,
        result.results.filter((row) => row.status === status).length,
      ]),
    ),
    diagnostics: result.diagnostics?.index,
    databaseGroup: result.databaseGroup,
    errors: result.errors.map((error) => error.slice(0, 300)).slice(0, 5),
  }
  const unresolved = result.results
    .filter((row) => row.status !== "detected")
    .map((row) => ({
      table: row.table,
      kind: row.kind,
      status: row.status,
      ...("patch" in row
        ? { patch: row.patch }
        : { columns: row.relation.columns, target: "target" in row.relation ? row.relation.target : undefined }),
    }))
  const detail = { ...summary, unresolved }
  const compact =
    JSON.stringify(detail).length <= 3500
      ? detail
      : {
          ...summary,
          unresolved: [],
          unresolvedInArtifact: unresolved.length,
          notice:
            "All unresolved cases are preserved in the evidence report; read the diagnostics index for replayable survivor cases. The inline list was omitted to avoid truncating JSON or repair feedback.",
        }
  const examples = (result.diagnostics?.entries ?? []).reduce<
    Array<NonNullable<typeof result.diagnostics>["entries"][number]>
  >((selected, entry) => {
    if (selected.length >= 2 || JSON.stringify({ ...compact, replayExamples: [...selected, entry] }).length > 5500)
      return selected
    return [...selected, entry]
  }, [])
  return { ...compact, replayExamples: examples }
}
