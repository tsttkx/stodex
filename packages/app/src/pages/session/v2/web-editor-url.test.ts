import { expect, test } from "bun:test"
import { webEditorUrl } from "./web-editor-url"

test("VS Code targets the current workspace and escapes file names as paths", () => {
  expect(webEditorUrl("D:\\ts4", "src/index.ts")).toBe("vscode://file/D:/ts4/src/index.ts")
  expect(webEditorUrl("D:\\ts4", "C:\\Other\\a.ts")).toBe("vscode://file/C:/Other/a.ts")
  expect(webEditorUrl("/repo", "src/a #1?.ts")).toBe("vscode://file/repo/src/a%20%231%3F.ts")
  expect(webEditorUrl("D:/ts4", "src/../中文.ts")).toBe("vscode://file/D:/ts4/%E4%B8%AD%E6%96%87.ts")
})
