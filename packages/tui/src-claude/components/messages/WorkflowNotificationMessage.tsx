import React from "react"
import { formatWorkflowNotification } from "@stodex-ai/schema/workflow-notification-format"
import { Box, Text, type TextProps } from "../../ink.js"
import { BLACK_CIRCLE } from "../../constants/figures.js"
import { Markdown } from "../Markdown.js"

export function WorkflowNotificationMessage(props: {
  title: string
  content: string
  color: TextProps["color"]
  addMargin: boolean
}) {
  const formatted = formatWorkflowNotification(props.content)
  const blocks = /^\s*(```|~~~)/m.test(formatted) ? [formatted] : formatted.split(/\n\s*\n/)
  return <Box marginTop={props.addMargin ? 1 : 0} flexDirection="row" width="100%">
    <Box minWidth={2} flexShrink={0}><Text color={props.color}>{BLACK_CIRCLE}</Text></Box>
    <Box flexDirection="column" flexGrow={1} flexShrink={1} minWidth={0}>
      <Text bold color={props.color}>{props.title}</Text>
      {blocks.filter((block) => block.trim()).map((block, index) => {
        // Only generated, plain single-line fields are styled as fields. Tables,
        // lists, answers and supplied Markdown keep the normal renderer.
        const field = /^(Static Workflow|工作流状态|执行状态|后台任务|待授权操作|已处理操作|权限结果)[:：][ \t]*(.+)$/.exec(block)
        if (!field || /[`*[\]]/.test(field[2]!)) {
          return <Markdown key={index}>{block}</Markdown>
        }
        const label = field[1]!
        const value = field[2]!
        const identity = label === "后台任务" || label === "Static Workflow"
        const result = label === "权限结果"
        const state = label === "工作流状态" || label === "执行状态"
        const color = result ? props.color : identity ? "suggestion"
          : state && /^(paused|blocked|waiting)\b/.test(value) ? "warning"
          : state && /^(failed|killed)\b/.test(value) ? "error" : "text"
        return <Text key={index}>
          <Text color="inactive">{label}：</Text>
          <Text color={color} bold={identity || result || !state}>{value}</Text>
        </Text>
      })}
    </Box>
  </Box>
}
