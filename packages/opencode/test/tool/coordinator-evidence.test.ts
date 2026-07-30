import { describe, expect, test } from "bun:test"
import fs from "fs"
import path from "path"
import { tmpdir } from "../fixture/fixture"
import {
  harvestToolExecutions,
  hasSuccessfulExecution,
  commandMatchesVerifier,
  persistToolExecutions,
  readToolExecutions,
  unexpectedProjectWrites,
  verificationCoversOutputs,
  SHELL_TOOLS,
  WEB_TOOLS,
} from "../../src/tool/coordinator-evidence"

function shellPart(command: string, exit: number, output = "", time = { start: 1_000, end: 2_000 }) {
  return {
    type: "tool",
    tool: "bash",
    state: { status: "completed", input: { command }, output, metadata: { exit }, time },
  }
}

describe("coordinator evidence harvesting", () => {
  test("提取命令原文与退出码，失败的调用不算成功", () => {
    const executions = harvestToolExecutions([
      shellPart("bun test", 0, "12 pass"),
      shellPart("bun typecheck", 1, "error TS2345"),
      { type: "text", tool: undefined } as never,
      {
        type: "tool",
        tool: "bash",
        state: { status: "error", input: { command: "boom" }, error: "spawn failed", time: { start: 1, end: 2 } },
      },
    ])
    expect(executions).toHaveLength(3)
    expect(executions[0]).toMatchObject({ tool: "bash", command: "bun test", exitCode: 0, ok: true })
    // 退出码非 0 → 不算成功，哪怕工具调用本身"完成"了
    expect(executions[1]).toMatchObject({ command: "bun typecheck", exitCode: 1, ok: false })
    expect(executions[2]).toMatchObject({ ok: false })
  })

  test("按工具种类判定是否有成功调用（各 mode 认的工具不同）", () => {
    const shell = harvestToolExecutions([shellPart("pytest", 0)])
    expect(hasSuccessfulExecution(shell, SHELL_TOOLS)).toBe(true)
    expect(hasSuccessfulExecution(shell, WEB_TOOLS)).toBe(false)

    // 工具名必须是注册的真实 ID（webfetch/websearch）——回归锁：曾写成 "fetch" 导致事实核查门禁永远不过
    const web = harvestToolExecutions([
      {
        type: "tool",
        tool: "webfetch",
        state: {
          status: "completed",
          input: { url: "https://example.com/api" },
          output: "…",
          metadata: {},
          time: { start: 1, end: 2 },
        },
      },
    ])
    expect(hasSuccessfulExecution(web, WEB_TOOLS)).toBe(true)
    expect(web[0]).toMatchObject({ target: "https://example.com/api", ok: true })
  })

  test("命令直接指向产物即算覆盖（判据①，支持基名匹配）", async () => {
    await using dir = await tmpdir()
    const executions = harvestToolExecutions([shellPart("pytest tests/test_csv.py -q", 0, "3 passed")])
    expect(
      verificationCoversOutputs(executions, { worktree: dir.path, outputs: ["tests/test_csv.py"] }),
    ).toMatchObject({ ok: true, via: "command_references_output" })
  })

  test("声明的验证器算覆盖——修掉 bun test 不打印文件名反被误拒（假阴性）", async () => {
    await using dir = await tmpdir()
    // bun test 通过时输出里没有产物文件名，纯文本匹配会误判"未覆盖"
    const executions = harvestToolExecutions([shellPart("bun test", 0, "12 pass 0 fail")])
    expect(
      verificationCoversOutputs(executions, { worktree: dir.path, outputs: ["src/mod.ts"] }),
    ).toMatchObject({ ok: false })
    expect(
      verificationCoversOutputs(executions, {
        worktree: dir.path,
        outputs: ["src/mod.ts"],
        verifiers: ["bun test"],
      }),
    ).toMatchObject({ ok: true, via: "declared_verifier" })
  })

  test("验证器按有效 token 前缀匹配，拒绝 echo 冒充并接受常见 runner", async () => {
    await using dir = await tmpdir()
    expect(commandMatchesVerifier("echo pytest", "pytest")).toBe(false)
    expect(commandMatchesVerifier("pytest -q", "pytest")).toBe(true)
    expect(commandMatchesVerifier("python -m pytest -q", "pytest")).toBe(true)
    expect(commandMatchesVerifier("npx vitest run", "vitest")).toBe(true)
    expect(commandMatchesVerifier("cmd /c pytest -q", "pytest")).toBe(true)
    expect(
      verificationCoversOutputs(harvestToolExecutions([shellPart("echo pytest", 0)]), {
        worktree: dir.path,
        outputs: ["src/mod.py"],
        verifiers: ["pytest"],
      }),
    ).toMatchObject({ ok: false })
    expect(
      verificationCoversOutputs(harvestToolExecutions([shellPart("python src/mod.py", 0)]), {
        worktree: dir.path,
        outputs: ["src/mod.py"],
        verifiers: ["pytest"],
      }),
    ).toMatchObject({ ok: true, via: "command_references_output" })
  })

  test("记录项目内写路径并拦截 workdir 外的重复产物", async () => {
    await using dir = await tmpdir()
    const expected = path.join(dir.path, "pygame-engine", "engine", "ecs", "archetype.py")
    const sidecar = path.join(dir.path, "pygame-engine", "requirements.txt")
    const duplicate = path.join(dir.path, "engine", "ecs", "archetype.py")
    fs.mkdirSync(path.dirname(expected), { recursive: true })
    fs.mkdirSync(path.dirname(duplicate), { recursive: true })
    fs.writeFileSync(expected, "expected", "utf-8")
    fs.writeFileSync(sidecar, "dependency", "utf-8")
    fs.writeFileSync(duplicate, "duplicate", "utf-8")
    const executions = harvestToolExecutions(
      [
        {
          type: "tool",
          tool: "write",
          state: {
            status: "completed",
            input: { filePath: sidecar },
            output: "ok",
            metadata: {},
            time: { start: 3, end: 4 },
          },
        },
        {
          type: "tool",
          tool: "write",
          state: {
            status: "completed",
            input: { filePath: expected },
            output: "ok",
            metadata: {},
            time: { start: 1, end: 2 },
          },
        },
        {
          type: "tool",
          tool: "write",
          state: {
            status: "completed",
            input: { filePath: duplicate },
            output: "ok",
            metadata: {},
            time: { start: 5, end: 6 },
          },
        },
      ],
      { projectDirectory: dir.path, defaultWorkdir: path.join(dir.path, "pygame-engine") },
    )
    expect(executions.flatMap((execution) => execution.writes ?? [])).toEqual([
      "pygame-engine/requirements.txt",
      "pygame-engine/engine/ecs/archetype.py",
      "engine/ecs/archetype.py",
    ])
    expect(
      unexpectedProjectWrites(executions, {
        projectDirectory: dir.path,
        workdir: "pygame-engine",
        priorWrites: ["pygame-engine/requirements.txt"],
      }),
    ).toEqual({ ok: false, unexpected: ["engine/ecs/archetype.py"] })
  })

  test("证据按 job 隔离并严格核对 dispatch 身份", async () => {
    await using dir = await tmpdir()
    const identity = {
      executionID: "exe-1",
      dispatchKey: "exe-1/t-001#2",
      jobID: "job-2",
      specHash: "spec-2",
    }
    persistToolExecutions({
      executionDir: dir.path,
      taskID: "t-001",
      role: "worker",
      executionID: identity.executionID,
      dispatchKey: identity.dispatchKey,
      jobID: identity.jobID,
      sessionID: identity.jobID,
      specHash: identity.specHash,
      workdir: ".",
      executions: harvestToolExecutions([shellPart("pytest -q", 0)]),
    })
    expect(readToolExecutions(dir.path, "t-001", "worker", identity)).toHaveLength(1)
    expect(readToolExecutions(dir.path, "t-001", "worker", { ...identity, dispatchKey: "exe-1/t-001#1" })).toEqual(
      [],
    )
    expect(readToolExecutions(dir.path, "t-001", "worker", { ...identity, jobID: "job-1" })).toEqual([])
  })

  test("产物写完之后跑过东西即算覆盖（判据④，比对时间戳而非文本）", async () => {
    await using dir = await tmpdir()
    fs.mkdirSync(path.join(dir.path, "src"), { recursive: true })
    fs.writeFileSync(path.join(dir.path, "src", "mod.ts"), "export const a = 1\n", "utf-8")
    const mtime = fs.statSync(path.join(dir.path, "src", "mod.ts")).mtimeMs

    // 执行发生在产物修改之后：覆盖成立，即便命令没提到文件名
    const after = harvestToolExecutions([shellPart("make verify", 0, "ok", { start: mtime, end: mtime + 5_000 })])
    expect(verificationCoversOutputs(after, { worktree: dir.path, outputs: ["src/mod.ts"] })).toMatchObject({
      ok: true,
      via: "ran_after_outputs_changed",
    })
    expect(
      verificationCoversOutputs(after, {
        worktree: dir.path,
        outputs: ["src/mod.ts"],
        verifiers: ["pytest"],
      }),
    ).toMatchObject({ ok: true, via: "ran_after_outputs_changed" })

    // 执行发生在产物修改之前：不算覆盖（验证的是旧版本）
    const before = harvestToolExecutions([
      shellPart("make verify", 0, "ok", { start: mtime - 20_000, end: mtime - 10_000 }),
    ])
    expect(verificationCoversOutputs(before, { worktree: dir.path, outputs: ["src/mod.ts"] })).toMatchObject({
      ok: false,
    })
  })

  test("没有任何成功执行 → 不覆盖；失败的命令不能顶数", async () => {
    await using dir = await tmpdir()
    const executions = harvestToolExecutions([shellPart("pytest src/mod.py", 1, "1 failed")])
    expect(verificationCoversOutputs(executions, { worktree: dir.path, outputs: ["src/mod.py"] })).toMatchObject({
      ok: false,
      reason: "没有任何成功的命令执行记录",
    })
  })

  test("outputs 为空的任务：有成功执行即可（不产出项目文件≠不需要执行验证）", async () => {
    await using dir = await tmpdir()
    const executions = harvestToolExecutions([shellPart("curl -sf https://healthz", 0, "ok")])
    expect(
      verificationCoversOutputs(executions, { worktree: dir.path, outputs: [], verifiers: ["pytest"] }),
    ).toMatchObject({ ok: true, via: "successful_execution" })
  })
})
