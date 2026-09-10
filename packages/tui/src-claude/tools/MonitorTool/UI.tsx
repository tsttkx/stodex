import React from 'react'
import { Text } from '../../ink.js'
import { MessageResponse } from '../../components/MessageResponse.js'

export function renderToolUseMessage(input: { description?: string }) {
  return input.description ?? ''
}

export function renderToolResultMessage(output: { taskId: string; timeoutMs: number; persistent?: boolean }) {
  return <MessageResponse><Text>Monitor started · task {output.taskId} · {output.persistent ? 'persistent' : `timeout ${output.timeoutMs / 1000}s`}</Text></MessageResponse>
}
