import { expect } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@stodex-ai/core/cross-spawn-spawner"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { Ripgrep } from "@stodex-ai/core/ripgrep"
import { Agent } from "@/agent/agent"
import { BackgroundJob } from "@/background/job"
import { LSP } from "@/lsp/lsp"
import { Instruction } from "@/session/instruction"
import { MessageID, SessionID } from "@/session/schema"
import { runCoordinatorTick } from "@/tool/coordinator"
import { drainCoordinatorMainOutbox } from "@/tool/coordinator-outbox"
import {
  claimCoordinatorDispatch,
  confirmCoordinatorDispatch,
  createCoordinatorExecution,
  finishCoordinatorJob,
  issuePhaseDispatch,
  issueTaskDispatch,
  listCoordinatorDispatchActions,
  listCoordinatorJobs,
  listCoordinatorOutbox,
  readTaskGraph,
  readTaskRuntime,
  registerCoordinatorJob,
  startCoordinatorJob,
  writeTaskGraph,
  writeTaskRuntime,
} from "@/tool/coordinator-state"
import { ReadTool } from "@/tool/read"
import { Truncate } from "@/tool/truncate"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(
    LayerNode.group([
      Agent.node,
      Truncate.node,
      BackgroundJob.node,
      FSUtil.node,
      CrossSpawnSpawner.node,
      Instruction.node,
      LSP.node,
      Ripgrep.node,
    ]),
  ),
)

