import { describe, expect, test } from "bun:test"
import fs from "fs"
import path from "path"
import {
  captureOutputSnapshot,
  expandOutputs,
  outputsOverlap,
  restoreOutputSnapshot,
  verifyDeclaredOutputs,
} from "../../src/tool/coordinator-workspace"
import { createCoordinatorExecution } from "../../src/tool/coordinator-state"
import { tmpdir } from "../fixture/fixture"

function write(root: string, rel: string, content: string) {
  const target = path.join(root, rel)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
}

function read(root: string, rel: string) {
  const target = path.join(root, rel)
  return fs.existsSync(target) ? fs.readFileSync(target, "utf-8") : undefined
}

async function setup() {
  const directory = await tmpdir()
  const execution = createCoordinatorExecution({
    project_directory: directory.path,
    session_id: "ws-session",
    mode: "ensure",
  })
  return { directory, execution, worktree: directory.path }
}

describe("coordinator direct workspace", () => {
  test("rolls back to pre-dispatch state: restores modified, deletes newly created", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "ws-rollback",
      mode: "ensure",
    })
    const worktree = directory.path
    write(worktree, "pkg/existing.py", "original")

    const outputs = ["pkg/existing.py", "pkg/created.py"]
    captureOutputSnapshot({ execution, worktree, task_id: "t-001", attempt: "attempt-001", outputs })

    // worker 干活：改了已有文件、又新建了一个
    write(worktree, "pkg/existing.py", "worker rewrote this")
    write(worktree, "pkg/created.py", "brand new")
    expect(read(worktree, "pkg/existing.py")).toBe("worker rewrote this")

    const result = restoreOutputSnapshot({ execution, worktree, task_id: "t-001", attempt: "attempt-001" })
    expect(result).toEqual({ restored: 1, removed: 1 })
    expect(read(worktree, "pkg/existing.py")).toBe("original")
    expect(read(worktree, "pkg/created.py")).toBeUndefined()
  })

  test("directory-prefix outputs snapshot existing files and sweep newly added ones on rollback", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "ws-prefix",
      mode: "ensure",
    })
    const worktree = directory.path
    write(worktree, "reports/old.md", "kept")

    captureOutputSnapshot({ execution, worktree, task_id: "t-002", attempt: "attempt-001", outputs: ["reports/"] })
    write(worktree, "reports/old.md", "changed")
    write(worktree, "reports/new-a.md", "a")
    write(worktree, "reports/nested/new-b.md", "b")

    const result = restoreOutputSnapshot({ execution, worktree, task_id: "t-002", attempt: "attempt-001" })
    expect(read(worktree, "reports/old.md")).toBe("kept")
    expect(read(worktree, "reports/new-a.md")).toBeUndefined()
    expect(read(worktree, "reports/nested/new-b.md")).toBeUndefined()
    expect(result?.removed).toBe(2)
  })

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

  test("refuses to snapshot outside the project or inside .stodex", async () => {
    const { directory, execution, worktree } = await setup()
    await using _ = directory
    expect(() =>
      captureOutputSnapshot({
        execution,
        worktree,
        task_id: "t-003",
        attempt: "attempt-001",
        outputs: ["../escape.py"],
      }),
    ).toThrow("escaped the project")
    expect(() =>
      captureOutputSnapshot({
        execution,
        worktree,
        task_id: "t-003",
        attempt: "attempt-001",
        outputs: [".stodex/executions/x.json"],
      }),
    ).toThrow("may not point inside .stodex")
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

  test("expandOutputs resolves prefixes to concrete files and keeps the prefix for sweeping", async () => {
    await using directory = await tmpdir()
    const worktree = directory.path
    write(worktree, "src/a.py", "1")
    write(worktree, "src/deep/b.py", "2")
    const expanded = expandOutputs(worktree, ["src/", "docs/readme.md"])
    expect(expanded.files).toEqual(["docs/readme.md", "src/a.py", "src/deep/b.py"])
    expect(expanded.prefixes).toEqual(["src"])
  })
})
