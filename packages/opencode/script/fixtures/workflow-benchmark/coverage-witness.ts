import assert from "node:assert/strict"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import type { SchemaDatabaseGroup } from "./schema-scope"

type Statement = { sql: string; parameters: Array<string | number | null> }
type Proof = {
  key: string
  outcome: string
  trace: { setup: Statement[]; operation: Statement; observe: Statement; after: unknown }
}
type Item = { id: string; table: string; kind: string; status: string; evidence?: string; relation?: unknown }

// These are the statements actually executed by the baseline and faulty-schema
// probes, not newly guessed fixtures or supplied test assertions.
export async function writeCoverageWitnesses(
  directory: string,
  input: {
    inputSHA256: string
    checks: string
    relations?: string
    results: Item[]
    databaseGroup?: SchemaDatabaseGroup
  },
) {
  const entries = []
  await mkdir(directory)
  for (const mode of ["checks", "relations"] as const) {
    const survivors = input.results.filter(
      (item) => item.status === "survived" && (item.kind === "check") === (mode === "checks"),
    )
    if (!survivors.length) continue
    assert.ok(input[mode])
    const coverage = await Bun.file(input[mode]!).json()
    const baseline = await Bun.file(coverage.baseline).json()
    assert.equal(coverage.generatedGroup ?? "all", input.databaseGroup ?? "all")
    assert.equal(JSON.parse(baseline.command.at(-1)).generatedGroup ?? "all", input.databaseGroup ?? "all")
    assert.equal(baseline.inputSHA256, input.inputSHA256)
    assert.equal(baseline.exitCode, 0)
    assert.equal(baseline.signalCode, null)
    assert.equal(baseline.sourceUnchanged, true)
    assert.equal(baseline.copyInputsUnchanged, true)
    const prefix = mode === "checks" ? "CHECK_PROBE " : "RELATION_PROBE "
    const original = await Bun.file(path.join(baseline.evidence, "stdout.log")).text()
    assert.equal(
      original.trim().split(/\r?\n/).at(-1),
      mode === "checks" ? "COUNTEREXAMPLE_BASELINE_OK" : "RELATION_BASELINE_OK",
    )
    for (const item of survivors) {
      assert.ok(item.evidence)
      const receipt = await Bun.file(item.evidence).json()
      assert.equal(JSON.parse(receipt.command.at(-1)).generatedGroup ?? "all", input.databaseGroup ?? "all")
      assert.equal(receipt.inputSHA256, input.inputSHA256)
      assert.equal(receipt.sourceUnchanged, true)
      assert.equal(receipt.copyInputsUnchanged, true)
      assert.deepEqual(receipt.unexpectedCreatedFiles, [])
      assert.equal(receipt.injectedInputs.length, 1)
      assert.equal(receipt.injectedInputs[0].file, "support/schema.ts")
      assert.equal(receipt.commandExitCode, 1)
      assert.equal(receipt.signalCode, null)
      const stdout = await Bun.file(path.join(receipt.evidence, "stdout.log")).text()
      assert.equal(
        stdout.trim().split(/\r?\n/).at(-1),
        mode === "checks" ? "COUNTEREXAMPLE_SURVIVED" : "RELATION_SURVIVED",
      )
      const key = mode === "checks" ? item.id : JSON.stringify(item.relation)
      const before = proof(original, prefix, key)
      const faulty = proof(stdout, prefix, key)
      assert.deepEqual(before.trace.setup, faulty.trace.setup)
      assert.deepEqual(before.trace.operation, faulty.trace.operation)
      assert.deepEqual(before.trace.observe, faulty.trace.observe)
      assert.notEqual(before.outcome, faulty.outcome)
      assert.notDeepEqual(before.trace.after, faulty.trace.after)
      const artifact = path.join(directory, `case-${entries.length + 1}.json`)
      await Bun.write(
        artifact,
        JSON.stringify(
          {
            version: 1,
            case: item.id,
            table: item.table,
            kind: item.kind,
            inputSHA256: input.inputSHA256,
            databaseGroup: input.databaseGroup ?? "all",
            setup: before.trace.setup,
            operation: before.trace.operation,
            observe: before.trace.observe,
            original: { outcome: before.outcome, row: before.trace.after, evidence: coverage.baseline },
            faulty: { outcome: faulty.outcome, row: faulty.trace.after, evidence: item.evidence },
            durableTests: "passed on the proven faulty schema",
            guidance:
              "Replay on a fresh foreign-key-enabled database or isolated savepoint. Preserve these independent parents and exact target row; extra dependents or duplicate keys can mask the target constraint. Author durable assertions in the assigned tests; do not import this external evidence path or evaluator implementation. This is observed diagnostic data, not a replacement for full requirements or independent review.",
          },
          null,
          2,
        ),
      )
      entries.push({
        case: item.id,
        table: item.table,
        kind: item.kind,
        artifact,
        example: {
          databaseGroup: input.databaseGroup ?? "all",
          setup: before.trace.setup,
          operation: before.trace.operation,
          observe: before.trace.observe,
          original: { outcome: before.outcome, row: before.trace.after },
          faulty: { outcome: faulty.outcome, row: faulty.trace.after },
        },
      })
    }
  }
  const index = path.join(directory, "index.json")
  await Bun.write(
    index,
    JSON.stringify(
      {
        inputSHA256: input.inputSHA256,
        entries,
        scope:
          "Complete replayable witnesses for proven survivors only; invalid or unexecuted cases have no proven witness",
      },
      null,
      2,
    ),
  )
  return { index, entries }
}

function proof(stdout: string, prefix: string, key: string) {
  const matches = stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith(prefix))
    .map((line) => JSON.parse(line.slice(prefix.length)) as Proof)
    .filter((row) => row.key === key)
  assert.equal(matches.length, 1, "Expected one actual probe trace for this case")
  const result = matches[0]!
  assert.ok(["rejected", "accepted", "deleted", "nullified"].includes(result.outcome))
  assert.ok(Array.isArray(result.trace.setup) && result.trace.setup.length)
  for (const statement of [...result.trace.setup, result.trace.operation, result.trace.observe]) {
    assert.ok(typeof statement.sql === "string" && statement.sql.length)
    assert.ok(
      Array.isArray(statement.parameters) &&
        statement.parameters.every(
          (value) =>
            value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value)),
        ),
    )
  }
  return result
}