for (const [format, lines] of [
  ["short", 8],
  ["file", 8],
  ["stale-file", 8],
  ["many-lines", 400],
  ["long-line", 80],
  ["huge-long-line", 500],
] as const) {
  it.instance(`milestone risks survive notification and completion for ${format} reports`, () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const jobs = yield* BackgroundJob.Service
      const execution = createCoordinatorExecution({
        project_directory: instance.directory,
        session_id: "ses_advisory",
        mode: "ensure",
      })
      writeTaskGraph(execution, {
        tasks: [{ id: "delivery", title: "Delivery", type: "text", outputs: [], status: "completed", phase: 1 }],
        phases: [{ id: 1, name: "Delivery", milestone_review: true }],
      })
      yield* runCoordinatorTick(execution, {}, jobs, "advisory-test")
      const action = listCoordinatorDispatchActions(execution).find((action) => action.subagent_type === "architect")!
      expect(claimCoordinatorDispatch(instance.directory, action.dispatch_key, "architect", "review-job").ok).toBe(true)
      const ownership = registerCoordinatorJob({
        execution,
        id: "review-job",
        dispatch_key: action.dispatch_key,
        task_id: "phase-1",
        role: "architect",
        provider_id: "test",
      })
      expect(confirmCoordinatorDispatch(instance.directory, action.dispatch_key, "review-job")).toBe(true)
      startCoordinatorJob(execution, "review-job", ownership.owner_epoch)
      const singleLine = format.endsWith("long-line")
      const report = [
        ...Array.from({ length: lines }, (_, i) => `- Risk ${i + 1}: ${"concrete defect and impact 🧪 ".repeat(5)}`),
        "- FINAL-RISK: the final deliverable violates the changed requirement.",
        "审查结论：FAIL",
      ].join(singleLine ? " " : "\n")
      if (format === "many-lines" || format === "huge-long-line") expect(report.length).toBeGreaterThan(60_000)
      const reply = format === "file" ? "摘要：报告已写入指定文件。审查结论：PASS" : report
      if (format === "file" || format === "stale-file") {
        const source = path.join(execution.directory, "plan", "milestone-review-phase-1.md")
        fs.writeFileSync(source, format === "file" ? report : "OLD REPORT\n审查结论：PASS")
        const time = format === "file" ? new Date(Date.now() + 100) : new Date(0)
        fs.utimesSync(source, time, time)
      }
      expect(finishCoordinatorJob(execution, "review-job", "completed", report, ownership.owner_epoch + 1)).toBe(false)
      expect(listCoordinatorJobs(execution)[0]?.output).toBeUndefined()
      expect(finishCoordinatorJob(execution, "review-job", "completed", reply, ownership.owner_epoch)).toBe(true)
      expect(finishCoordinatorJob(execution, "review-job", "completed", "replacement", ownership.owner_epoch)).toBe(
        false,
      )
      expect(listCoordinatorJobs(execution)[0]?.output).toBe(reply)
      yield* runCoordinatorTick(execution, {}, jobs, "advisory-test")
      const notifications = listCoordinatorOutbox(execution).flatMap((record) =>
        record.payload.kind === "notify_main" ? [record.payload] : [],
      )
      const warning = notifications.find((record) => record.status === "warning")!.text
      const completed = notifications.find((record) => record.status === "completed")!.text
      expect(notifications.find((record) => record.status === "completed")!.summary).toContain("1 个阶段审查未确认通过")
      expect(notifications.some(record => record.notification_id.endsWith(":phase:1:completed"))).toBe(false)
      const file = fs
        .readdirSync(path.join(execution.directory, "plan"))
        .find((file) => /^milestone-review-phase-1-[a-f0-9]{64}\.md$/.test(file))!
      const reportPath = path.join(execution.directory, "plan", file)
      expect(fs.readFileSync(reportPath, "utf-8")).toBe(report)
      expect(warning).toContain(reportPath)
      expect(completed).toContain(reportPath)
      expect(warning).toContain("非阻塞")
      expect(completed).toContain("整体完成不代表这些问题已解决")
      if (format === "short" || format === "file" || format === "stale-file") {
        expect(warning).toContain("FINAL-RISK")
        expect(completed).toContain("FINAL-RISK")
      } else {
        expect(warning).toContain("必须用 read 按页读完")
        expect(completed).toContain("必须用 read 按页读完")
        expect(warning.length).toBeLessThan(11_000)
        expect(completed.length).toBeLessThan(12_000)
      }
      if (singleLine) {
        const readablePath = reportPath.replace(/\.md$/, "-readable.md")
        const readable = fs.readFileSync(readablePath, "utf-8")
        expect(report.length).toBeGreaterThan(8000)
        expect(readable.replaceAll("\n", "")).toBe(report)
        expect(readable.split("\n").every((line) => line.length <= 1500)).toBe(true)
        expect(warning).toContain(`仅为超长行增加换行，未删改正文）：${readablePath}`)
        expect(completed).toContain(readablePath)
        const info = yield* ReadTool
        const tool = yield* info.init()
        const context = {
          sessionID: SessionID.make("ses_advisory"),
          messageID: MessageID.make("msg_advisory"),
          callID: "read-advisory",
          agent: "build",
          abort: AbortSignal.any([]),
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        }
        const first = yield* tool.execute({ filePath: readablePath, offset: 1, limit: 2 }, context)
        expect(first.output).not.toContain("FINAL-RISK")
        const tail = yield* tool.execute(
          { filePath: readablePath, offset: readable.split("\n").length - 1, limit: 2 },
          context,
        )
        expect(tail.output).toContain("FINAL-RISK: the final deliverable violates the changed requirement.")
        expect(tail.output).not.toContain("line truncated")
      }
      expect(readTaskRuntime(execution, readTaskGraph(execution)!).phases["1"]?.state.kind).toBe("satisfied")
      expect(readTaskRuntime(execution, readTaskGraph(execution)!).phases["1"]?.review_verdict).toBe("FAIL")
      expect(readTaskRuntime(execution, readTaskGraph(execution)!).phases["1"]?.review_report?.source).toBe(format === "file" ? "file" : "reply")
      if (format === "file") {
        writeTaskRuntime(execution, readTaskRuntime(execution, readTaskGraph(execution)!), undefined, { outbox: [{
          kind: "notify_main", notification_id: `${execution.id}:phase:1:completed`,
          message_id: "msg_stale_phase", session_id: execution.root_session_id,
          status: "running", text: "STALE_PHASE_RUNNING",
        }] })
        const delivered: string[] = []
        yield* drainCoordinatorMainOutbox(execution, jobs, {
          notify: input => Effect.sync(() => { delivered.push(input.text) }),
        })
        expect(delivered.some(text => text.includes("STALE_PHASE_RUNNING"))).toBe(false)
        expect(delivered.some(text => text.includes("<status>completed</status>"))).toBe(true)
        return
      }
      yield* runCoordinatorTick(execution, {}, jobs, "advisory-test")
      expect(listCoordinatorOutbox(execution).filter((record) => record.kind === "notify_main")).toHaveLength(
        notifications.length,
      )
      expect(
        fs
          .readdirSync(path.join(execution.directory, "plan"))
          .filter((file) => file.startsWith("milestone-review-phase-1-")),
      ).toHaveLength(singleLine ? 2 : 1)
    }),
  )
}

