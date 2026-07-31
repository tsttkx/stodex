import { describe, expect, test } from "bun:test"
import { parseCoordinatorNotification } from "../../src/util/coordinator-notification"

describe("coordinator notifications", () => {
  test("projects durable completion messages into a concise visible summary", () => {
    expect(
      parseCoordinatorNotification([
        {
          type: "text",
          synthetic: true,
          text: [
            '<coordinator-event execution="exe_123" status="completed">',
            "执行实例 exe_123 已完成，3/3 个任务通过生产与审查。",
            "正式产物根目录：D:/project/.stodex/executions/exe_123/artifacts",
            "内部后续指令不应直接显示。",
            "</coordinator-event>",
          ].join("\n"),
        },
      ]),
    ).toEqual({ status: "completed", summary: "3/3 个任务通过生产与审查。" })
  })

  test("does not expose unrelated synthetic messages", () => {
    expect(parseCoordinatorNotification([{ type: "text", synthetic: true, text: "internal reminder" }])).toBeUndefined()
    expect(
      parseCoordinatorNotification([
        {
          type: "text",
          synthetic: false,
          text: '<coordinator-event execution="exe_123" status="completed">\ndone\n</coordinator-event>',
        },
      ]),
    ).toBeUndefined()
  })
})
