import { expect, test } from "bun:test"
import { applyPatch } from "diff"
import { FilePresentation } from "../src/tool/file-presentation"

test.each([
  ["ampersand token", "&\n", "<<:AMPERSAND_TOKEN:>>\n"],
  ["dollar token", "$\n", "<<:DOLLAR_TOKEN:>>\n"],
  ["mixed literal tokens", "before\n", "<<:AMPERSAND_TOKEN:>> & <<:DOLLAR_TOKEN:>> $\n"],
  ["replacement directives", "$& $$ $` $' $1\n", "$1 $' $` $$ $&\n"],
  ["unicode and CRLF", "中文 &\r\n", "中文 $\r\n"],
  ["empty file", "", "& $\n"],
] as const)("display patches preserve literal content: %s", (_name, source, destination) => {
  const hunks = FilePresentation.getPatchFromContents("example.txt", source, destination)
  expect(hunks.length).toBeGreaterThan(0)
  expect(
    applyPatch(source, {
      oldFileName: "example.txt",
      newFileName: "example.txt",
      oldHeader: undefined,
      newHeader: undefined,
      hunks,
    }),
  ).toBe(destination)
})

test("display patches retain leading-tab presentation and unchanged content", () => {
  expect(FilePresentation.getPatchFromContents("example.txt", "unchanged & $", "unchanged & $")).toEqual([])
  const hunks = FilePresentation.getPatchFromContents("example.txt", "\tbefore\n", "\tafter\n")
  expect(hunks[0]?.lines).toEqual(["-  before", "+  after"])
})
