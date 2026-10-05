export * as NotebookEditTool from "./notebook-edit"

import { ToolFailure } from "@opencode-ai/llm"
import { Effect, Layer, Schema } from "effect"
import { FileMutation } from "../file-mutation"
import { LocationMutation } from "../location-mutation"
import { PermissionV2 } from "../permission"
import { FSUtil } from "../fs-util"
import { makeLocationNode } from "../effect/app-node"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "NotebookEdit"
export const Input = Schema.Struct({
  notebook_path: Schema.String,
  cell_id: Schema.String.pipe(Schema.optional),
  new_source: Schema.String,
  cell_type: Schema.Literals(["code", "markdown"]).pipe(Schema.optional),
  edit_mode: Schema.Literals(["replace", "insert", "delete"]).pipe(Schema.optional),
})
export const Output = Schema.Struct({
  new_source: Schema.String,
  cell_id: Schema.String.pipe(Schema.optional),
  cell_type: Schema.Literals(["code", "markdown", "raw"]),
  language: Schema.String,
  edit_mode: Schema.String,
  error: Schema.String.pipe(Schema.optional),
  notebook_path: Schema.String,
  original_file: Schema.String,
  updated_file: Schema.String,
})
export type Output = typeof Output.Type

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const mutation = yield* LocationMutation.Service
    const files = yield* FileMutation.Service
    const fs = yield* FSUtil.Service
    const permission = yield* PermissionV2.Service
    yield* tools.register({
      [name]: Tool.withPermission(Tool.make({
        description: "Edit Jupyter notebook cells (.ipynb) by replacing, inserting, or deleting cells.",
        searchHint: "edit Jupyter notebook cells",
        shouldDefer: true,
        input: Input,
        output: Output,
        toModelOutput: ({ output }) => [{ type: "text", text: output.error ?? `${output.edit_mode} cell ${output.cell_id ?? ""} in ${output.notebook_path}` }],
        execute: (input, context) =>
          Effect.gen(function* () {
            const mode = input.edit_mode ?? "replace"
            if (!input.notebook_path.toLowerCase().endsWith(".ipynb")) return yield* new ToolFailure({ message: "File must be a Jupyter notebook (.ipynb file)." })
            if (mode === "insert" && input.cell_type === undefined) return yield* new ToolFailure({ message: "Cell type is required when using edit_mode=insert." })
            if (mode !== "insert" && input.cell_id === undefined) return yield* new ToolFailure({ message: "Cell ID must be specified when not inserting a new cell." })
            const target = yield* mutation.resolve({ path: input.notebook_path, kind: "file" }).pipe(Effect.mapError((error) => new ToolFailure({ message: String(error) })))
            if (target.externalDirectory) yield* permission.assert({ ...LocationMutation.externalDirectoryPermission(target.externalDirectory), sessionID: context.sessionID, agent: context.agent, source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID } }).pipe(Effect.mapError((error) => Tool.executionFailure(error, `Unable to edit ${input.notebook_path}`)))
            yield* permission.assert({ action: "edit", resources: [target.resource], save: ["*"], sessionID: context.sessionID, agent: context.agent, source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID } }).pipe(Effect.mapError((error) => Tool.executionFailure(error, `Unable to edit ${input.notebook_path}`)))
            const originalBytes = yield* fs.readFile(target.canonical).pipe(Effect.mapError(() => new ToolFailure({ message: "Notebook file does not exist." })))
            const hadBom = originalBytes[0] === 0xef && originalBytes[1] === 0xbb && originalBytes[2] === 0xbf
            const original = new TextDecoder().decode(hadBom ? originalBytes.slice(3) : originalBytes)
            const parsed = parseNotebook(original)
            if (!parsed) return yield* new ToolFailure({ message: "Notebook is not valid JSON." })
            const requestedID = input.cell_id
            let index = requestedID === undefined ? 0 : parsed.cells.findIndex((cell) => cell.id === requestedID)
            if (requestedID !== undefined && index < 0) {
              const numeric = parseCellIndex(requestedID)
              if (numeric === undefined || !parsed.cells[numeric]) return yield* new ToolFailure({ message: `Cell with ID "${requestedID}" not found in notebook.` })
              index = numeric
            }
            if (mode === "insert" && requestedID !== undefined) index += 1
            let effectiveMode = mode
            let cellType = input.cell_type
            if (effectiveMode === "replace" && index === parsed.cells.length) { effectiveMode = "insert"; cellType ??= "code" }
            const targetCellType = parsed.cells[index]?.cell_type ?? cellType ?? "code"
            let newCellID: string | undefined
            if (effectiveMode === "insert" && (parsed.nbformat > 4 || (parsed.nbformat === 4 && parsed.nbformat_minor >= 5)))
              newCellID = crypto.randomUUID().replaceAll("-", "").slice(0, 13)
            if (effectiveMode === "delete") parsed.cells.splice(index, 1)
            else if (effectiveMode === "insert") parsed.cells.splice(index, 0, cellType === "markdown" ? { cell_type: "markdown", id: newCellID, source: input.new_source, metadata: {} } : { cell_type: "code", id: newCellID, source: input.new_source, metadata: {}, execution_count: null, outputs: [] } as typeof parsed.cells[number])
            else {
              const cell = parsed.cells[index]
              if (!cell) return yield* new ToolFailure({ message: `Cell with ID "${requestedID}" not found in notebook.` })
              cell.source = input.new_source
              if (cellType !== undefined) cell.cell_type = cellType
              if (cell.cell_type === "code") {
                cell.execution_count = null
                cell.outputs = []
                delete cell.attachments
              }
              if (cell.cell_type !== "code") {
                delete cell.execution_count
                delete cell.outputs
              }
            }
            const updated = JSON.stringify(parsed, null, 1)
            const encoded = new TextEncoder().encode(`${hadBom ? "\uFEFF" : ""}${updated}`)
            yield* files.writeIfUnchanged({ target, expected: originalBytes, content: encoded }).pipe(Effect.mapError((error) => new ToolFailure({ message: String(error) })))
            const language = typeof parsed.metadata === "object" && parsed.metadata !== null && "language_info" in parsed.metadata && typeof parsed.metadata.language_info === "object" && parsed.metadata.language_info !== null && "name" in parsed.metadata.language_info && typeof parsed.metadata.language_info.name === "string" ? parsed.metadata.language_info.name : "python"
            return { new_source: input.new_source, cell_id: newCellID ?? requestedID, cell_type: effectiveMode === "delete" ? targetCellType : cellType ?? targetCellType, language, edit_mode: effectiveMode, notebook_path: target.canonical, original_file: original, updated_file: updated }
          }).pipe(Effect.mapError((error) => Tool.executionFailure(error, `Unable to edit ${input.notebook_path}`))),
      }), "edit"),
    }).pipe(Effect.orDie)
  }),
)

