import { expect, test } from "bun:test"
import { parseBlockedSignal } from "@/tool/coordinator"

test.each([
  "状态：blocked",
  "状态：**blocked — `TEMP_ISOLATION_UNAVAILABLE`**。需调度方处理。",
  "**状态：blocked**",
  "- **状态**：`blocked`",
  "摘要：未生产候选。\n\n状态：__blocked__\n请处理环境。",
])("recognizes an explicit blocked status despite presentation markup: %s", (text) => {
  expect(parseBlockedSignal(text)).toBe(true)
})

test.each([
  "若遇到困难，输出状态：blocked",
  "状态：completed，已排除 blocked 情况",
  "状态：unblocked",
  "状态：blocked_reason_pending",
  "上次状态：blocked，本次已经修复",
  "说明中提到 **blocked**，任务已完成",
])("does not classify prose or other states as a blocked result: %s", (text) => {
  expect(parseBlockedSignal(text)).toBe(false)
})
