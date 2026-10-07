import { expect, test } from "bun:test"
import type { Session } from "@stodex-ai/sdk/v2"
import { webAgentMain } from "./web-agent-main"

const session = (id: string, data: Partial<Session> = {}): Session => ({
  id,
  slug: id,
  projectID: "project",
  directory: "D:/fixture",
  title: id,
  version: "1",
  time: { created: 1, updated: 1 },
  ...data,
})
const copy = (source: string) => ({ agentView: { background: true }, copiedSession: { source, complete: true } })

test("background fork resolves actual copy provenance through the ordinary parent lineage", async () => {
  const data = new Map([
    ["main", session("main")],
    ["child", session("child", { parentID: "main" })],
    ["fork", session("fork", { metadata: copy("child") })],
    ["fork2", session("fork2", { metadata: copy("fork") })],
  ])
  const reads: string[] = []
  expect(
    (
      await webAgentMain("fork2", async (id) => {
        reads.push(id)
        return data.get(id)!
      })
    )?.id,
  ).toBe("main")
  expect(reads).toEqual(["fork2", "fork", "child", "main"])
})

test("a foreground branch remains its own main conversation and an independent dispatch invents no source", async () => {
  const branch = session("branch", { metadata: { copiedSession: { source: "other" } } })
  expect(await webAgentMain(branch.id, async () => branch)).toBe(branch)
  expect(
    await webAgentMain("dispatch", async () => session("dispatch", { metadata: { agentView: { background: true } } })),
  ).toBeUndefined()
})

test("copy cycles and missing source errors do not resolve to the child", async () => {
  await expect(webAgentMain("cycle", async () => session("cycle", { metadata: copy("cycle") }))).rejects.toThrow(
    "Session copy cycle",
  )
  await expect(
    webAgentMain("fork", async (id) => {
      if (id === "fork") return session("fork", { metadata: copy("gone") })
      throw new Error("Source removed")
    }),
  ).rejects.toThrow("Source removed")
})