type NotebookCell = {
  cell_type: "code" | "markdown" | "raw"
  source: string | readonly string[]
  id?: string
  metadata: unknown
  [key: string]: unknown
}

type Notebook = {
  cells: NotebookCell[]
  metadata: unknown
  nbformat: number
  nbformat_minor: number
  [key: string]: unknown
}

function parseNotebook(content: string): Notebook | undefined {
  try {
    const value: unknown = JSON.parse(content)
    if (typeof value !== "object" || value === null || !Array.isArray((value as { cells?: unknown }).cells)) return undefined
    const cells = (value as { cells: unknown[] }).cells
    if (!cells.every((cell) => typeof cell === "object" && cell !== null && ((cell as { cell_type?: unknown }).cell_type === "code" || (cell as { cell_type?: unknown }).cell_type === "markdown" || (cell as { cell_type?: unknown }).cell_type === "raw"))) return undefined
    return value as Notebook
  }
  catch { return undefined }
}

function parseCellIndex(value: string) {
  const match = /^cell-(\d+)$/.exec(value)
  return match ? Number(match[1]) : undefined
}

export const node = makeLocationNode({ name: "tool/notebook-edit", layer, deps: [ToolRegistry.node, LocationMutation.node, FileMutation.node, FSUtil.node, PermissionV2.node] })
