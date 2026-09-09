import { Box, Text } from "@anthropic/ink"
import { useEffect, useRef, useState } from "react"
import { Goal } from "@opencode-ai/schema/goal"
import { Select } from "./claude/CustomSelect"
import { PermissionDialog } from "../src-claude/components/permissions/PermissionDialog"
import { useAppActions } from "./state"

// CCB commands/goal/GoalReplaceConfirmDialog.tsx; async Stodex data boundary.
export function GoalCommand({ args, onDone }: { args: string; onDone: (result: Goal.Result) => void }) {
  const actions = useAppActions()
  const [result, setResult] = useState<Goal.Result>()
  const [pending, setPending] = useState(true)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    void actions.goalCommand(args).then((value) => {
      if (!mounted.current) return
      if (value.needsConfirmation) { setResult(value); setPending(false); return }
      onDone(value)
    }).catch((error) => {
      if (mounted.current) onDone({ goal: null, message: `Goal command failed: ${error instanceof Error ? error.message : String(error)}`, shouldQuery: false, needsConfirmation: false })
    })
    return () => { mounted.current = false }
  }, [])
  const current = result?.goal
  if (!current) return <Box paddingX={2}><Text dimColor>Loading goal…</Text></Box>
  const cancel = () => onDone({ ...result!, message: "Kept the current goal. New objective discarded.", needsConfirmation: false })
  return <PermissionDialog color="warning" title="Replace active goal?">
    <Box flexDirection="column" marginTop={1} paddingX={1}>
      <Text>A goal is already in progress. Replacing it will reset all progress and counters.</Text>
      <Box marginTop={1} flexDirection="column">
        <Text dimColor>Current goal:</Text>
        <Text><Text dimColor>· Objective: </Text>{current.objective}</Text>
        <Text><Text dimColor>· Status: </Text>{Goal.statusLabel(current.status)}</Text>
        <Text><Text dimColor>· Time: </Text>{Goal.elapsed(current)}</Text>
        <Text><Text dimColor>· Tokens: </Text>{current.tokensUsed}{current.tokenBudget === null ? "" : ` / ${current.tokenBudget}`}</Text>
      </Box>
      <Box marginTop={1} flexDirection="column"><Text dimColor>New objective:</Text><Text>{args}</Text></Box>
      <Box marginTop={1}>
        {pending ? <Text dimColor>Setting goal…</Text> : <Select
          options={[{ label: "Yes, replace the goal", value: "yes" }, { label: "No, keep the current goal", value: "no" }]}
          onChange={(value) => {
            if (value !== "yes") return cancel()
            setPending(true)
            void actions.goalCommand(args, current.createdAt).then((value) => {
              if (!mounted.current) return
              if (value.needsConfirmation) { setResult(value); setPending(false); return }
              onDone(value)
            }).catch((error) => { if (mounted.current) onDone({ ...result!, message: `Goal command failed: ${String(error)}`, shouldQuery: false, needsConfirmation: false }) })
          }} onCancel={cancel} />}
      </Box>
    </Box>
  </PermissionDialog>
}

// CCB goal lifecycle; render the compact indicator above the prompt as requested.
export function GoalStatus({ sessionID, busy, revision }: { sessionID?: string; busy: boolean; revision: number }) {
  const actions = useAppActions()
  const [goal, setGoal] = useState<Goal.State | null>(null)
  useEffect(() => {
    let mounted = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      const value = await actions.getGoal(sessionID).catch(() => null)
      if (!mounted) return
      setGoal(value)
      if (value?.status === "active" && busy) timer = setTimeout(() => void refresh(), 2000)
    }
    if (sessionID) void refresh()
    return () => { mounted = false; if (timer) clearTimeout(timer) }
  }, [actions.getGoal, sessionID, busy, revision])
  if (!goal || goal.status === "complete") return null
  return <Box paddingX={2} justifyContent="flex-end" width="100%"><Text color="permission">◎ /goal {goal.status.replaceAll("_", " ")} ({Goal.elapsed(goal)})</Text></Box>
}
