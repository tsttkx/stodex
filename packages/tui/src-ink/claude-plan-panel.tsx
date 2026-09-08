import { Box, Dialog, Text } from "@anthropic/ink"

export function ClaudePlanPanel({ path, content, onDone }: { path: string; content?: string; onDone: () => void }) {
  return (
    <Dialog title="Current Plan" subtitle={path} onCancel={onDone} hideInputGuide>
      <Box flexDirection="column" gap={1}>
        {content ? <Text>{content}</Text> : <Text dimColor>No plan written yet.</Text>}
        <Text dimColor>Use the plan tools to update this file · Esc close</Text>
      </Box>
    </Dialog>
  )
}
