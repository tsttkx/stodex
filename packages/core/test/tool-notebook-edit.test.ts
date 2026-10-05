import { expect, test } from "bun:test"
import path from "node:path"
import { Effect, Layer, Schema } from "effect"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { Location } from "../src/location"
import { PermissionV2 } from "../src/permission"
import { AbsolutePath } from "../src/schema"
import { SessionSchema } from "../src/session/schema"
import { ToolOutputStore } from "../src/tool-output-store"
import { NotebookEditTool } from "../src/tool/notebook-edit"
import { ToolRegistry } from "../src/tool/registry"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { settleTool, toolIdentity } from "./lib/tool"

const code = {
  id: "code",
  cell_type: "code",
  metadata: { tags: ["preserved"] },
  source: ["print(1)\n"],
  execution_count: 4,
  outputs: [{ output_type: "stream", name: "stdout", text: "1\n" }],
}
const markdown = {
  id: "markdown",
  cell_type: "markdown",
  metadata: {},
  source: "![image](attachment:test.png)",
  attachments: { "test.png": { "image/png": "AA==" } },
}
const raw = { id: "raw", cell_type: "raw", metadata: { format: "text/latex" }, source: ["raw text"] }

async function edit(
  cells: Record<string, unknown>[],
  input: Omit<typeof NotebookEditTool.Input.Type, "notebook_path">,
  denied: boolean | "declined" | "corrected" = false,
) {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "book.ipynb")
  const original = `\uFEFF${JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: { language_info: { name: "python" } }, cells })}`
  await Bun.write(file, original)
  const requests: PermissionV2.AssertInput[] = []
  const permission = Layer.succeed(
    PermissionV2.Service,
    PermissionV2.Service.of({
      assert: (request) =>
        Effect.sync(() => requests.push(request)).pipe(
          Effect.andThen(
            denied
              ? Effect.fail(
                  denied === "declined"
                    ? new PermissionV2.DeclinedError({})
                    : denied === "corrected"
                      ? new PermissionV2.CorrectedError({ feedback: "Keep this cell unchanged" })
                      : new PermissionV2.BlockedError({ rules: [] }),
                )
              : Effect.void,
          ),
        ),
      ask: () => Effect.die("unused"),
      reply: () => Effect.die("unused"),
      get: () => Effect.die("unused"),
      forSession: () => Effect.die("unused"),
      list: () => Effect.die("unused"),
    }),
  )
  const layer = AppNodeBuilder.build(LayerNode.group([NotebookEditTool.node, ToolRegistry.node]), [
    [Location.node, Layer.succeed(Location.Service, location({ directory: AbsolutePath.make(directory.path) }))],
    [PermissionV2.node, permission],
    [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
  ])
  const settled = await Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      return yield* settleTool(registry, {
        ...toolIdentity,
        sessionID: SessionSchema.ID.make("ses_notebook"),
        call: {
          type: "tool-call",
          name: NotebookEditTool.name,
          id: "edit-cell",
          input: { notebook_path: file, ...input },
        },
      })
    }).pipe(Effect.provide(layer)),
  )
  const bytes = Buffer.from(await Bun.file(file).arrayBuffer())
  expect(bytes.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]))
  expect(requests.map((request) => request.action)).toEqual(["edit"])
  const notebook = JSON.parse(bytes.subarray(3).toString()) as { cells: Record<string, unknown>[] }
  return { settled, notebook, text: bytes.toString(), original }
}

test("NotebookEdit converts markdown to code with valid execution fields", async () => {
  const result = await edit([markdown], { cell_id: "markdown", cell_type: "code", new_source: "print(2)" })
  expect(result.settled.result.type).toBe("text")
  expect(result.notebook.cells).toEqual([
    { id: "markdown", cell_type: "code", metadata: {}, source: "print(2)", execution_count: null, outputs: [] },
  ])
})

test("NotebookEdit converts code to markdown without code-only fields", async () => {
  const result = await edit([code], { cell_id: "code", cell_type: "markdown", new_source: "# Heading" })
  expect(result.settled.result.type).toBe("text")
  expect(result.notebook.cells).toEqual([
    { id: "code", cell_type: "markdown", metadata: code.metadata, source: "# Heading" },
  ])
})

test("NotebookEdit preserves raw cells while editing another cell", async () => {
  const result = await edit([raw, code], { cell_id: "code", new_source: "print(2)" })
  expect(result.settled.result.type).toBe("text")
  expect(result.notebook.cells[0]).toEqual(raw)
  expect(result.notebook.cells[1]).toEqual({ ...code, source: "print(2)", execution_count: null, outputs: [] })
})

test("NotebookEdit inserts at the start and after a selected cell with distinct valid IDs", async () => {
  for (const cell_id of [undefined, "code"]) {
    const result = await edit([code, markdown], {
      cell_id,
      edit_mode: "insert",
      cell_type: "markdown",
      new_source: "new text",
    })
    const output = Schema.decodeUnknownSync(NotebookEditTool.Output)(result.settled.output?.structured)
    const index = cell_id === undefined ? 0 : 1
    expect(output.cell_id).toMatch(/^[A-Za-z0-9_-]{1,64}$/)
    expect(result.notebook.cells[index]).toEqual({
      id: output.cell_id,
      cell_type: "markdown",
      metadata: {},
      source: "new text",
    })
    expect(result.notebook.cells.filter((_, at) => at !== index)).toEqual([code, markdown])
  }
})

test("NotebookEdit replaces and deletes raw cells while preserving neighboring cells", async () => {
  const replacement = await edit([raw, markdown], { cell_id: "raw", new_source: "updated raw text" })
  expect(Schema.decodeUnknownSync(NotebookEditTool.Output)(replacement.settled.output?.structured).cell_type).toBe(
    "raw",
  )
  expect(replacement.notebook.cells).toEqual([{ ...raw, source: "updated raw text" }, markdown])
  const deletion = await edit([raw, markdown], {
    cell_id: "raw",
    edit_mode: "delete",
    cell_type: "code",
    new_source: "",
  })
  expect(Schema.decodeUnknownSync(NotebookEditTool.Output)(deletion.settled.output?.structured).cell_type).toBe("raw")
  expect(deletion.notebook.cells).toEqual([markdown])
})

test("NotebookEdit preserves markdown attachments and supports legacy numeric cell references", async () => {
  const result = await edit([markdown, code], {
    cell_id: "cell-0",
    new_source: "Updated ![image](attachment:test.png)",
  })
  expect(result.settled.result.type).toBe("text")
  expect(result.notebook.cells).toEqual([{ ...markdown, source: "Updated ![image](attachment:test.png)" }, code])
})

test("NotebookEdit keeps the original bytes when permission is denied or the cell is missing", async () => {
  for (const denied of [true, false]) {
    const result = await edit([code], { cell_id: denied ? "code" : "missing", new_source: "overwrite" }, denied)
    expect(result.settled.result.type).toBe("error")
    expect(result.text).toBe(result.original)
  }
})

test.each([true, "declined", "corrected"] as const)(
  "NotebookEdit preserves permission rejection identity: %s",
  async (denied) => {
    const result = await edit([code], { cell_id: "code", new_source: "overwrite" }, denied)
    expect(result.settled.output?.structured).toMatchObject({
      kind: "permission_denied",
      source: denied === true ? "policy" : "user",
    })
    if (denied === "corrected")
      expect(result.settled.result).toMatchObject({
        type: "error",
        value: expect.stringContaining("Keep this cell unchanged"),
      })
    expect(result.text).toBe(result.original)
  },
)