for (const isolated of [false, true]) {
  it.instance(`later task receives unresolved advisory evidence without contaminating isolated input: ${isolated}`, () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const jobs = yield* BackgroundJob.Service
      const execution = createCoordinatorExecution({ project_directory: instance.directory, session_id: "ses_findings", mode: "ensure", context_protocol: "capsule_v1" })
      const graph = {
        tasks: [
          { id: "upstream", title: "Research", type: "text", outputs: [], status: "completed" as const, phase: 1 },
          { id: "next", title: "Delivery", type: "text", outputs: [], phase: 2,
            ...(isolated ? { constraints: { context_inputs: [] } } : {}) },
        ],
        phases: [{ id: 1, name: "Research", milestone_review: true }, { id: 2, name: "Delivery" }],
      }
      writeTaskGraph(execution, graph)
      const runtime = readTaskRuntime(execution, graph)
      const review = runtime.phases["1"]!
      review.state = { kind: "satisfied", completed_at: Date.now() }
      review.review_verdict = "FAIL"
      review.review_report = { path: path.join(execution.directory, "plan", "review-evidence.md"), sha256: "a".repeat(64), source: "file" }
      writeTaskRuntime(execution, runtime)
      yield* runCoordinatorTick(execution, {}, jobs, "findings-test")
      const prompt = listCoordinatorDispatchActions(execution).find(action => action.task_id === "next")!.prompt
      expect(prompt.includes("review-evidence.md")).toBe(!isolated)
      if (!isolated) expect(prompt).toContain("已修复（附验证证据）、用户已接受（附答复依据）与未处理")
    }),
  )
}

for (const role of ["worker", "reviewer", "architect", "milestone-error", "milestone-cancelled"] as const) {
  it.instance(`keeps the ordinary 60k output budget for ${role}`, () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const execution = createCoordinatorExecution({
        project_directory: instance.directory,
        session_id: "ses_ordinary_report",
        mode: "ensure",
      })
      const architect = role === "architect" || role.startsWith("milestone-")
      const graph = {
        tasks: [
          {
            id: "ordinary",
            title: "Ordinary",
            type: "text",
            outputs: [],
            status: role === "reviewer" ? ("pending_review" as const) : ("pending" as const),
          },
        ],
        phases: [{ id: 1, name: "Advisory", milestone_review: true }],
      }
      writeTaskGraph(execution, graph)
      const runtime = readTaskRuntime(execution, graph)
      const dispatch = architect
        ? issuePhaseDispatch(execution.id, 1, runtime.phases["1"]!)
        : issueTaskDispatch(
            execution.id,
            "ordinary",
            runtime.tasks.ordinary!,
            role === "reviewer" ? "reviewer" : "worker",
          )
      const subagent = architect ? "architect" : role === "reviewer" ? "reviewer" : "worker"
      const taskID = architect ? "phase-1" : "ordinary"
      writeTaskRuntime(execution, runtime, undefined, {
        dispatch_actions: [
          {
            action: role.startsWith("milestone-") ? "milestone_review" : `dispatch_${subagent}`,
            task_id: taskID,
            dispatch_key: dispatch,
            subagent_type: subagent,
            prompt: "ordinary bounded output",
            description: "ordinary bounded output",
            workdir: ".",
          },
        ],
      })
      expect(claimCoordinatorDispatch(instance.directory, dispatch, subagent, "ordinary-job").ok).toBe(true)
      const ownership = registerCoordinatorJob({
        execution,
        id: "ordinary-job",
        dispatch_key: dispatch,
        task_id: taskID,
        role: subagent,
      })
      expect(confirmCoordinatorDispatch(instance.directory, dispatch, "ordinary-job")).toBe(true)
      startCoordinatorJob(execution, "ordinary-job", ownership.owner_epoch)
      const status = role === "milestone-error" ? "error" : role === "milestone-cancelled" ? "cancelled" : "completed"
      const report = "bounded output ".repeat(5000)
      expect(finishCoordinatorJob(execution, "ordinary-job", status, report, ownership.owner_epoch)).toBe(true)
      const job = listCoordinatorJobs(execution)[0]
      expect(status === "completed" ? job?.output : job?.error).toBe(report.slice(0, 60_000))
    }),
  )
}
