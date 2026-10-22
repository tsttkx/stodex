import { expect, test } from "bun:test"
import { staticWorkflowAcceptance } from "../src-ink/workflow/status"
import { agentVisual } from "../src-ccb/workflow/panel/status"
import { createCoordinatorRefresh } from "../src-ink/workflow/coordinator-refresh"
import { workflowHistorySummary } from "../src-ink/workflow/history-summary"
import { adaptSessionMessages } from "../src-ink/state"
import { adaptMessageBundles } from "../src-claude/stodex/message-adapter"

test("PASS is not green until accepted; rejected and unsubmitted reviews remain distinct", () => {
  const pass = { role: "reviewer", status: "completed", reviewVerdict: "pass" }
  const unknown = staticWorkflowAcceptance(pass)
  expect(unknown.outcomeLabel).toBe("PASS · 验收未确认")
  expect(agentVisual({ id: 1, status: "done", ...unknown }).mark).toBe("○")
  const rejected = staticWorkflowAcceptance({
    ...pass,
    acceptance: "rejected",
    acceptanceReason: "missing independent evidence",
  })
  expect(rejected.outcomeLabel).toBe("PASS · 未验收")
  expect(agentVisual({ id: 1, status: "done", ...rejected }).color).toBe("error")
  expect(staticWorkflowAcceptance({ ...pass, acceptance: "accepted" }).outcomeLabel).toBe("审查已验收")
  expect(staticWorkflowAcceptance({ ...pass, reviewVerdict: undefined, acceptance: "unsubmitted" }).outcomeLabel).toBe(
    "结论未提交",
  )
  expect(staticWorkflowAcceptance({ ...pass, status: "running" })).toEqual({})
})

test("coordinator event bursts retain one trailing refresh, history and other sessions", async () => {
  const calls: Array<[string, string | undefined]> = []
  const release = Promise.withResolvers<void>()
  const refresh = createCoordinatorRefresh(async (session, history) => {
    calls.push([session, history])
    if (calls.length === 1) await release.promise
  })
  const first = refresh("main")
  for (let i = 0; i < 100; i++) expect(refresh("main")).toBe(first)
  await refresh("main", "include")
  await refresh("other")
  expect(calls).toEqual([
    ["main", undefined],
    ["main", "include"],
    ["other", undefined],
  ])
  release.resolve()
  await first
  expect(calls).toEqual([
    ["main", undefined],
    ["main", "include"],
    ["other", undefined],
    ["main", undefined],
  ])
  await refresh("main")
  expect(calls).toHaveLength(5)
})

test("same request is updated in the transcript; different child permissions are retained", () => {
  const bundles = adaptSessionMessages(
    [
      { event: "requested", request: "request-1", text: "OLD_PENDING" },
      { event: "answered", request: "request-1", text: "ALLOWED_ONCE" },
      { event: "requested", request: "request-2", text: "OTHER_PENDING" },
    ].map((value, index) => ({
      type: "synthetic" as const,
      id: `interaction-${index}`,
      sessionID: "host",
      time: { created: index + 1 },
      text: value.text,
      metadata: {
        displayRole: "assistant",
        workflowInteraction: {
          kind: "permission",
          event: value.event,
          requestID: value.request,
          sourceSessionID: "child",
          executionID: "execution",
        },
      },
    })),
    undefined,
  )
  const adapted = adaptMessageBundles(bundles)
  const rows = adapted.messages.filter((message) => message.type === "system" && message.subtype === "informational")
  expect(rows.map((row) => row.content)).toEqual(["ALLOWED_ONCE", "OTHER_PENDING"])
  expect(JSON.stringify(adapted.messages)).not.toContain("OLD_PENDING")
  expect(bundles).toHaveLength(3)
  expect(adaptMessageBundles(bundles)).toBe(adapted)
})

test("long inactive transcripts are summarized once and new immutable projections invalidate the cache", () => {
  const history = adaptSessionMessages(
    Array.from({ length: 4000 }, (_, index) => ({
      type: "synthetic" as const,
      id: `history-${index}`,
      sessionID: "child",
      time: { created: index + 1 },
      text: "output",
      metadata: { displayRole: "assistant" },
    })),
    undefined,
  )
  const summary = workflowHistorySummary(history)
  expect(summary.updatedAt).toBe(4000)
  const start = performance.now()
  for (let i = 0; i < 1000; i++) expect(workflowHistorySummary(history)).toBe(summary)
  console.info(`4000-message cached summary, 1000 updates: ${(performance.now() - start).toFixed(2)} ms`)
  expect(workflowHistorySummary([...history])).not.toBe(summary)
  expect(workflowHistorySummary(history.slice(0, 100)).updatedAt).toBe(100)
})
