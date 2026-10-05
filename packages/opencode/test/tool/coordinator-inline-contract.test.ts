import { describe, expect, test } from "bun:test"
import { buildTaskContextCapsule, readTaskContextCapsule } from "../../src/tool/coordinator-context"
import { createCoordinatorExecution, readTaskRuntime, taskSpecHash, writeTaskGraph, type TaskGraphTask } from "../../src/tool/coordinator-state"
import { Token } from "../../src/util/token"
import { tmpdir } from "../fixture/fixture"

describe("experimental inline task contracts", () => {
  const cases = [
    { title: "File CLI", type: "code", requirement: "Preserve input bytes and report invalid arguments without overwriting output. " },
    { title: "HTTP service", type: "code", requirement: "Enforce authorization on every request and preserve idempotent request handling. " },
    { title: "Task board", type: "code", requirement: "键盘和鼠标操作必须一致；刷新后保留顺序；失败时显示真实错误。" },
    { title: "Source report", type: "report", requirement: "Distinguish observed facts from inference and retain exact source attribution. " },
  ]
  for (const entry of cases) {
    test(`${entry.title}: full contract survives delivery for both independent roles`, async () => {
      await using directory = await tmpdir()
      const execution = createCoordinatorExecution({ project_directory: directory.path, session_id: "context", mode: "ensure", context_protocol: "capsule_v1" })
      const task: TaskGraphTask = {
        id: "delivery", title: entry.title, type: entry.type, description: entry.requirement.repeat(16),
        prompt: entry.requirement.repeat(20) + "END OF COMPLETE REQUIREMENTS",
        outputs: ["result.txt"], review_mode: "full", verification_mode: "executable_check",
        acceptance_criteria: Array.from({ length: 15 }, (_, i) => `${i + 1}: ${entry.requirement}`),
        constraints: { verifiers: Array.from({ length: 10 }, (_, i) => `verify-${i + 1}`) },
      }
      const original = JSON.stringify(task)
      writeTaskGraph(execution, { tasks: [task] })
      for (const role of ["worker", "reviewer"] as const) {
        const input = { execution, task, taskMap: new Map([[task.id, task]]), runtime: readTaskRuntime(execution, { tasks: [task] }).tasks[task.id]!, role, spec_hash: taskSpecHash(task) }
        const baseline = buildTaskContextCapsule(input)
        expect(baseline.task_contract_path).toBeDefined()
        expect(baseline.task.acceptance_criteria).not.toEqual(task.acceptance_criteria!)
        const candidate = buildTaskContextCapsule({ ...input, inlineContract: true })
        expect(candidate.task_contract_path).toBeUndefined()
        expect(candidate.task.prompt).toBe(task.prompt)
        expect(candidate.task.description).toBe(task.description)
        expect(candidate.task.acceptance_criteria).toEqual(task.acceptance_criteria!)
        expect(candidate.task.verifiers).toEqual(task.constraints!.verifiers!)
        expect(candidate.task.review_mode).toBe("full")
        expect(candidate.spec_hash).toBe(taskSpecHash(task))
        expect(candidate.verification).toEqual(baseline.verification)
        expect(candidate.previous_failures).toEqual(baseline.previous_failures)
        expect(candidate.allowed_paths).toEqual(baseline.allowed_paths)
        expect(candidate.role).toBe(role)
        expect(Token.estimate(JSON.stringify(candidate))).toBeLessThanOrEqual(6000)
        expect(readTaskContextCapsule(execution, task.id, role)).toEqual(candidate)
        expect(buildTaskContextCapsule(input)).toEqual(baseline)
      }
      expect(JSON.stringify(task)).toBe(original)
    })
  }

  test("oversized contracts retain the complete readable contract without silently dropping requirements", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({ project_directory: directory.path, session_id: "oversize", mode: "ensure", context_protocol: "capsule_v1" })
    const task: TaskGraphTask = { id: "large", title: "Large contract", type: "code", prompt: "Very long exact requirement. ".repeat(3000) + "FINAL OBLIGATION", acceptance_criteria: ["Final requirement must survive"], outputs: [] }
    writeTaskGraph(execution, { tasks: [task] })
    const input = { execution, task, taskMap: new Map([[task.id, task]]), runtime: readTaskRuntime(execution, { tasks: [task] }).tasks[task.id]!, role: "reviewer" as const, spec_hash: taskSpecHash(task) }
    const baseline = buildTaskContextCapsule(input)
    const candidate = buildTaskContextCapsule({ ...input, inlineContract: true })
    expect(candidate).toEqual(baseline)
    expect(candidate.task_contract_path).toBeDefined()
    const contract = await Bun.file(candidate.task_contract_path!).json()
    expect(contract.prompt.text_fragments.join("")).toBe(task.prompt)
    expect(contract.acceptance_criteria).toEqual(task.acceptance_criteria!)
    expect(candidate.truncated).toBe(true)
    expect(Token.estimate(JSON.stringify(candidate))).toBeLessThanOrEqual(3000)
  })
})
