import React from "react"
import { Dialog, Text } from "@anthropic/ink"
import { Select } from "../claude/CustomSelect"

export type AgentMemoryScope = "user" | "project" | "local"
export type SnapshotChoice = "merge" | "keep" | "replace"

interface SnapshotUpdateDialogProps {
  agentType: string
  scope: AgentMemoryScope
  snapshotTimestamp: string
  onComplete: (choice: SnapshotChoice) => void
  onCancel: () => void
}

export function SnapshotUpdateDialog({
  agentType,
  scope,
  snapshotTimestamp,
  onComplete,
  onCancel,
}: SnapshotUpdateDialogProps): React.ReactElement {
  const children = [
    React.createElement(Text, { dimColor: true, key: "timestamp" }, `Snapshot timestamp: ${snapshotTimestamp}`),
    React.createElement(Select, {
      key: "select",
      defaultFocusValue: "merge",
      options: [
        {
          label: "Merge snapshot into current memory",
          value: "merge",
          description: "Keep current memory and ask Stodex to merge in the snapshot changes.",
        },
        {
          label: "Keep current memory",
          value: "keep",
          description: "Ignore this snapshot update and continue with current memory.",
        },
        {
          label: "Replace with snapshot",
          value: "replace",
          description: "Overwrite current memory files with the snapshot contents.",
        },
      ],
      onChange: onComplete as (value: unknown) => void,
    }),
  ]
  return React.createElement(Dialog, {
    title: "Agent memory snapshot update",
    subtitle: `A newer ${scope} memory snapshot is available for ${agentType}.`,
    onCancel,
    color: "warning" as const,
    children,
  })
}

export function buildMergePrompt(agentType: string, scope: AgentMemoryScope): string {
  return `A newer ${scope} persistent memory snapshot is available for the "${agentType}" agent.

Please merge the snapshot update into the current ${scope} agent memory before continuing:
- Preserve useful current memory entries.
- Incorporate newer or more accurate information from the snapshot.
- Resolve duplicates or conflicts in favor of the most current, specific information.
- Keep the memory concise and relevant to future runs of this agent.

After merging, continue with the user's request.`
}
