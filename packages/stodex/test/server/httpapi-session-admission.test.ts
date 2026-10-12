import { afterEach, expect, test } from "bun:test"
import path from "node:path"
import { Server } from "../../src/server/server"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

test("interactive admission persists without bootstrapping the execution directory", async () => {
  await using tmp = await tmpdir()
  // This directory intentionally does not exist: only execution may load it.
  const directory = path.join(tmp.path, "unavailable-execution-directory")
  const app = Server.Default().app
  const post = (route: string, body: unknown = {}) => app.request(route, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  const created = await post("/api/session", { location: { directory } })
  expect(created.status).toBe(200)
  const { data: session } = await created.json() as { data: { id: string } }
  const base = `/api/session/${session.id}`
  expect((await post(`${base}/runtime/open`)).status).toBe(200)
  expect((await post(`${base}/model`, { model: { providerID: "test", id: "fixed", variant: "high" } })).status).toBe(204)
  expect((await post(`${base}/agent`, { agent: "general" })).status).toBe(204)
  const prompt = { id: "msg_admission_without_location", prompt: { text: "Keep this durable", attachments: [] }, resume: false }
  const admitted = await post(`${base}/prompt`, prompt)
  expect(admitted.status).toBe(200)
  const admission = await admitted.json()
  expect(admission).toMatchObject({ data: { id: prompt.id, sessionID: session.id } })
  const retry = await post(`${base}/prompt`, prompt)
  expect(retry.status).toBe(200)
  expect(await retry.json()).toEqual(admission)
  const current = await app.request(base)
  expect(await current.json()).toMatchObject({ data: { agent: "general", model: { providerID: "test", id: "fixed", variant: "high" } } })
  for (const action of ["runtime/open", "model", "agent", "prompt"]) {
    const body = action === "model" ? { model: { providerID: "test", id: "fixed" } } : action === "agent" ? { agent: "general" } : action === "prompt" ? prompt : {}
    expect((await post(`/api/session/ses_missing_admission/${action}`, body)).status).toBe(404)
  }
}, 30_000)
