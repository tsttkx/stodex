import { describe, expect, test } from "bun:test"
import type { Part, UserMessage } from "@stodex-ai/sdk/v2/client"
import { nextRevertedUser, revertedMessageIDs, visibleRevertParts } from "./session-revert"

const user = (id: string, created: number) => ({ id, role: "user", time: { created } }) as UserMessage

describe("revert history boundaries", () => {
  test("a frozen partial boundary retains its message while hiding its removed parts and later messages", () => {
    const parts: Part[] = ["prt_z_kept", "prt_a_cut", "prt_b_tail"].map((id) => ({
      id,
      type: "text",
      text: id,
      messageID: "msg_middle",
      sessionID: "ses_test",
    }))
    const revert = {
      messageID: "msg_middle",
      partID: "prt_a_cut",
      messageIDs: ["msg_later"],
      partIDs: ["prt_a_cut", "prt_b_tail"],
    }
    expect([...revertedMessageIDs([user("msg_middle", 1), user("msg_later", 2)], revert)]).toEqual(["msg_later"])
    expect(visibleRevertParts(parts, "msg_middle", revert).map((part) => part.id)).toEqual(["prt_z_kept"])
    expect(visibleRevertParts(parts, "msg_later", revert)).toEqual([])
    expect(visibleRevertParts(parts, "msg_middle", undefined)).toBe(parts)
    expect(parts).toHaveLength(3)
  })

  test("legacy partial state without frozen IDs keeps the boundary message and resolves its part order", () => {
    const parts: Part[] = ["prt_z_kept", "prt_a_cut", "prt_b_tail"].map((id) => ({
      id,
      type: "text",
      text: id,
      messageID: "msg_middle",
      sessionID: "ses_test",
    }))
    const revert = { messageID: "msg_middle", partID: "prt_a_cut" }
    expect([...revertedMessageIDs([user("msg_middle", 1), user("msg_later", 2)], revert)]).toEqual(["msg_later"])
    expect(visibleRevertParts(parts, "msg_middle", revert).map((part) => part.id)).toEqual(["prt_z_kept"])
    expect(visibleRevertParts(parts, "msg_other", revert)).toBe(parts)
    expect(visibleRevertParts(parts, "msg_middle", { ...revert, partIDs: [] })).toEqual(parts)
  })

  test("uses frozen native identities even when their IDs do not sort chronologically", () => {
    const messages = [user("msg_z_first", 1), user("msg_b_last", 3), user("msg_a_middle", 2)]
    const revert = {
      messageID: "msg_a_middle",
      boundary: "before" as const,
      messageIDs: ["msg_a_middle", "assistant_middle", "msg_b_last"],
    }
    expect([...revertedMessageIDs(messages, revert)]).toEqual(revert.messageIDs)
    expect(
      messages.filter((message) => !revertedMessageIDs(messages, revert).has(message.id)).map((message) => message.id),
    ).toEqual(["msg_z_first"])
    expect(nextRevertedUser(messages, revert, "msg_a_middle")?.id).toBe("msg_b_last")
    expect(nextRevertedUser(messages, revert, "msg_b_last")).toBeUndefined()
  })

  test("reverting before the first user can hide the full conversation", () => {
    const messages = [user("msg_z_first", 1), user("msg_a_last", 2)]
    expect([
      ...revertedMessageIDs(messages, {
        messageID: "msg_z_first",
        boundary: "before",
        messageIDs: messages.map((message) => message.id),
      }),
    ]).toEqual(["msg_z_first", "msg_a_last"])
  })

  test("legacy saved boundaries preserve exclusive behavior and use loaded message time", () => {
    const messages = [user("msg_z_first", 1), user("msg_a_last", 2)]
    expect([...revertedMessageIDs(messages, { messageID: "msg_a_last" })]).toEqual(["msg_a_last"])
    expect([...revertedMessageIDs(messages, { messageID: "msg_z_first", boundary: "after" })]).toEqual(["msg_a_last"])
    expect(revertedMessageIDs(messages, undefined).size).toBe(0)
  })

  test("an empty frozen tail is authoritative and does not fall back to lexical guesses", () => {
    expect([...revertedMessageIDs([user("msg_z", 1)], { messageID: "msg_a", messageIDs: [] })]).toEqual([])
    expect(nextRevertedUser([user("msg_z", 1)], { messageID: "msg_a", messageIDs: [] }, "msg_a")).toBeUndefined()
  })
})
