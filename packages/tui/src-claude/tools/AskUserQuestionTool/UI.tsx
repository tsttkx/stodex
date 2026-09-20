import * as React from 'react'
import { MessageResponse } from '../../components/MessageResponse.js'
import { BLACK_CIRCLE } from '../../constants/figures.js'
import { Box, Text } from '../../ink.js'
import { getModeColor } from '../../utils/permissions/PermissionMode.js'

type Output = {
  answers: Record<string, string>
}

export function userFacingName(): string {
  return ''
}

export function renderToolUseMessage(): null {
  return null
}

export function renderToolUseProgressMessage(): null {
  return null
}

export function renderToolResultMessage({ answers }: Output): React.ReactNode {
  return (
    <Box flexDirection="column" marginTop={1}>
      <Box flexDirection="row">
        <Text color={getModeColor('default')}>{BLACK_CIRCLE}&nbsp;</Text>
        <Text>User answered Stodex&apos;s questions:</Text>
      </Box>
      <MessageResponse>
        <Box flexDirection="column">
          {Object.entries(answers).map(([questionText, answer]) => (
            <Text key={questionText} color="inactive">
              · {questionText} → {answer}
            </Text>
          ))}
        </Box>
      </MessageResponse>
    </Box>
  )
}

export function renderToolUseRejectedMessage(): React.ReactNode {
  return (
    <Box flexDirection="row" marginTop={1}>
      <Text color={getModeColor('default')}>{BLACK_CIRCLE}&nbsp;</Text>
      <Text>User declined to answer questions</Text>
    </Box>
  )
}

export function renderToolUseErrorMessage(): null {
  return null
}
