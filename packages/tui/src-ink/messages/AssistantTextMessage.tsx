import { Box, NoSelect, Text } from "@anthropic/ink"
import React from "react"
import {
  API_ERROR_MESSAGE_PREFIX,
  API_TIMEOUT_ERROR_MESSAGE,
  CREDIT_BALANCE_TOO_LOW_ERROR_MESSAGE,
  CUSTOM_OFF_SWITCH_MESSAGE,
  ERROR_MESSAGE_USER_ABORT,
  getDefaultSonnetModel,
  getUpgradeMessage,
  INVALID_API_KEY_ERROR_MESSAGE,
  INVALID_API_KEY_ERROR_MESSAGE_EXTERNAL,
  isEmptyMessageText,
  isMacOsKeychainLocked,
  isRateLimitErrorMessage,
  NO_RESPONSE_REQUESTED,
  ORG_DISABLED_ERROR_MESSAGE_ENV_KEY,
  ORG_DISABLED_ERROR_MESSAGE_ENV_KEY_WITH_OAUTH,
  PROMPT_TOO_LONG_ERROR_MESSAGE,
  renderModelName,
  startsWithApiErrorPrefix,
  TOKEN_REVOKED_ERROR_MESSAGE,
} from "../../src-claude/stodex/ui-boundary"
import { CtrlOToExpand } from "../claude/CtrlOToExpand"
import { Markdown } from "../markdown"
import { MessageActionsSelectedContext } from "../message-actions"
import { MessageResponse } from "../message-response"
import { InterruptedByUser } from "./InterruptedByUser"
import { RateLimitMessage } from "./RateLimitMessage"

const MAX_API_ERROR_CHARS = 1000
const BLACK_CIRCLE = process.platform === "darwin" ? "⏺" : "●"

type Props = {
  param: { type: "text"; text: string }
  addMargin: boolean
  shouldShowDot: boolean
  verbose: boolean
  width?: number | string
  onOpenRateLimitOptions?: () => void
}

function InvalidApiKeyMessage() {
  const isKeychainLocked = isMacOsKeychainLocked()
  return (
    <MessageResponse>
      <Box flexDirection="column">
        <Text color="error">{INVALID_API_KEY_ERROR_MESSAGE}</Text>
        {isKeychainLocked ? <Text dimColor>· Unlock the configured credential store and retry</Text> : null}
      </Box>
    </MessageResponse>
  )
}

export function AssistantTextMessage({
  param: { text },
  addMargin,
  shouldShowDot,
  verbose,
  onOpenRateLimitOptions,
}: Props) {
  const isSelected = React.useContext(MessageActionsSelectedContext)
  if (isEmptyMessageText(text)) return null

  if (isRateLimitErrorMessage(text)) {
    return <RateLimitMessage text={text} onOpenRateLimitOptions={onOpenRateLimitOptions} />
  }

  switch (text) {
    case NO_RESPONSE_REQUESTED:
      return null
    case PROMPT_TOO_LONG_ERROR_MESSAGE: {
      const upgradeHint = getUpgradeMessage("warning")
      return (
        <MessageResponse height={1}>
          <Text color="error">
            Context limit reached · /compact or /clear to continue{upgradeHint ? ` · ${upgradeHint}` : ""}
          </Text>
        </MessageResponse>
      )
    }
    case CREDIT_BALANCE_TOO_LOW_ERROR_MESSAGE:
      return (
        <MessageResponse height={1}>
          <Text color="error">Provider credit balance is too low · update the configured provider billing</Text>
        </MessageResponse>
      )
    case INVALID_API_KEY_ERROR_MESSAGE:
      return <InvalidApiKeyMessage />
    case INVALID_API_KEY_ERROR_MESSAGE_EXTERNAL:
      return <MessageResponse height={1}><Text color="error">{INVALID_API_KEY_ERROR_MESSAGE_EXTERNAL}</Text></MessageResponse>
    case ORG_DISABLED_ERROR_MESSAGE_ENV_KEY:
    case ORG_DISABLED_ERROR_MESSAGE_ENV_KEY_WITH_OAUTH:
      return <MessageResponse><Text color="error">{text}</Text></MessageResponse>
    case TOKEN_REVOKED_ERROR_MESSAGE:
      return <MessageResponse height={1}><Text color="error">{TOKEN_REVOKED_ERROR_MESSAGE}</Text></MessageResponse>
    case API_TIMEOUT_ERROR_MESSAGE:
      return <MessageResponse height={1}><Text color="error">{API_TIMEOUT_ERROR_MESSAGE}</Text></MessageResponse>
    case CUSTOM_OFF_SWITCH_MESSAGE:
      return (
        <MessageResponse>
          <Box flexDirection="column" gap={1}>
            <Text color="error">The configured model is temporarily unavailable.</Text>
            <Text>Use /model to switch to {renderModelName(getDefaultSonnetModel())} and continue.</Text>
          </Box>
        </MessageResponse>
      )
    case ERROR_MESSAGE_USER_ABORT:
      return <MessageResponse height={1}><InterruptedByUser /></MessageResponse>
    default:
      if (startsWithApiErrorPrefix(text)) {
        const truncated = !verbose && text.length > MAX_API_ERROR_CHARS
        return (
          <MessageResponse>
            <Box flexDirection="column">
              <Text color="error">
                {text === API_ERROR_MESSAGE_PREFIX
                  ? `${API_ERROR_MESSAGE_PREFIX}: Please wait a moment and try again.`
                  : truncated
                    ? `${text.slice(0, MAX_API_ERROR_CHARS)}…`
                    : text}
              </Text>
              {truncated ? <CtrlOToExpand /> : null}
            </Box>
          </MessageResponse>
        )
      }
      return (
        <Box
          alignItems="flex-start"
          flexDirection="row"
          justifyContent="space-between"
          marginTop={addMargin ? 1 : 0}
          width="100%"
          backgroundColor={isSelected ? "messageActionsBackground" : undefined}
        >
          <Box flexDirection="row">
            {shouldShowDot ? (
              <NoSelect fromLeftEdge minWidth={2}>
                <Text color={isSelected ? "suggestion" : "text"}>{BLACK_CIRCLE}</Text>
              </NoSelect>
            ) : null}
            <Box flexDirection="column"><Markdown>{text}</Markdown></Box>
          </Box>
        </Box>
      )
  }
}
