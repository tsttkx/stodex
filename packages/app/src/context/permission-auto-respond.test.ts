import { describe, expect, test } from "bun:test"
import type { PermissionRequest, Session } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { autoRespondsPermission, isDirectoryAutoAccepting } from "./permission-auto-respond"

const session = (input: { id: string; parentID?: string }) =>
  ({
    id: input.id,
    parentID: input.parentID,
  }) as Session

const permission = (sessionID: string) =>
  ({
    sessionID,
  }) as Pick<PermissionRequest, "sessionID">

describe("autoRespondsPermission", () => {
  test.each(["default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions"])(
    "server mode %s prevents stale browser grants from approving asks",
    (permissionMode) => {
      const sessions = [
        { id: "root", metadata: { permissionMode } },
        { id: "child", parentID: "root" },
      ]
      expect(autoRespondsPermission({ root: true, child: true }, sessions, permission("root"))).toBe(false)
      expect(autoRespondsPermission({ root: true, child: true }, sessions, permission("child"))).toBe(false)
    },
  )

  test("Static Workflow keeps its programmatic approval behavior", () => {
    const sessions = [{ id: "static", metadata: { permissionMode: "auto", staticWorkflow: {} } }]
    expect(autoRespondsPermission({ static: true }, sessions, permission("static"))).toBe(true)
  })
  test("Static Workflow children preserve their grants under an interactive host", () => {
    const sessions = [
      { id: "host", metadata: { permissionMode: "plan" } },
      { id: "static", parentID: "host", metadata: { staticWorkflow: {} } },
    ]
    expect(autoRespondsPermission({ static: true }, sessions, permission("static"))).toBe(true)
  })

  test.each(["constructor", "__proto__", "toString"])("requires an own approval for the session name %s", (id) => {
    const sessions = [session({ id }), session({ id: "child", parentID: id })]
    expect(autoRespondsPermission({}, sessions, permission(id))).toBe(false)
    expect(autoRespondsPermission({}, sessions, permission("child"), "/tmp/project")).toBe(false)
    expect(autoRespondsPermission({ [id]: true }, sessions, permission("child"), "/tmp/project")).toBe(true)
  })

  test("does not inherit approval from the settings object's prototype", () => {
    const directory = "/tmp/project"
    const autoAccept = Object.create({ root: true, [`${base64Encode(directory)}/*`]: true })
    expect(autoRespondsPermission(autoAccept, [session({ id: "root" })], permission("root"), directory)).toBe(false)
    expect(isDirectoryAutoAccepting(autoAccept, directory)).toBe(false)
  })

  test("requires a boolean approval in persisted settings", () => {
    for (const value of ["true", "false", 1, {}, []]) {
      const autoAccept = { root: value } as unknown as Record<string, boolean>
      expect(autoRespondsPermission(autoAccept, [session({ id: "root" })], permission("root"))).toBe(false)
    }
  })

  test("uses a parent session's directory-scoped auto-accept", () => {
    const directory = "/tmp/project"
    const sessions = [session({ id: "root" }), session({ id: "child", parentID: "root" })]
    const autoAccept = {
      [`${base64Encode(directory)}/root`]: true,
    }

    expect(autoRespondsPermission(autoAccept, sessions, permission("child"), directory)).toBe(true)
  })

  test("uses a parent session's legacy auto-accept key", () => {
    const sessions = [session({ id: "root" }), session({ id: "child", parentID: "root" })]

    expect(autoRespondsPermission({ root: true }, sessions, permission("child"), "/tmp/project")).toBe(true)
  })

  test("defaults to requiring approval when no lineage override exists", () => {
    const sessions = [session({ id: "root" }), session({ id: "child", parentID: "root" }), session({ id: "other" })]
    const autoAccept = {
      other: true,
    }

    expect(autoRespondsPermission(autoAccept, sessions, permission("child"), "/tmp/project")).toBe(false)
  })

  test("inherits a parent session's false override", () => {
    const directory = "/tmp/project"
    const sessions = [session({ id: "root" }), session({ id: "child", parentID: "root" })]
    const autoAccept = {
      [`${base64Encode(directory)}/root`]: false,
    }

    expect(autoRespondsPermission(autoAccept, sessions, permission("child"), directory)).toBe(false)
  })

  test("prefers a child override over parent override", () => {
    const directory = "/tmp/project"
    const sessions = [session({ id: "root" }), session({ id: "child", parentID: "root" })]
    const autoAccept = {
      [`${base64Encode(directory)}/root`]: false,
      [`${base64Encode(directory)}/child`]: true,
    }

    expect(autoRespondsPermission(autoAccept, sessions, permission("child"), directory)).toBe(true)
  })

  test("falls back to directory-level auto-accept", () => {
    const directory = "/tmp/project"
    const sessions = [session({ id: "root" })]
    const autoAccept = {
      [`${base64Encode(directory)}/*`]: true,
    }

    expect(autoRespondsPermission(autoAccept, sessions, permission("root"), directory)).toBe(true)
  })

  test("session-level override takes precedence over directory-level", () => {
    const directory = "/tmp/project"
    const sessions = [session({ id: "root" })]
    const autoAccept = {
      [`${base64Encode(directory)}/*`]: true,
      [`${base64Encode(directory)}/root`]: false,
    }

    expect(autoRespondsPermission(autoAccept, sessions, permission("root"), directory)).toBe(false)
  })
})

describe("isDirectoryAutoAccepting", () => {
  test("returns true when directory key is set", () => {
    const directory = "/tmp/project"
    const autoAccept = { [`${base64Encode(directory)}/*`]: true }
    expect(isDirectoryAutoAccepting(autoAccept, directory)).toBe(true)
  })

  test("returns false when directory key is not set", () => {
    expect(isDirectoryAutoAccepting({}, "/tmp/project")).toBe(false)
  })

  test("returns false when directory key is explicitly false", () => {
    const directory = "/tmp/project"
    const autoAccept = { [`${base64Encode(directory)}/*`]: false }
    expect(isDirectoryAutoAccepting(autoAccept, directory)).toBe(false)
  })
})
