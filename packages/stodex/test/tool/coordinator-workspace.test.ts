import { describe, expect, test } from "bun:test"
import fs from "fs"
import path from "path"
import {
  captureOutputBaseline,
  expandOutputs,
  outputsChangedSinceBaseline,
  outputsOverlap,
  verifyDeclaredOutputs,
} from "../../src/tool/coordinator-workspace"
import { tmpdir } from "../fixture/fixture"

function write(root: string, rel: string, content: string) {
  const target = path.join(root, rel)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
}

describe("coordinator output baseline (真的产出了吗)", () => {
  test("bounded context expansion leaves output validation and full artifact expansion intact", async () => {
    await using directory = await tmpdir()
    for (let i = 0; i < 40; i++) write(directory.path, `app/file-${i}.ts`, "x")
    const declarations = ["missing.ts", "app/", "app/*.ts"]
    expect(expandOutputs(directory.path, declarations, { limit: 5, existingOnly: true })).toHaveLength(5)
    expect(expandOutputs(directory.path, declarations, { limit: 0 })).toEqual([])
    expect(expandOutputs(directory.path, declarations)).toHaveLength(41)
    expect(verifyDeclaredOutputs(directory.path, declarations)).toEqual({ ok: false, missing: ["missing.ts"] })
    expect(Object.keys(captureOutputBaseline(directory.path, declarations))).toHaveLength(40)
    expect(() => expandOutputs(directory.path, ["../outside"], { limit: 5, existingOnly: true })).toThrow("escaped")
    expect(() => expandOutputs(directory.path, [".stodex/"], { limit: 5, existingOnly: true })).toThrow(".stodex")
  })
  test("产物原封不动 → 判定未变更；只查存在性分不清这种情况", async () => {
    await using directory = await tmpdir()
    const worktree = directory.path
    write(worktree, "pkg/mod.py", "def f(): return 1")
    const baseline = captureOutputBaseline(worktree, ["pkg/mod.py"])
    expect(Object.keys(baseline)).toEqual(["pkg/mod.py"])

    // 文件存在 → 旧闸门放行；但内容与派发前逐字节一致 → 本轮其实什么都没干
    expect(verifyDeclaredOutputs(worktree, ["pkg/mod.py"])).toEqual({ ok: true })
    expect(outputsChangedSinceBaseline(worktree, ["pkg/mod.py"], baseline)).toEqual({
      changed: false,
      unchanged: ["pkg/mod.py"],
    })
  })

  test("内容改变或新增文件 → 判定已变更", async () => {
    await using directory = await tmpdir()
    const worktree = directory.path
    write(worktree, "pkg/mod.py", "def f(): return 1")
    const baseline = captureOutputBaseline(worktree, ["pkg/mod.py", "pkg/new.py"])

    write(worktree, "pkg/mod.py", "def f(): return 2")
    expect(outputsChangedSinceBaseline(worktree, ["pkg/mod.py"], baseline)).toEqual({ changed: true })

    // 派发前不存在、完成时出现 = 新增
    const fresh = captureOutputBaseline(worktree, ["pkg/new.py"])
    expect(fresh).toEqual({})
    write(worktree, "pkg/new.py", "x")
    expect(outputsChangedSinceBaseline(worktree, ["pkg/new.py"], fresh)).toEqual({ changed: true })
  })

  test("目录前缀产物：新增文件算变更", async () => {
    await using directory = await tmpdir()
    const worktree = directory.path
    write(worktree, "reports/a.md", "a")
    const baseline = captureOutputBaseline(worktree, ["reports/"])
    expect(outputsChangedSinceBaseline(worktree, ["reports/"], baseline)).toEqual({
      changed: false,
      unchanged: ["reports/a.md"],
    })
    write(worktree, "reports/b.md", "b")
    expect(outputsChangedSinceBaseline(worktree, ["reports/"], baseline)).toEqual({ changed: true })
  })

  test("无基线（老实例/迁移）不判死", async () => {
    await using directory = await tmpdir()
    write(directory.path, "pkg/mod.py", "x")
    expect(outputsChangedSinceBaseline(directory.path, ["pkg/mod.py"], undefined)).toEqual({ changed: true })
  })
})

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
