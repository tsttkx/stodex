import { Box, Text } from "@anthropic/ink"
import type { PermissionRequest } from "@opencode-ai/sdk/v2"
import React from "react"
import { SelectList } from "./select-list"
import { useAppActions } from "./state"

export { QuestionDialog } from "./question/QuestionDialog"

export function PermissionDialog({ request }: { request: PermissionRequest }) {
  const actions = useAppActions()
  const workflow = request.permission === "workflow.start" && request.metadata.dynamicWorkflow === true
  const description =
    typeof request.metadata.description === "string" ? request.metadata.description : "Dynamic Workflow"
  const items = [
    { value: "once" as const, label: "Yes", description: "Allow once" },
    {
      value: "always" as const,
      label: "Yes, and don't ask again",
      description: workflow ? "Allow for this session" : request.always.join(", ") || undefined,
    },
    { value: "reject" as const, label: "No", description: "Tell Stodex what to do differently" },
  ]
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="permission"
      borderLeft={false}
      borderRight={false}
      borderBottom={false}
      marginTop={1}
    >
      <Box paddingX={1} flexDirection="column">
        <Text color="permission" bold>
          {workflow ? "Run workflow?" : "Permission required"}
        </Text>
      </Box>
      <Box flexDirection="column" paddingX={1}>
        <Box flexDirection="column" paddingX={2} paddingY={1}>
          {workflow ? (
            <>
              <Text bold>{description}</Text>
              <Text dimColor>Dynamic workflow · model-generated</Text>
              <Box marginTop={1} flexDirection="column">
                <Text>This workflow will run sub-agents in the background.</Text>
                <Text>Sub-agents may edit files automatically.</Text>
                <Text>Shell, Web and MCP tools outside the allowlist may still require approval.</Text>
              </Box>
            </>
          ) : (
            <>
              <Text bold>{request.permission}</Text>
              {request.patterns.map((pattern) => (
                <Text key={pattern} dimColor>
                  {pattern}
                </Text>
              ))}
            </>
          )}
        </Box>
        <Text>Do you want to proceed?</Text>
        <SelectList
          items={items}
          onSelect={(reply) => void actions.replyPermission(request, reply)}
          onCancel={() => void actions.replyPermission(request, "reject")}
        />
        <Box marginTop={1}>
          <Text dimColor>Esc to cancel</Text>
        </Box>
      </Box>
    </Box>
  )
}
