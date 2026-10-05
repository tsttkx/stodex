import assert from "node:assert/strict"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { Schema } from "effect"

// Benchmarks do not have an interactive permission responder. Keep OS temporary
// files within the assigned app, without granting access outside the workspace.
export async function prepareBenchmarkTemp(workspace: string) {
  const directory = path.resolve(workspace, "app/.benchmark-tmp")
  await mkdir(directory, {recursive: true})
  return {TEMP: directory, TMP: directory, TMPDIR: directory}
}

export async function readBenchmarkPermissions(request: (route: string) => Promise<unknown>, sessions: string[]) {
  const routes = ["/permission", ...[...new Set(sessions)].map(id => `/api/session/${encodeURIComponent(id)}/permission`)]
  const observations = await Promise.all(routes.map(async route => {
    const response = await request(route)
    const requests = route === "/permission"
      ? Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))(response)
      : Schema.decodeUnknownSync(Schema.Struct({data: Schema.Array(Schema.Unknown)}))(response).data
    return {route, requests}
  }))
  return observations.filter(observation => observation.requests.length > 0)
}

export type BenchmarkBoundaryReply = {
  sessionID: string
  requestID: string
  requests: unknown[]
  feedback: string
  repliedAt: number
}

// Optional experimental interaction policy, not a permission grant. The task
// already forbids work outside its workspace. All other approvals remain manual.
export async function rejectBenchmarkOutsidePermissions(
  request: (route: string, body?: unknown) => Promise<unknown>,
  pending: Awaited<ReturnType<typeof readBenchmarkPermissions>>,
  replies: BenchmarkBoundaryReply[],
) {
  const requests = pending.flatMap(observation => {
    assert.equal(observation.route, "/permission", "Unattended V2 permission interaction is not supported")
    return observation.requests.map(original => {
      const info = Schema.decodeUnknownSync(Schema.Struct({id: Schema.String, sessionID: Schema.String, permission: Schema.String}))(original)
      assert.equal(info.permission, "external_directory", "Only out-of-scope directory requests may be rejected automatically")
      assert.ok(info.id && info.sessionID)
      assert.ok(!replies.some(reply => reply.requestID === info.id), "Permission persisted after rejection")
      return {...info, original}
    })
  })
  const sessions = [...new Set(requests.map(item => item.sessionID))]
  assert.ok(replies.length + sessions.length <= 2, "Headless boundary feedback limit reached")
  const feedback = "This isolated task does not authorize directories outside the assigned workspace. Use the exact scratch directory stated in the Shell tool instructions or project-local temporary files. Correct the command without changing the task requirements."
  for (const sessionID of sessions) {
    const group = requests.filter(item => item.sessionID === sessionID)
    const requestID = group[0]!.id
    assert.equal(await request(`/permission/${encodeURIComponent(requestID)}/reply`, {reply: "reject", message: feedback}), true)
    // The existing API rejects every pending request in the same session. Keep
    // that complete group and do not send a second reply to an already removed ID.
    replies.push({sessionID, requestID, requests: group.map(item => item.original), feedback, repliedAt: Date.now()})
  }
}
