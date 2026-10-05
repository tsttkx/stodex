import assert from "node:assert/strict"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { listPlanningQuestions, replyPlanningQuestion } from "./fixtures/workflow-benchmark/planning-questions"

// HTTP contract controls with explicit synthetic responses. These do not claim
// to run either production broker or a provider; live trials validate those.
const root = path.resolve(`D:/stodex-tests/planning-question-controls-${Date.now()}`)
await mkdir(root)
const question = {
  id: "que_legacy_control",
  sessionID: "ses_coordinator_control",
  questions: [
    {
      question: "Review this blueprint",
      header: "Blueprint",
      options: [{ label: "Revise", description: "Revise before approval" }],
    },
  ],
}
const state = { modern: [] as unknown[], legacy: [question] as unknown[], acknowledge: true }
const requests: Array<{ path: string; body: unknown }> = []
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const route = new URL(request.url).pathname
    if (request.method === "GET") {
      if (route === "/api/question/request") return Response.json({ data: state.modern })
      if (route === "/question") return Response.json(state.legacy)
      return new Response(null, { status: 404 })
    }
    requests.push({ path: route, body: await request.json() })
    if (route === `/question/${question.id}/reply`) return Response.json(state.acknowledge)
    if (route === `/api/session/${question.sessionID}/question/${question.id}/reply`)
      return new Response(null, { status: 204 })
    return new Response(null, { status: 404 })
  },
})
const request = async (route: string, body?: unknown) => {
  const response = await fetch(new URL(route, server.url), {
    method: body === undefined ? "GET" : "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  assert.ok(response.ok)
  return response.status === 204 ? undefined : response.json()
}
try {
  const legacy = await listPlanningQuestions(request)
  assert.equal(legacy.length, 1)
  assert.equal(legacy[0]!.protocol, "legacy")
  await replyPlanningQuestion(request, legacy[0]!, { answers: [["Revise"]] })
  assert.deepEqual(requests.pop(), { path: `/question/${question.id}/reply`, body: { answers: [["Revise"]] } })
  state.modern = [question]
  const mirrored = await listPlanningQuestions(request)
  assert.equal(mirrored.length, 1)
  assert.equal(mirrored[0]!.protocol, "v2")
  await replyPlanningQuestion(request, mirrored[0]!, { answers: [["Revise"]] })
  assert.deepEqual(requests.pop(), {
    path: `/api/session/${question.sessionID}/question/${question.id}/reply`,
    body: { answers: [["Revise"]] },
  })
  state.modern = [{ ...question, sessionID: "ses_wrong_owner" }]
  await assert.rejects(listPlanningQuestions(request), /Conflicting/)
  state.modern = []
  state.acknowledge = false
  await assert.rejects(replyPlanningQuestion(request, legacy[0]!, { answers: [["Revise"]] }), /acknowledge/)
  state.legacy = [{ id: question.id, questions: [] }]
  await assert.rejects(listPlanningQuestions(request))
  await Bun.write(
    path.join(root, "report.json"),
    JSON.stringify(
      {
        passed: true,
        cases: 5,
        scope:
          "Synthetic question responses over actual local HTTP; adapter contract controls, not production broker/model execution",
      },
      null,
      2,
    ),
  )
  console.log(JSON.stringify({ root, passed: true, cases: 5 }))
} finally {
  await server.stop(true)
}
