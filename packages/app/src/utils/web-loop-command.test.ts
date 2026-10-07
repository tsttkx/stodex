import { describe, expect, test } from "bun:test"
import { buildPrompt, USAGE_MESSAGE } from "@stodex-ai/schema/loop"
import { parseWebLoopCommand } from "./web-loop-command"

describe("Web loop command uses the existing CLI prompt boundary", () => {
  test.each(["/loop", " /loop   ", "/LOOP\n"])("empty invocation stays local: %j", (text) => {
    expect(parseWebLoopCommand(text)).toEqual({ kind: "usage", text: USAGE_MESSAGE })
  })

  test.each(["5m /status", "检查部署 every 20m", "check every PR", "5m", "30s 检查\n第二行"])(
    "preserves CLI scheduling instructions and arguments: %s",
    (args) => {
      const result = parseWebLoopCommand(`/loop ${args}`)
      expect(result).toEqual({ kind: "prompt", text: buildPrompt(args) })
      expect(result?.text).toContain("CronCreate")
      expect(result?.text).toContain("CronDelete")
      expect(result?.text).toEndWith(args)
    },
  )

  test.each(["/loops 5m test", "/looped", "please /loop 5m test", "ordinary prompt", "/mcp loop"])(
    "does not capture a different command or normal prompt: %s",
    (text) => {
      expect(parseWebLoopCommand(text)).toBeUndefined()
    },
  )
})
