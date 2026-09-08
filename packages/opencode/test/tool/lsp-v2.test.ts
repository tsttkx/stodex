import { describe, expect, test } from "bun:test"
import type { Hover, Location, SymbolInformation } from "vscode-languageserver-types"
import {
  formatDocumentSymbolResult,
  formatFindReferencesResult,
  formatGoToDefinitionResult,
  formatHoverResult,
  formatWorkspaceSymbolResult,
} from "@/tool/lsp-formatters"

const location = (uri: string, line: number, character = 0): Location => ({
  uri,
  range: {
    start: { line, character },
    end: { line, character: character + 1 },
  },
})

describe("Claude LSP result formatting", () => {
  test("formats definitions with relative paths and one-based positions", () => {
    expect(formatGoToDefinitionResult(location("file:///workspace/src/a.ts", 4), "/workspace")).toBe(
      "Defined in src/a.ts:5:1",
    )
  })

  test("groups references by file", () => {
    expect(
      formatFindReferencesResult(
        [location("file:///workspace/a.ts", 0), location("file:///workspace/a.ts", 2)],
        "/workspace",
      ),
    ).toContain("Found 2 references across 1 files:")
  })

  test("renders hover markdown content", () => {
    const hover: Hover = { contents: { kind: "markdown", value: "**string**" } }
    expect(formatHoverResult(hover)).toBe("**string**")
  })

  test("renders document and workspace symbols", () => {
    expect(
      formatDocumentSymbolResult(
        [
          {
            name: "run",
            kind: 12,
            range: location("file:///workspace/a.ts", 1).range,
            selectionRange: location("file:///workspace/a.ts", 1).range,
          },
        ],
        "/workspace",
      ),
    ).toContain("run (Function) - Line 2")

    const symbol: SymbolInformation = {
      name: "run",
      kind: 12,
      location: location("file:///workspace/a.ts", 1),
    }
    expect(formatWorkspaceSymbolResult([symbol], "/workspace")).toContain("run (Function)")
  })
})
