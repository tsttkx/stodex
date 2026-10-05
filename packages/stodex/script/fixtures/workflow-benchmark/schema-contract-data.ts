import { schemaTables } from "./schema-contract"

// A machine-readable mirror of facts already printed in CONTRACT.md. It contains
// no SQL implementation, test runner, verdict or hidden acceptance assertions.
export const schemaContractData = `
export type ContractRow = Record<string, string | number | null>
export type ContractTable = {
  name: string
  group: string
  columns: string[]
  primary: string[]
  unique: string[][]
  foreign: Array<{ columns: string[]; target: string; targetColumns: string[]; onDelete: string }>
  checks: string[]
  row: ContractRow
  invalid: ContractRow[]
}
export const tables: ContractTable[] = ${JSON.stringify(schemaTables, null, 2)}
`
