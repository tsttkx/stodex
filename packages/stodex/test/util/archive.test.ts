import { describe, expect, test } from "bun:test"
import path from "node:path"
import { Archive } from "@/util/archive"
import { tmpdir } from "../fixture/fixture"

// A ZIP containing hello.txt with the text "archive fixture".
const zip = Buffer.from(
  "UEsDBBQAAAAAACJMMV0tIrUdDwAAAA8AAAAJAAAAaGVsbG8udHh0YXJjaGl2ZSBmaXh0dXJlUEsBAhQAFAAAAAAAIkwxXS0itR0PAAAADwAAAAkAAAAAAAAAAAAAAIABAAAAAGhlbGxvLnR4dFBLBQYAAAAAAQABADcAAAA2AAAAAAA=",
  "base64",
)

describe("Archive.extractZip", () => {
  for (const [source, destination] of [
    ["archive.zip", "output"],
    ["owner's archive.zip", "owner's output"],
    ["archive[1].zip", "output[1]"],
  ]) {
    test(`extracts literal paths: ${source}`, async () => {
      await using tmp = await tmpdir()
      await Bun.write(path.join(tmp.path, source), zip)
      await Archive.extractZip(path.join(tmp.path, source), path.join(tmp.path, destination))
      expect(await Bun.file(path.join(tmp.path, destination, "hello.txt")).text()).toBe("archive fixture")
    }, 15000)
  }
})
