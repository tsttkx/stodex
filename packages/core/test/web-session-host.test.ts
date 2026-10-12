import { expect, test } from "bun:test"
import { SessionSchema } from "../src/session/schema"
import { WebSessionHost } from "../src/session/web-host"

const id = SessionSchema.ID.make("ses_web_root")
const binding = "ses_original_host"

test("Web host binding only routes an ordinary Web root", () => {
  expect(WebSessionHost.owner({ id, metadata: { webSession: true, webHostSessionID: binding } })).toBe(binding)
  expect(WebSessionHost.owner({ id })).toBe(id)
  expect(WebSessionHost.owner({ id, metadata: { webHostSessionID: binding } })).toBe(id)
  expect(WebSessionHost.owner({ id, parentID: SessionSchema.ID.make(binding),
    metadata: { webSession: true, webHostSessionID: binding } })).toBe(id)
  for (const workflow of ["staticWorkflow", "dynamicWorkflow"])
    expect(WebSessionHost.owner({ id, metadata: { webSession: true, webHostSessionID: binding, [workflow]: {} } })).toBe(id)
  for (const invalid of ["other", "ses_bad/path", 1, null])
    expect(WebSessionHost.owner({ id, metadata: { webSession: true, webHostSessionID: invalid } })).toBe(id)
})
