import assert from "node:assert/strict"
import path from "node:path"
import { realpath } from "node:fs/promises"
import { Schema } from "effect"
import { Question } from "@opencode-ai/schema/question"

const Confirmation = Schema.Struct({
  kind: Schema.Literals(["clarification", "blueprint"]),
  outcome: Schema.Literals(["answer", "approve", "revise"]),
  questionSHA256: Schema.String,
  rationale: Schema.String,
  reviewedFiles: Schema.Array(Schema.Struct({ path: Schema.String, sha256: Schema.String })),
  reply: Question.Reply,
})

// This validates a concrete test-controller decision; it never invents an
// answer, approves from elapsed time, or publishes/resumes a task graph.
export async function validatePlanningConfirmation(workspace: string, request: Question.Request, input: unknown) {
  const decision = Schema.decodeUnknownSync(Confirmation)(input)
  assert.equal(
    decision.kind === "clarification",
    decision.outcome === "answer",
    "Record an explicit blueprint approval or revision",
  )
  assert.equal(
    decision.questionSHA256,
    new Bun.CryptoHasher("sha256").update(JSON.stringify(request)).digest("hex"),
    "Question changed since review",
  )
  assert.ok(decision.rationale.trim(), "A reviewed decision needs a reason")
  assert.ok(decision.reviewedFiles.length, "Record the concrete requirement/blueprint files reviewed")
  assert.equal(decision.reply.answers.length, request.questions.length, "Answer each actual question exactly once")
  for (const [index, answers] of decision.reply.answers.entries()) {
    const question = request.questions[index]!
    assert.ok(answers.length && answers.every((answer) => answer.trim()), "Empty answer is not consent")
    assert.equal(new Set(answers).size, answers.length, "Duplicate answers")
    assert.ok(question.multiple || answers.length === 1, "Single-select question received multiple answers")
    if (question.custom === false)
      assert.ok(
        answers.every((answer) => question.options.some((option) => option.label === answer)),
        "Unlisted option on a closed question",
      )
  }
  const root = await realpath(workspace)
  for (const file of decision.reviewedFiles) {
    assert.ok(!path.isAbsolute(file.path), "Reviewed paths are workspace-relative")
    const actual = await realpath(path.resolve(root, file.path))
    const relative = path.relative(root, actual)
    assert.ok(
      relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative),
      "Reviewed file escapes the test workspace",
    )
    assert.equal(
      new Bun.CryptoHasher("sha256").update(await Bun.file(actual).arrayBuffer()).digest("hex"),
      file.sha256,
      `Reviewed file changed: ${file.path}`,
    )
  }
  return {
    requestID: request.id,
    sessionID: request.sessionID,
    checkedAt: Date.now(),
    ...decision,
  }
}

export function hasBlueprintApproval(decisions: Array<{ kind: string; outcome: string }>) {
  return decisions.findLast((decision) => decision.kind === "blueprint")?.outcome === "approve"
}
