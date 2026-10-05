import assert from "node:assert/strict"
import path from "node:path"
import { mkdir, symlink } from "node:fs/promises"
import { Schema } from "effect"
import { Question } from "@opencode-ai/schema/question"
import { hasBlueprintApproval, validatePlanningConfirmation } from "./fixtures/workflow-benchmark/planning-confirmation"

const root = path.resolve(`D:/stodex-tests/planning-confirmation-controls-${Date.now()}`)
const workspace = path.join(root, "空 格 O'Brien")
await mkdir(workspace, { recursive: true })
const content = "Reviewed blueprint: schema modules, migrations, behavior tests and independent review.\n"
await Bun.write(path.join(workspace, "blueprint.md"), content)
const question = Schema.decodeUnknownSync(Question.Request)({
  id: "que_confirmation_control",
  sessionID: "ses_confirmation_control",
  questions: [
    {
      header: "Blueprint",
      question: "Proceed with this blueprint?",
      custom: false,
      options: [
        { label: "Proceed", description: "Execute the reviewed plan" },
        { label: "Revise", description: "Revise the plan" },
      ],
    },
  ],
})
const decision = {
  kind: "blueprint",
  outcome: "approve",
  questionSHA256: new Bun.CryptoHasher("sha256").update(JSON.stringify(question)).digest("hex"),
  rationale: "Control fixture: reviewed the concrete blueprint before answering.",
  reviewedFiles: [{ path: "blueprint.md", sha256: new Bun.CryptoHasher("sha256").update(content).digest("hex") }],
  reply: { answers: [["Proceed"]] },
}
const accepted = await validatePlanningConfirmation(workspace, question, decision)
assert.deepEqual(accepted.reply.answers, [["Proceed"]])
assert.equal(accepted.sessionID, question.sessionID)
const cases: string[] = ["concrete decision preserves original owning session"]
assert.equal(hasBlueprintApproval([accepted]), true)
const revision = await validatePlanningConfirmation(workspace, question, {
  ...decision,
  outcome: "revise",
  reply: { answers: [["Revise"]] },
})
assert.equal(hasBlueprintApproval([revision]), false)
assert.equal(hasBlueprintApproval([accepted, revision]), false)
const clarification = await validatePlanningConfirmation(workspace, question, {
  ...decision,
  kind: "clarification",
  outcome: "answer",
})
assert.equal(hasBlueprintApproval([clarification]), false)
assert.equal(hasBlueprintApproval([accepted, clarification]), true)
assert.equal(hasBlueprintApproval([revision, accepted]), true)
cases.push(
  "revision is not approval",
  "latest blueprint revision revokes approval",
  "clarification cannot approve a blueprint",
  "new reviewed approval after revision",
)
for (const [name, invalid] of [
  ["missing explicit outcome", { ...decision, outcome: undefined }],
  ["clarification cannot grant approval", { ...decision, kind: "clarification" }],
  ["blueprint needs explicit outcome", { ...decision, outcome: "answer" }],
  ["changed question", { ...decision, questionSHA256: "stale" }],
  ["missing rationale", { ...decision, rationale: " " }],
  ["no reviewed files", { ...decision, reviewedFiles: [] }],
  ["no answer", { ...decision, reply: { answers: [[]] } }],
  ["extra question answer", { ...decision, reply: { answers: [["Proceed"], ["Proceed"]] } }],
  ["multiple answers", { ...decision, reply: { answers: [["Proceed", "Revise"]] } }],
  ["duplicate answer", { ...decision, reply: { answers: [["Proceed", "Proceed"]] } }],
  ["unlisted closed answer", { ...decision, reply: { answers: [["Anything"]] } }],
] as const) {
  await assert.rejects(validatePlanningConfirmation(workspace, question, invalid), name)
  cases.push(name)
}
await Bun.write(path.join(workspace, "blueprint.md"), content + "A new unreviewed requirement.\n")
await assert.rejects(validatePlanningConfirmation(workspace, question, decision), /Reviewed file changed/)
cases.push("stale blueprint")
await Bun.write(path.join(workspace, "blueprint.md"), content)
await Bun.write(path.join(root, "outside/blueprint.md"), content)
await assert.rejects(
  validatePlanningConfirmation(workspace, question, {
    ...decision,
    reviewedFiles: [{ ...decision.reviewedFiles[0], path: "../outside/blueprint.md" }],
  }),
  /escapes/,
)
cases.push("relative escape")
await symlink(path.join(root, "outside"), path.join(workspace, "redirect"), "junction")
await assert.rejects(
  validatePlanningConfirmation(workspace, question, {
    ...decision,
    reviewedFiles: [{ ...decision.reviewedFiles[0], path: "redirect/blueprint.md" }],
  }),
  /escapes/,
)
cases.push("junction escape")
await validatePlanningConfirmation(workspace, question, decision)
await Bun.write(
  path.join(root, "report.json"),
  JSON.stringify(
    {
      passed: true,
      scope: "Actual question schema and file-hash controls; no model approval or provider score",
      cases,
      accepted,
    },
    null,
    2,
  ),
)
console.log(JSON.stringify({ root, passed: true, cases: cases.length }))
