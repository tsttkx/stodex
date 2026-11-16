import * as React from 'react'
import { FallbackToolUseErrorMessage } from '../../components/FallbackToolUseErrorMessage.js'
import { FallbackToolUseRejectedMessage } from '../../components/FallbackToolUseRejectedMessage.js'
import { MessageResponse } from '../../components/MessageResponse.js'
import { Box, Text } from '../../ink.js'
import { useShortcutDisplay } from '../../keybindings/useShortcutDisplay.js'
import { jsonParse } from '../../utils/slowOperations.js'
import { truncateToWidth } from '../../utils/format.js'
import { countCharInString } from '../../utils/stringUtils.js'
import type { ThemeName } from '../../utils/theme.js'
import { AgentPromptDisplay, AgentResponseDisplay } from '../AgentTool/UI.js'
import BashToolResultMessage from '../BashTool/BashToolResultMessage.js'

type TaskOutput = {
  task_id: string
  task_type: string
  status: string
  description: string
  output: string
  exitCode?: number | null
  error?: string
  prompt?: string
  result?: string
}

type Output = {
  retrieval_status: 'success' | 'timeout' | 'not_ready'
  task: TaskOutput | null
}

export function userFacingName(): string {
  return 'Task Output'
}

export function renderToolUseMessage(input: Record<string, unknown>): string {
  return input.block === false ? 'non-blocking' : ''
}

export function renderToolUseTag(input: Record<string, unknown>, context?: { result?: unknown; detailed: boolean; columns?: number }): React.ReactNode {
  if (typeof input.task_id !== 'string') return null
  if (context?.detailed) return <Text dimColor> {input.task_id}</Text>
  const result = context?.result
  const task = result && typeof result === 'object' && 'task' in result ? result.task : undefined
  if (!task || typeof task !== 'object' || !('description' in task) || typeof task.description !== 'string') return null
  const label = task.description.replace(/\s+/g, ' ').trim()
  if (!label || label === input.task_id || ('task_id' in task && label === task.task_id)) return null
  const width = Math.min(72, (context?.columns ?? 100) - 32)
  return width > 3 ? <Text dimColor> {truncateToWidth(label, width)}</Text> : null
}

export function renderToolUseProgressMessage(
  progressMessages: Array<{ data?: unknown }>,
): React.ReactNode {
  const data = progressMessages.at(-1)?.data
  const progress = data && typeof data === 'object'
    ? data as { taskDescription?: string; taskType?: string }
    : undefined
  return (
    <Box flexDirection="column">
      {progress?.taskDescription ? <Text>&nbsp;&nbsp;{progress.taskDescription}</Text> : null}
      <Text>
        &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Waiting for task{' '}
        <Text dimColor>(esc to give additional instructions)</Text>
      </Text>
    </Box>
  )
}

export function renderToolResultMessage(
  content: Output | string,
  _progress: unknown[],
  options: { verbose: boolean; theme: ThemeName },
): React.ReactNode {
  return <TaskOutputResultDisplay content={content} verbose={options.verbose} theme={options.theme} />
}

export function renderToolUseRejectedMessage(): React.ReactNode {
  return <FallbackToolUseRejectedMessage />
}

export function renderToolUseErrorMessage(
  result: React.ComponentProps<typeof FallbackToolUseErrorMessage>['result'],
  options: { verbose: boolean },
): React.ReactNode {
  return <FallbackToolUseErrorMessage result={result} verbose={options.verbose} />
}

function TaskOutputResultDisplay({
  content,
  verbose = false,
  theme,
}: {
  content: Output | string
  verbose?: boolean
  theme: ThemeName
}): React.ReactNode {
  const expandShortcut = useShortcutDisplay('app:toggleTranscript', 'Global', 'ctrl+o')
  const result = typeof content === 'string' ? jsonParse(content) as Output : content
  if (!result.task) {
    return <MessageResponse><Text dimColor>No task output available</Text></MessageResponse>
  }
  const task = result.task
  if (task.task_type === 'local_bash') {
    return (
      <BashToolResultMessage
        content={{
          stdout: task.output,
          stderr: '',
          isImage: false,
          dangerouslyDisableSandbox: true,
          returnCodeInterpretation: task.error,
        }}
        verbose={verbose}
      />
    )
  }
  if (task.task_type === 'local_agent') {
    const lineCount = task.result ? countCharInString(task.result, '\n') + 1 : 0
    if (result.retrieval_status === 'success') {
      if (verbose) {
        return (
          <Box flexDirection="column">
            <Text>{task.description} ({lineCount} lines)</Text>
            <Box flexDirection="column" paddingLeft={2} marginTop={1}>
              {task.prompt ? <AgentPromptDisplay prompt={task.prompt} theme={theme} dim /> : null}
              {task.result ? (
                <Box marginTop={1}>
                  <AgentResponseDisplay content={[{ type: 'text', text: task.result }]} theme={theme} />
                </Box>
              ) : null}
              {task.error ? (
                <Box flexDirection="column" marginTop={1}>
                  <Text color="error" bold>Error:</Text>
                  <Box paddingLeft={2}><Text color="error">{task.error}</Text></Box>
                </Box>
              ) : null}
            </Box>
          </Box>
        )
      }
      return <MessageResponse><Text dimColor>Read output ({expandShortcut} to expand)</Text></MessageResponse>
    }
    if (result.retrieval_status === 'timeout' || result.retrieval_status === 'not_ready' || task.status === 'running') {
      return <MessageResponse><Text dimColor>Task is still running…</Text></MessageResponse>
    }
    return <MessageResponse><Text dimColor>Task not ready</Text></MessageResponse>
  }
  if (task.task_type === 'remote_agent') {
    return (
      <Box flexDirection="column">
        <Text>&nbsp;&nbsp;{task.description} [{task.status}]</Text>
        {task.output && verbose ? <Box paddingLeft={4} marginTop={1}><Text>{task.output}</Text></Box> : null}
        {!verbose && task.output ? <Text dimColor>{'     '}({expandShortcut} to expand)</Text> : null}
      </Box>
    )
  }
  return (
    <Box flexDirection="column">
      <Text>&nbsp;&nbsp;{task.description} [{task.status}]</Text>
      {task.output ? <Box paddingLeft={4}><Text>{task.output.slice(0, 500)}</Text></Box> : null}
    </Box>
  )
}
