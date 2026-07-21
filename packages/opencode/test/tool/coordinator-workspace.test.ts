import { describe, expect, test } from "bun:test"
import fs from "fs"
import path from "path"
import { expandOutputs, outputsOverlap, verifyDeclaredOutputs } from "../../src/tool/coordinator-workspace"
import { tmpdir } from "../fixture/fixture"

function write(root: string, rel: string, content: string) {
  const target = path.join(root, rel)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
}

describe("coordinator direct workspace (outputs contract)", () => {
  test("verifyDeclaredOutputs is the completion gate: reports exactly what is missing", async () => {
    await using directory = await tmpdir()
    const worktree = directory.path
    write(worktree, "pkg/present.py", "x")
    write(worktree, "reports/r.md", "y")

    expect(verifyDeclaredOutputs(worktree, ["pkg/present.py", "reports/"])).toEqual({ ok: true })
    expect(verifyDeclaredOutputs(worktree, ["pkg/present.py", "pkg/absent.py"])).toEqual({
      ok: false,
      missing: ["pkg/absent.py"],
    })
    // 空目录不算产出
    fs.mkdirSync(path.join(worktree, "empty"), { recursive: true })
    expect(verifyDeclaredOutputs(worktree, ["empty/"])).toEqual({ ok: false, missing: ["empty/"] })
    // 空声明 = 明确不产出项目文件，恒过闸
    expect(verifyDeclaredOutputs(worktree, [])).toEqual({ ok: true })
  })

  test("expandOutputs refuses paths outside the project or inside .stodex", async () => {
    await using directory = await tmpdir()
    const worktree = directory.path
    expect(() => expandOutputs(worktree, ["../escape.py"])).toThrow("escaped the project")
    expect(() => expandOutputs(worktree, [".stodex/executions/x.json"])).toThrow("may not point inside .stodex")
  })

  test("expandOutputs resolves prefixes to concrete files", async () => {
    await using directory = await tmpdir()
    const worktree = directory.path
    write(worktree, "src/a.py", "1")
    write(worktree, "src/deep/b.py", "2")
    expect(expandOutputs(worktree, ["src/", "docs/readme.md"])).toEqual(["docs/readme.md", "src/a.py", "src/deep/b.py"])
  })

  test("detects file-level overlap between concurrent tasks, including directory prefixes", () => {
    expect(outputsOverlap(["a/x.py"], ["a/y.py"])).toEqual([])
    expect(outputsOverlap(["a/x.py", "b/y.py"], ["b/y.py"])).toEqual(["b/y.py"])
    // 目录前缀覆盖其下的具体文件
    expect(outputsOverlap(["reports/"], ["reports/r.md"])).toEqual(["reports/r.md"])
    expect(outputsOverlap(["pkg/mod.py"], ["pkg/"])).toEqual(["pkg/mod.py"])
    // 前缀相邻但不包含，不算冲突
    expect(outputsOverlap(["reports/"], ["reports-old/r.md"])).toEqual([])
  })
})
